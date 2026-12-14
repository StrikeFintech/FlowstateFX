"use strict";

const { resolveFirmPolicy } = require("./firm_compliance_matrix");

const UNDERLYING_GROUPS = [
  { group: "GOLD", patterns: [/^XAUUSD/i, /^GOLD/i, /^GC\b/i, /^MGC\b/i, /^GC[FGHJKMNQUVXZ]\d/i, /^MGC[FGHJKMNQUVXZ]\d/i] },
  { group: "SILVER", patterns: [/^XAGUSD/i, /^SI\b/i, /^SIL\b/i] },
  { group: "NASDAQ", patterns: [/^NAS100/i, /^USTEC/i, /^US100/i, /^NQ\b/i, /^MNQ\b/i, /^NQ[HMUZ]\d/i, /^MNQ[HMUZ]\d/i] },
  { group: "SP500", patterns: [/^US500/i, /^SPX500/i, /^ES\b/i, /^MES\b/i, /^ES[HMUZ]\d/i, /^MES[HMUZ]\d/i] },
  { group: "DOW", patterns: [/^US30/i, /^DJ30/i, /^YM\b/i, /^MYM\b/i] },
  { group: "CRUDE", patterns: [/^USOIL/i, /^WTI/i, /^XTIUSD/i, /^CL\b/i, /^MCL\b/i] },
  { group: "BTC", patterns: [/^BTC/i, /^XBT/i] },
  { group: "ETH", patterns: [/^ETH/i] },
  { group: "EURUSD", patterns: [/^EURUSD/i, /^6E\b/i] },
  { group: "GBPUSD", patterns: [/^GBPUSD/i, /^6B\b/i] },
  { group: "USDJPY", patterns: [/^USDJPY/i, /^6J\b/i] },
];

function normalizeUnderlying(symbol) {
  const clean = String(symbol || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  for (const item of UNDERLYING_GROUPS) {
    if (item.patterns.some((rx) => rx.test(clean))) return item.group;
  }
  return clean || "UNKNOWN";
}

function getActiveNewsBlackout(newsEvents, nowMs = Date.now(), accountRisk = {}) {
  if (accountRisk && accountRisk.newsBlackoutEnabled === false) return { active: false, event: null };
  const defaultBefore = Number(accountRisk.newsBufferMinutesBefore ?? 3);
  const defaultAfter = Number(accountRisk.newsBufferMinutesAfter ?? 3);
  for (const ev of newsEvents || []) {
    if (!ev || ev.enabled === false) continue;
    if (String(ev.impact || "HIGH").toUpperCase() !== "HIGH") continue;
    const t = Date.parse(ev.scheduledUtc);
    if (!Number.isFinite(t)) continue;
    const beforeMs = Math.max(defaultBefore, Number(ev.bufferBeforeMin ?? 0)) * 60000;
    const afterMs = Math.max(defaultAfter, Number(ev.bufferAfterMin ?? 0)) * 60000;
    if (nowMs >= t - beforeMs && nowMs <= t + afterMs) {
      return {
        active: true, event: ev,
        windowStartIso: new Date(t - beforeMs).toISOString(),
        windowEndIso: new Date(t + afterMs).toISOString(),
        secondsRemaining: Math.max(0, Math.ceil((t + afterMs - nowMs) / 1000)),
      };
    }
  }
  return { active: false, event: null };
}

function computeDrawdownMetrics(account, accState = {}) {
  const rp = account.riskProfile || {};
  const startingBalance = Number(rp.startingBalance || 50000);
  const dayStartEquity = Number(accState.dayStartEquity || accState.balance || startingBalance);
  const currentEquity = Number(accState.equity ?? accState.balance ?? startingBalance);
  const dayPnl = currentEquity - dayStartEquity;
  const dailyCushionLimit = rp.dailyLossHardAmount && Number(rp.dailyLossHardAmount) > 0
    ? Number(rp.dailyLossHardAmount)
    : (dayStartEquity * Number(rp.dailyLossSafetyCushionPct || 3.5)) / 100;
  const dailyFirmLimit = (dayStartEquity * Number(rp.dailyLossFirmLimitPct || 5.0)) / 100;

  let hwm = Number(accState.highWaterMark || startingBalance);
  if (rp.maxDrawdownType === "trailing_intraday" && currentEquity > hwm) hwm = currentEquity;
  const ddCushionAmount = (startingBalance * Number(rp.maxDrawdownSafetyCushionPct || 8.0)) / 100;
  let maxDdFloor = rp.maxDrawdownType === "static" ? startingBalance - ddCushionAmount : hwm - ddCushionAmount;
  if (rp.lockFloorAtStartingBalance && rp.maxDrawdownType !== "static" && maxDdFloor > startingBalance) maxDdFloor = startingBalance;

  const dailyLossUsed = Math.max(0, -dayPnl);
  const dailyHeadroomUsd = dailyCushionLimit - dailyLossUsed;
  const dailyHeadroomPct = dailyCushionLimit > 0 ? (dailyHeadroomUsd / dailyCushionLimit) * 100 : 100;
  const maxDdHeadroomUsd = currentEquity - maxDdFloor;

  return {
    startingBalance, dayStartEquity, currentEquity,
    dayPnl: Number(dayPnl.toFixed(2)),
    dailyCushionLimit: Number(dailyCushionLimit.toFixed(2)),
    dailyFirmLimit: Number(dailyFirmLimit.toFixed(2)),
    dailyHeadroomUsd: Number(dailyHeadroomUsd.toFixed(2)),
    dailyHeadroomPct: Number(Math.max(0, Math.min(100, dailyHeadroomPct)).toFixed(2)),
    highWaterMark: Number(hwm.toFixed(2)),
    maxDdFloor: Number(maxDdFloor.toFixed(2)),
    maxDdHeadroomUsd: Number(maxDdHeadroomUsd.toFixed(2)),
    dailyBreached: dailyHeadroomUsd <= 0,
    maxDdBreached: maxDdHeadroomUsd <= 0,
  };
}

function evaluateEquityTick(account, accState, { nowIso = new Date().toISOString() } = {}) {
  const metrics = computeDrawdownMetrics(account, accState);
  let triggerEmergencyFlatten = false, lockType = null, reason = "";
  if (metrics.maxDdBreached) {
    triggerEmergencyFlatten = true;
    lockType = "hard";
    reason = `FSFX_MAX_DD_CUSHION_BREACH: Equity $${metrics.currentEquity} <= Floor $${metrics.maxDdFloor}`;
  } else if (metrics.dailyBreached) {
    triggerEmergencyFlatten = true;
    lockType = "daily";
    reason = `FSFX_DAILY_DD_CUSHION_BREACH: Day PnL $${metrics.dayPnl} <= Cushion -$${metrics.dailyCushionLimit}`;
  }
  return { metrics, triggerEmergencyFlatten, lockType, reason, evaluatedAt: nowIso };
}

function evaluatePropRiskGuard({
  order, account, accountState, globalState,
  allOwnerAccounts = [], allAccountStates = {}, allOwnerRoutes = [],
  newsEvents = [], seenIdempotencyKeys = null, nowMs = Date.now(),
}) {
  const trace = [];
  const fail = (gate, code, detail) => { trace.push({ gate, status: "BLOCK", code, detail }); return { allowed: false, code, detail, trace, metrics: null }; };
  const pass = (gate, detail = "OK") => { trace.push({ gate, status: "PASS", detail }); };

  if (!account || !order) return fail("G0_SCHEMA", "FSFX_INVALID_INPUT", "Missing account or order payload.");

  const isEmergency = Boolean(order.isEmergencyFlatten);
  const isManualCopilot = account.executionMode === "manual_copilot" || Boolean(order.isManualCopilot);
  const rp = account.riskProfile || {};

  // Gate 1: Kill Switch & Account Active
  const userKill = Boolean(globalState && globalState.userKillSwitches && globalState.userKillSwitches[account.ownerUserId]);
  if (!isEmergency) {
    if (globalState && globalState.globalKillSwitch) return fail("G1_KILL_SWITCH", "FSFX_GLOBAL_KILL_SWITCH", "Global FlowStateFx kill switch is active.");
    if (userKill) return fail("G1_KILL_SWITCH", "FSFX_USER_KILL_SWITCH", "Desk kill switch is active for this user.");
    if (!account.enabled && !order.dryRun) return fail("G1_ACCOUNT_ENABLED", "FSFX_ACCOUNT_PAUSED", "Account is currently paused.");
  }
  pass("G1_KILL_SWITCH", isEmergency ? "Emergency flatten bypasses pause" : "Active & unlocked");

  // Gate 2: Strict Same-Owner Isolation
  if (String(order.ownerUserId || "") !== String(account.ownerUserId || "")) {
    return fail("G2_SAME_OWNER", "FSFX_CROSS_USER_BLOCKED", "Cross-user routing to prop/FX accounts is strictly prohibited.");
  }
  if (order.source === "copy_engine" || order.isCrossUserMirror) {
    return fail("G2_SAME_OWNER", "FSFX_COPY_MIRROR_BLOCKED", "Third-party or cross-user signal copying is disabled on prop accounts.");
  }
  pass("G2_SAME_OWNER", `Verified single owner (${account.ownerUserId})`);

  // Gate 3: Firm Compliance Matrix & Origin Mode Guard
  const policy = resolveFirmPolicy({
    firmKey: account.firmKey, firmName: account.firmName, approach: account.approach,
    environment: account.environment, startingBalance: rp.startingBalance,
  });
  if (!isEmergency) {
    if (isManualCopilot) {
      pass("G3_COMPLIANCE", `Manual Co-Pilot (Alert-Only · 0 Broker API Orders · ${policy.firmLabel})`);
    } else {
      if (policy.hardBlockAutoLive && !order.dryRun) {
        return fail("G3_COMPLIANCE", "FSFX_FIRM_AUTO_PROHIBITED", policy.policySummary);
      }
      if (!order.dryRun && !(account.complianceAttested && account.complianceAttested.attested)) {
        return fail("G3_COMPLIANCE", "FSFX_COMPLIANCE_UNATTESTED", "Complete the firm compliance checklist before enabling live execution.");
      }
      if (account.approach === "projectx") {
        const isTopstep = policy.firmKey === "topstepx";
        if (account.executionOriginMode === "read_only_analytics") {
          return fail("G3_COMPLIANCE", "FSFX_PROJECTX_READ_ONLY", "Account is configured in Read-Only Analytics mode.");
        }
        if (isTopstep && account.executionOriginMode === "vps_direct" && !(account.complianceAttested && account.complianceAttested.allowDirectVpsOverride)) {
          return fail("G3_COMPLIANCE", "FSFX_TOPSTEP_VPS_BLOCKED", "Topstep prohibits remote VPS order triggers. Use Manual Co-Pilot or Personal-PC Local Relay.");
        }
        if (isTopstep && (account.environment === "funded" || account.environment === "live")) {
          return fail("G3_COMPLIANCE", "FSFX_TOPSTEP_LIVE_FUNDED_UNSUPPORTED", "ProjectX Gateway API does not permit automated execution on Topstep Live Funded accounts.");
        }
      }
      pass("G3_COMPLIANCE", `Auto-Live eligible (${policy.firmLabel} · ${account.executionOriginMode})`);
    }
  } else {
    pass("G3_COMPLIANCE", "Emergency flatten");
  }

  // Gate 4: Lockout & Equity Freshness
  const st = accountState || {};
  if (!isEmergency) {
    if (st.lockedHard) return fail("G4_LOCKOUT", "FSFX_HARD_LOCKED", st.lockReason || "Account hit max drawdown safety floor.");
    if (st.lockedDaily) return fail("G4_LOCKOUT", "FSFX_DAILY_LOCKED", st.lockReason || "Account hit daily drawdown safety cushion.");
    const requiresFreshEquity = !order.dryRun && !isManualCopilot && !["webhook"].includes(account.approach) && Number(rp.staleEquityTimeoutSec || 45) > 0;
    if (requiresFreshEquity) {
      const lastMs = st.lastEquityAt ? Date.parse(st.lastEquityAt) : 0;
      const ageSec = lastMs ? (nowMs - lastMs) / 1000 : Infinity;
      if (ageSec > Number(rp.staleEquityTimeoutSec || 45)) {
        return fail("G4_EQUITY_FRESHNESS", "FSFX_EQUITY_STALE", `No live equity update for ${Number.isFinite(ageSec) ? Math.round(ageSec) + "s" : "never"} (limit ${rp.staleEquityTimeoutSec}s).`);
      }
    }
  }
  pass("G4_LOCKOUT_FRESHNESS", isManualCopilot ? "Unlocked (Co-Pilot alert-only)" : "No lockout; equity feed fresh");

  // Gate 5 & Gate 6: Floating Daily DD Cushion + Max DD Floor
  const metrics = computeDrawdownMetrics(account, st);
  if (!isEmergency) {
    if (metrics.dailyBreached) return fail("G5_DAILY_DD_CUSHION", "FSFX_DAILY_DD_CUSHION", `Day PnL $${metrics.dayPnl} breached -$${metrics.dailyCushionLimit} safety cushion.`);
    if (metrics.maxDdBreached) return fail("G6_MAX_DD_FLOOR", "FSFX_MAX_DD_FLOOR", `Equity $${metrics.currentEquity} breached ${rp.maxDrawdownType} safety floor $${metrics.maxDdFloor}.`);
  }
  pass("G5_DAILY_DD_CUSHION", `Headroom $${metrics.dailyHeadroomUsd} (${metrics.dailyHeadroomPct}%)`);
  pass("G6_MAX_DD_FLOOR", `Equity $${metrics.currentEquity} vs Floor $${metrics.maxDdFloor}`);

  // Gate 7: High-Impact USD News Blackout Filter
  const newsStatus = getActiveNewsBlackout(newsEvents, nowMs, rp);
  if (newsStatus.active && !isEmergency) {
    return fail("G7_NEWS_BLACKOUT", "FSFX_NEWS_BLACKOUT", `Blocked by high-impact news window: ${newsStatus.event.title} (${newsStatus.secondsRemaining}s remaining).`);
  }
  pass("G7_NEWS_BLACKOUT", newsStatus.active ? "Emergency flatten bypasses news blackout" : "No active news blackout");

  // Gate 8: Cross-Account Anti-Hedging & Distinct Strategy Mode (includes manually placed Co-Pilot positions!)
  const underlying = order.normalizedUnderlying || normalizeUnderlying(order.symbol);
  const desiredSide = String(order.side || "").toUpperCase();
  if (!isEmergency && rp.blockOppositeSideCrossAccount !== false && (desiredSide === "BUY" || desiredSide === "SELL")) {
    const opposite = desiredSide === "BUY" ? "SELL" : "BUY";
    for (const other of allOwnerAccounts) {
      if (!other || other.accountId === account.accountId || !other.enabled) continue;
      const otherState = allAccountStates[other.accountId] || {};
      const positions = Array.isArray(otherState.openPositions) ? otherState.openPositions : [];
      const conflict = positions.find((p) => normalizeUnderlying(p.symbol) === underlying && String(p.side || "").toUpperCase() === opposite);
      if (conflict) {
        return fail("G8_ANTI_HEDGE", "FSFX_CROSS_ACCOUNT_HEDGE", `Opposite ${opposite} ${underlying} position open on ${other.label} (${other.accountId}).`);
      }
    }
  }
  if (!isEmergency && rp.distinctStrategyOnly && order.strategyKey) {
    const sameFirmDuplicate = allOwnerRoutes.find((r) => {
      if (!r.enabled || r.propAccountId === account.accountId || r.strategyKey !== order.strategyKey) return false;
      const peer = allOwnerAccounts.find((a) => a.accountId === r.propAccountId);
      return peer && peer.enabled && peer.firmName.toLowerCase() === account.firmName.toLowerCase();
    });
    if (sameFirmDuplicate) {
      return fail("G8_DISTINCT_STRATEGY", "FSFX_DUPLICATE_FIRM_STRATEGY", `Strategy "${order.strategyKey}" is already active on another ${account.firmName} account.`);
    }
  }
  pass("G8_ANTI_HEDGE_COMPLIANCE", `Underlying ${underlying} clear across accounts`);

  // Gate 9: Symbol Whitelist, Max Lot Cap, Max Positions & Idempotency
  const sym = String(order.symbol || "").trim().toUpperCase();
  if (!isEmergency) {
    if (Array.isArray(rp.allowedSymbols) && rp.allowedSymbols.length > 0 && !rp.allowedSymbols.includes(sym)) {
      return fail("G9_SYMBOL_LIMITS", "FSFX_SYMBOL_DENIED", `Symbol ${sym} is not in allowed whitelist [${rp.allowedSymbols.join(", ")}].`);
    }
    const qty = Number(order.qty || 0);
    if (!Number.isFinite(qty) || qty <= 0) return fail("G9_SYMBOL_LIMITS", "FSFX_QTY_INVALID", "Order quantity must be > 0.");
    if (qty > Number(rp.maxQtyPerOrder || 1)) return fail("G9_SYMBOL_LIMITS", "FSFX_QTY_EXCEEDED", `Order qty ${qty} exceeds maxQtyPerOrder cap (${rp.maxQtyPerOrder}).`);
    const openCount = Array.isArray(st.openPositions) ? st.openPositions.length : 0;
    if (!order.isReduceOnly && openCount >= Number(rp.maxOpenPositions || 2)) {
      return fail("G9_SYMBOL_LIMITS", "FSFX_MAX_POSITIONS", `Open positions (${openCount}) reached account cap (${rp.maxOpenPositions}).`);
    }
    if (seenIdempotencyKeys && order.idempotencyKey && seenIdempotencyKeys.has(order.idempotencyKey)) {
      return fail("G9_IDEMPOTENCY", "FSFX_DUPLICATE_ORDER", `Idempotency key already processed: ${order.idempotencyKey}`);
    }
  }
  pass("G9_LIMITS_IDEMPOTENCY", `${sym} qty=${order.qty} within caps`);

  return { allowed: true, code: "ALLOWED", detail: "All 9 FlowStateFx risk & compliance gates passed.", trace, metrics, policy };
}

module.exports = { normalizeUnderlying, getActiveNewsBlackout, computeDrawdownMetrics, evaluateEquityTick, evaluatePropRiskGuard };
