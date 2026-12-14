"use strict";

const { evaluatePropRiskGuard, evaluateEquityTick, normalizeUnderlying } = require("./prop_risk_guard");
const { CTraderAdapter } = require("./adapters/ctrader_adapter");
const { TradovateAdapter } = require("./adapters/tradovate_adapter");
const { ProjectXAdapter } = require("./adapters/projectx_adapter");
const { Mt5CloudAdapter } = require("./adapters/mt5_cloud_adapter");
const { WebhookAdapter } = require("./adapters/webhook_adapter");
const { DeltaCryptoAdapter } = require("./adapters/delta_crypto_adapter");
const { BinanceCryptoAdapter } = require("./adapters/binance_crypto_adapter");

class ExecutionRouter {
  constructor({ propStore, eaQueue, copilotStore, watchdog }) {
    this.propStore = propStore;
    this.eaQueue = eaQueue;
    this.copilotStore = copilotStore;
    this.watchdog = watchdog;
    this.adapters = new Map();
    this.seenIdempotencyKeys = new Set();
  }

  _createAdapter(accountWithCreds) {
    const onEquityUpdate = (snap) => { this.ingestEquityHeartbeat(accountWithCreds.accountId, snap).catch(() => {}); };
    switch (accountWithCreds.approach) {
      case "ctrader": return new CTraderAdapter(accountWithCreds, accountWithCreds.credentials, { onEquityUpdate });
      case "tradovate": return new TradovateAdapter(accountWithCreds, accountWithCreds.credentials);
      case "projectx": return new ProjectXAdapter(accountWithCreds, accountWithCreds.credentials, { eaQueue: this.eaQueue });
      case "mt5_cloud": return new Mt5CloudAdapter(accountWithCreds, accountWithCreds.credentials);
      case "webhook": return new WebhookAdapter(accountWithCreds, accountWithCreds.credentials);
      case "delta_crypto": return new DeltaCryptoAdapter(accountWithCreds, accountWithCreds.credentials);
      case "binance_crypto": return new BinanceCryptoAdapter(accountWithCreds, accountWithCreds.credentials);
      case "mt5_ea":
        return {
          account: accountWithCreds,
          connect: async () => ({ ok: true, mode: "personal_ea_poll" }),
          disconnect: async () => ({ ok: true }),
          placeOrder: async (order) => {
            if (order.dryRun) return { ok: true, simulated: true, adapter: "mt5_ea", queuedPayload: order };
            const cmd = this.eaQueue.enqueueCommand(accountWithCreds.accountId, {
              kind: "ORDER", symbol: order.symbol, side: order.side, qty: order.qty, orderType: order.orderType,
              price: order.price, sl: order.sl, tp: order.tp,
              magicNumber: accountWithCreds.credentials.magicNumber || 884500,
              maxSlippagePoints: accountWithCreds.credentials.maxSlippagePoints || 20,
              idempotencyKey: order.idempotencyKey,
            });
            return { ok: true, simulated: false, adapter: "mt5_ea", queued: true, commandId: cmd.commandId };
          },
          flattenPosition: async (reason = "EMERGENCY_FLATTEN") => {
            const cmd = this.eaQueue.enqueueCommand(accountWithCreds.accountId, {
              kind: "FLATTEN_ALL", reason, magicNumber: accountWithCreds.credentials.magicNumber || 884500,
              idempotencyKey: `flatten:${accountWithCreds.accountId}:${Date.now()}`,
            });
            return { ok: true, adapter: "mt5_ea", queued: true, commandId: cmd.commandId };
          },
          getHealth: () => ({ adapter: "mt5_ea", connected: true, mode: "personal_ea_poll" }),
        };
      default: throw new Error(`UNSUPPORTED_APPROACH_${accountWithCreds.approach}`);
    }
  }

  getOrCreateAdapter(accountId) {
    if (this.adapters.has(accountId)) return this.adapters.get(accountId);
    const full = this.propStore.getAccountWithCredentials(accountId);
    if (!full) throw new Error("ACCOUNT_NOT_FOUND");
    const adapter = this._createAdapter(full);
    this.adapters.set(accountId, adapter);
    return adapter;
  }

  async syncAccountLifecycle(accountId) {
    const full = this.propStore.getAccountWithCredentials(accountId);
    if (!full || !full.enabled || full.executionMode === "manual_copilot") {
      // Manual Co-Pilot keeps zero open trading sockets!
      await this.disconnectAccount(accountId);
      return { active: false, executionMode: full ? full.executionMode : null };
    }
    const state = this.propStore.getState();
    const accState = (state.accounts && state.accounts[accountId]) || {};
    if (accState.lockedDaily || accState.lockedHard) {
      await this.disconnectAccount(accountId);
      return { active: false, locked: true };
    }
    await this.disconnectAccount(accountId);
    this.adapters.set(accountId, this._createAdapter(full));
    return { active: true, approach: full.approach };
  }

  async disconnectAccount(accountId) {
    const adapter = this.adapters.get(accountId);
    if (adapter) { try { await adapter.disconnect(); } catch (_) {} this.adapters.delete(accountId); }
  }

  async testConnection(accountId) {
    const full = this.propStore.getAccountWithCredentials(accountId);
    if (!full) throw new Error("ACCOUNT_NOT_FOUND");
    if (full.executionMode === "manual_copilot") {
      return { ok: true, approach: full.approach, details: { mode: "manual_copilot", note: "Alert-Only Co-Pilot mode active — zero broker API connections needed." } };
    }
    const adapter = this._createAdapter(full);
    try { return { ok: true, approach: full.approach, details: await adapter.connect() }; }
    finally { if (!full.enabled) { try { await adapter.disconnect(); } catch (_) {} } }
  }

  async ingestEquityHeartbeat(accountId, snap = {}) {
    const acc = this.propStore.getAccountRaw(accountId);
    if (!acc) return { ok: false, error: "ACCOUNT_NOT_FOUND" };
    const state = this.propStore.getState();
    const prev = (state.accounts && state.accounts[accountId]) || {};
    const nowIso = new Date().toISOString();
    const dayKeyUtc = nowIso.slice(0, 10);

    const balance = Number(snap.balance ?? prev.balance ?? acc.riskProfile.startingBalance);
    const equity = Number(snap.equity ?? balance);
    const floatingPnl = Number(snap.floatingPnl ?? (equity - balance));
    const openPositions = Array.isArray(snap.openPositions) ? snap.openPositions : (prev.openPositions || []);

    let dayStartEquity = prev.dayStartEquity || balance;
    let lockedDaily = Boolean(prev.lockedDaily);
    let highWaterMark = Number(prev.highWaterMark || acc.riskProfile.startingBalance);

    if (prev.dayKeyUtc && prev.dayKeyUtc !== dayKeyUtc) {
      dayStartEquity = balance; lockedDaily = false;
      if (acc.riskProfile.maxDrawdownType === "trailing_eod" && balance > highWaterMark) highWaterMark = balance;
    }
    if (acc.riskProfile.maxDrawdownType === "trailing_intraday" && equity > highWaterMark) highWaterMark = equity;

    const updatedState = this.propStore.updateAccountState(accountId, {
      balance, equity, floatingPnl: Number(floatingPnl.toFixed(2)), openPositions,
      dayStartEquity, highWaterMark, dayKeyUtc, lockedDaily, lastEquityAt: nowIso,
    });

    const evalRes = evaluateEquityTick(acc, updatedState, { nowIso });
    if (evalRes.triggerEmergencyFlatten && !(prev.lockedDaily || prev.lockedHard)) {
      this.propStore.updateAccountState(accountId, {
        lockedDaily: evalRes.lockType === "daily" ? true : updatedState.lockedDaily,
        lockedHard: evalRes.lockType === "hard" ? true : updatedState.lockedHard,
        lockReason: evalRes.reason,
      });
      this.propStore.appendAudit({
        ownerUserId: acc.ownerUserId, propAccountId: accountId, decision: "EMERGENCY_FLATTEN",
        code: evalRes.lockType === "hard" ? "FSFX_MAX_DD_LOCKOUT" : "FSFX_DAILY_DD_LOCKOUT",
        detail: evalRes.reason, metrics: evalRes.metrics,
      });
      if (this.watchdog && this.watchdog.getConfig().alertOnDrawdownLockout) {
        this.watchdog.enqueueAlert("DRAWDOWN_LOCKOUT", `${acc.label}: ${evalRes.reason}`);
      }
      if (acc.enabled && !acc.dryRun && acc.executionMode !== "manual_copilot") {
        await this.flattenAccount(acc.ownerUserId, accountId, evalRes.reason, { isAdmin: true }).catch(() => {});
      }
      await this.disconnectAccount(accountId);
    }
    return { ok: true, state: updatedState, evaluation: evalRes };
  }

  async executeOrder(normalizedOrder, { forceDryRun = false, sendCopilotAlert = true } = {}) {
    const acc = this.propStore.getAccountRaw(normalizedOrder.propAccountId);
    if (!acc) return { ok: false, allowed: false, code: "ACCOUNT_NOT_FOUND", detail: "Prop account not found." };
    const isManualCopilot = acc.executionMode === "manual_copilot";
    const order = {
      ...normalizedOrder,
      symbol: String(normalizedOrder.symbol || "").trim().toUpperCase(),
      normalizedUnderlying: normalizeUnderlying(normalizedOrder.symbol),
      side: String(normalizedOrder.side || "BUY").trim().toUpperCase(),
      orderType: String(normalizedOrder.orderType || "MARKET").trim().toUpperCase(),
      isManualCopilot,
      dryRun: forceDryRun || Boolean(normalizedOrder.dryRun) || (!isManualCopilot && Boolean(acc.dryRun)),
    };

    const globalState = this.propStore.getState();
    const risk = evaluatePropRiskGuard({
      order, account: acc,
      accountState: (globalState.accounts && globalState.accounts[acc.accountId]) || {},
      globalState,
      allOwnerAccounts: this.propStore.listAccounts(acc.ownerUserId),
      allAccountStates: globalState.accounts || {},
      allOwnerRoutes: this.propStore.listRoutes(acc.ownerUserId),
      newsEvents: this.propStore.getNewsCalendar(),
      seenIdempotencyKeys: order.dryRun ? null : this.seenIdempotencyKeys,
    });

    if (!risk.allowed) {
      this.propStore.appendAudit({
        ownerUserId: order.ownerUserId, propAccountId: acc.accountId, symbol: order.symbol, side: order.side,
        qty: order.qty, strategyKey: order.strategyKey || "", dryRun: order.dryRun,
        decision: "BLOCKED", code: risk.code, detail: risk.detail, idempotencyKey: order.idempotencyKey || "",
      });
      if (!order.dryRun && this.watchdog && this.watchdog.getConfig().alertOnComplianceBlock && /CROSS_USER|HEDGE|TOPSTEP|COMPLIANCE|DD_|FIRM_AUTO/.test(risk.code)) {
        this.watchdog.enqueueAlert("RISK_BLOCK", `${acc.label} blocked (${risk.code}): ${risk.detail}`);
      }
      return { ok: false, allowed: false, code: risk.code, detail: risk.detail, trace: risk.trace, metrics: risk.metrics };
    }

    // MANUAL CO-PILOT PATH: Zero broker API calls! Generate formatted ticket + Telegram alert
    if (isManualCopilot) {
      if (forceDryRun && !sendCopilotAlert) {
        return { ok: true, allowed: true, simulated: true, mode: "manual_copilot", trace: risk.trace, metrics: risk.metrics, dispatch: { ok: true, mode: "manual_copilot", note: "Would issue Manual Co-Pilot trade ticket (0 broker API orders)." } };
      }
      const ticket = this.copilotStore.createTicket({
        account: acc, order, metrics: risk.metrics,
        riskPct: order.riskPct || (acc.riskProfile && acc.riskProfile.defaultRiskPctPerTrade) || 0.5,
      });
      let telegramDelivery = { delivered: false, reason: "SKIPPED" };
      if (this.watchdog && sendCopilotAlert) {
        telegramDelivery = await this.watchdog.enqueueAlert("COPILOT_TICKET", ticket.telegramText);
      }
      this.propStore.appendAudit({
        ownerUserId: order.ownerUserId, propAccountId: acc.accountId, symbol: order.symbol, side: order.side,
        qty: ticket.suggestedQty, strategyKey: order.strategyKey || "", dryRun: false,
        decision: "COPILOT_ALERT", code: "MANUAL_TICKET_ISSUED",
        detail: `Manual Co-Pilot ticket ${ticket.ticketId} issued (0 broker API calls).`,
        idempotencyKey: order.idempotencyKey || "",
      });
      return { ok: true, allowed: true, simulated: false, mode: "manual_copilot", ticket, telegramDelivery, trace: risk.trace, metrics: risk.metrics };
    }

    // AUTO-LIVE / DRY-RUN ADAPTER PATH
    const adapter = this.getOrCreateAdapter(acc.accountId);
    try {
      const dispatchResult = await adapter.placeOrder(order);
      if (!order.dryRun && order.idempotencyKey) {
        this.seenIdempotencyKeys.add(order.idempotencyKey);
        if (this.seenIdempotencyKeys.size > 2000) this.seenIdempotencyKeys.delete(this.seenIdempotencyKeys.values().next().value);
      }
      this.propStore.appendAudit({
        ownerUserId: order.ownerUserId, propAccountId: acc.accountId, symbol: order.symbol, side: order.side,
        qty: order.qty, strategyKey: order.strategyKey || "", dryRun: order.dryRun,
        decision: order.dryRun ? "SIMULATED" : "ALLOWED", code: "DISPATCHED",
        detail: order.dryRun ? "Dry-run simulation passed all 9 gates." : "Live order dispatched.",
        idempotencyKey: order.idempotencyKey || "",
      });
      return { ok: true, allowed: true, simulated: order.dryRun, mode: "auto_live", trace: risk.trace, metrics: risk.metrics, dispatch: dispatchResult };
    } catch (err) {
      this.propStore.appendAudit({
        ownerUserId: order.ownerUserId, propAccountId: acc.accountId, symbol: order.symbol, side: order.side,
        qty: order.qty, strategyKey: order.strategyKey || "", dryRun: order.dryRun,
        decision: "ERROR", code: "ADAPTER_DISPATCH_ERROR", detail: err.message, idempotencyKey: order.idempotencyKey || "",
      });
      return { ok: false, allowed: true, code: "ADAPTER_DISPATCH_ERROR", detail: err.message, trace: risk.trace };
    }
  }

  async dispatchStrategySignal({ ownerUserId, strategyKey, sourceSymbol, side, price = null, sl = null, tp = null, timestampSec = Math.floor(Date.now() / 1000) }) {
    const routes = this.propStore.listRoutes(ownerUserId).filter(
      (r) => r.enabled && r.strategyKey === strategyKey && (r.sourceSymbolFilter === "*" || r.sourceSymbolFilter === String(sourceSymbol || "").toUpperCase())
    );
    const settled = await Promise.allSettled(
      routes.map((route) =>
        this.executeOrder({
          ownerUserId, propAccountId: route.propAccountId, routeId: route.routeId, strategyKey, sourceSymbol,
          symbol: route.targetSymbol || sourceSymbol, side, qty: route.fixedQty, riskPct: route.riskPct,
          orderType: "MARKET", price, sl, tp,
          idempotencyKey: `fsfx:${ownerUserId}:${route.propAccountId}:${strategyKey}:${timestampSec}:${side}`,
        })
      )
    );
    return settled.map((s, idx) => ({
      routeId: routes[idx].routeId,
      propAccountId: routes[idx].propAccountId,
      status: s.status,
      result: s.status === "fulfilled" ? s.value : { ok: false, error: s.reason && s.reason.message },
    }));
  }

  async flattenAccount(ownerUserId, accountId, reason = "MANUAL_FLATTEN", { isAdmin = false } = {}) {
    const acc = this.propStore.getAccountRaw(accountId);
    if (!acc) throw new Error("ACCOUNT_NOT_FOUND");
    if (!isAdmin && acc.ownerUserId !== ownerUserId) throw new Error("FORBIDDEN_ACCOUNT");
    if (acc.executionMode === "manual_copilot") {
      if (this.watchdog) await this.watchdog.enqueueAlert("COPILOT_FLATTEN", `URGENT MANUAL FLATTEN: Close all open positions on ${acc.label} immediately (${reason}).`);
      this.propStore.appendAudit({ ownerUserId: acc.ownerUserId, propAccountId: accountId, decision: "EMERGENCY_FLATTEN", code: "COPILOT_MANUAL_FLATTEN_ALERT", detail: reason });
      return { ok: true, mode: "manual_copilot", note: "Telegram urgent manual flatten alert dispatched." };
    }
    const adapter = this.getOrCreateAdapter(accountId);
    const res = await adapter.flattenPosition(reason);
    this.propStore.appendAudit({ ownerUserId: acc.ownerUserId, propAccountId: accountId, decision: "EMERGENCY_FLATTEN", code: "FLATTEN_DISPATCHED", detail: reason });
    return res;
  }

  getHealthSummary() {
    let activeSockets = 0;
    const adapters = [];
    for (const [accountId, adapter] of this.adapters.entries()) {
      const h = adapter.getHealth ? adapter.getHealth() : { connected: false };
      if (h.connected && !h.stateless && h.mode !== "personal_ea_poll") activeSockets++;
      adapters.push({ accountId, ...h });
    }
    return { activeSockets, adapters };
  }
}

module.exports = { ExecutionRouter };
