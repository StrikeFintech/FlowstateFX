"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { ensureDir, resolveVaultKey, buildAad, encryptJson, decryptJson, atomicWriteJson, readJsonSafe, maskSecret } = require("./vault_crypto");
const { resolveFirmPolicy } = require("./firm_compliance_matrix");

const VALID_APPROACHES = new Set([
  "ctrader", "tradovate", "projectx", "mt5_cloud", "mt5_ea", "webhook", "delta_crypto", "binance_crypto",
]);

const DEFAULT_RISK_PROFILE = {
  currency: "USD",
  startingBalance: 50000,
  dailyLossFirmLimitPct: 5.0,
  dailyLossSafetyCushionPct: 3.5,
  dailyLossHardAmount: null,
  maxDrawdownType: "trailing_eod",
  maxDrawdownFirmLimitPct: 10.0,
  maxDrawdownSafetyCushionPct: 8.0,
  lockFloorAtStartingBalance: true,
  dayResetTimeUtc: "22:00",
  maxQtyPerOrder: 1.0,
  maxOpenPositions: 2,
  defaultRiskPctPerTrade: 0.5,
  allowedSymbols: ["XAUUSD", "EURUSD", "GBPUSD", "BTCUSD"],
  distinctStrategyOnly: false,
  blockOppositeSideCrossAccount: true,
  newsBlackoutEnabled: true,
  newsBufferMinutesBefore: 3,
  newsBufferMinutesAfter: 3,
  staleEquityTimeoutSec: 45,
};

function sanitizeRiskProfile(input = {}) {
  const r = { ...DEFAULT_RISK_PROFILE, ...(input || {}) };
  r.startingBalance = Math.max(100, Number(r.startingBalance) || 50000);
  r.dailyLossFirmLimitPct = Math.max(0.5, Math.min(50, Number(r.dailyLossFirmLimitPct) || 5.0));
  r.dailyLossSafetyCushionPct = Math.max(0.25, Math.min(r.dailyLossFirmLimitPct, Number(r.dailyLossSafetyCushionPct) || 3.5));
  r.dailyLossHardAmount = r.dailyLossHardAmount !== null && r.dailyLossHardAmount !== "" && Number(r.dailyLossHardAmount) > 0 ? Number(r.dailyLossHardAmount) : null;
  if (!["static", "trailing_eod", "trailing_intraday"].includes(r.maxDrawdownType)) r.maxDrawdownType = "trailing_eod";
  r.maxDrawdownFirmLimitPct = Math.max(1, Math.min(80, Number(r.maxDrawdownFirmLimitPct) || 10.0));
  r.maxDrawdownSafetyCushionPct = Math.max(0.5, Math.min(r.maxDrawdownFirmLimitPct, Number(r.maxDrawdownSafetyCushionPct) || 8.0));
  r.lockFloorAtStartingBalance = Boolean(r.lockFloorAtStartingBalance);
  r.dayResetTimeUtc = /^\d{2}:\d{2}$/.test(String(r.dayResetTimeUtc || "")) ? r.dayResetTimeUtc : "22:00";
  r.maxQtyPerOrder = Math.max(0.01, Number(r.maxQtyPerOrder) || 1.0);
  r.maxOpenPositions = Math.max(1, Math.min(50, parseInt(r.maxOpenPositions, 10) || 2));
  r.defaultRiskPctPerTrade = Math.max(0.05, Math.min(5.0, Number(r.defaultRiskPctPerTrade) || 0.5));
  r.allowedSymbols = Array.isArray(r.allowedSymbols) ? r.allowedSymbols.map((s) => String(s || "").trim().toUpperCase()).filter(Boolean) : [];
  r.distinctStrategyOnly = Boolean(r.distinctStrategyOnly);
  r.blockOppositeSideCrossAccount = r.blockOppositeSideCrossAccount !== false;
  r.newsBlackoutEnabled = r.newsBlackoutEnabled !== false;
  r.newsBufferMinutesBefore = Math.max(0, Math.min(60, Number(r.newsBufferMinutesBefore ?? 3)));
  r.newsBufferMinutesAfter = Math.max(0, Math.min(60, Number(r.newsBufferMinutesAfter ?? 3)));
  r.staleEquityTimeoutSec = Math.max(10, Math.min(600, Number(r.staleEquityTimeoutSec) || 45));
  return r;
}

function maskCredentialsForUi(_approach, creds = {}) {
  const out = {};
  const secretKeys = new Set(["clientSecret", "accessToken", "refreshToken", "password", "sec", "mdAccessToken", "apiKey", "apiSecret", "jwtToken", "apiToken", "hmacSecret", "relayHmacSecret", "webhookSecret"]);
  for (const [k, v] of Object.entries(creds || {})) {
    if (secretKeys.has(k)) {
      out[k] = v ? maskSecret(v) : "";
      out[`${k}Set`] = Boolean(v);
    } else if (k === "customHeaders" && v && typeof v === "object") {
      const m = {};
      for (const [hk, hv] of Object.entries(v)) m[hk] = /auth|key|token|secret/i.test(hk) ? maskSecret(hv) : hv;
      out[k] = m;
    } else {
      out[k] = v;
    }
  }
  return out;
}

class PropStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    ensureDir(dataDir);
    this.vaultKey = resolveVaultKey(dataDir);
    this.accountsFile = path.join(dataDir, "fsfx_accounts.json");
    this.routesFile = path.join(dataDir, "fsfx_routes.json");
    this.newsFile = path.join(dataDir, "fsfx_news_calendar.json");
    this.stateFile = path.join(dataDir, "fsfx_state.json");
    this.auditFile = path.join(dataDir, "fsfx_audit.jsonl");
    this._ensureInitialFiles();
  }

  _ensureInitialFiles() {
    if (!fs.existsSync(this.accountsFile)) atomicWriteJson(this.accountsFile, { schemaVersion: 2, updatedAt: new Date().toISOString(), accounts: [] });
    if (!fs.existsSync(this.routesFile)) atomicWriteJson(this.routesFile, { schemaVersion: 1, updatedAt: new Date().toISOString(), routes: [] });
    if (!fs.existsSync(this.newsFile)) {
      atomicWriteJson(this.newsFile, {
        schemaVersion: 1,
        updatedAt: new Date().toISOString(),
        events: [
          { id: "news_fomc_sample", title: "US FOMC Rate Decision & Statement", currency: "USD", impact: "HIGH", scheduledUtc: "2026-12-16T19:00:00.000Z", bufferBeforeMin: 5, bufferAfterMin: 5, enabled: true },
          { id: "news_nfp_sample", title: "US Non-Farm Payrolls (NFP)", currency: "USD", impact: "HIGH", scheduledUtc: "2027-01-08T13:30:00.000Z", bufferBeforeMin: 5, bufferAfterMin: 5, enabled: true },
          { id: "news_cpi_sample", title: "US Core CPI m/m", currency: "USD", impact: "HIGH", scheduledUtc: "2027-01-13T13:30:00.000Z", bufferBeforeMin: 5, bufferAfterMin: 5, enabled: true },
        ],
      });
    }
    if (!fs.existsSync(this.stateFile)) {
      atomicWriteJson(this.stateFile, { schemaVersion: 1, updatedAt: new Date().toISOString(), globalKillSwitch: false, userKillSwitches: {}, accounts: {} });
    }
  }

  _readAccountsRaw() {
    const doc = readJsonSafe(this.accountsFile, { schemaVersion: 2, accounts: [] });
    return Array.isArray(doc.accounts) ? doc.accounts : [];
  }

  _writeAccountsRaw(accounts) {
    atomicWriteJson(this.accountsFile, { schemaVersion: 2, updatedAt: new Date().toISOString(), accounts });
  }

  getAccountRaw(accountId) {
    return this._readAccountsRaw().find((a) => a.accountId === accountId) || null;
  }

  decryptAccountCredentials(account) {
    if (!account || !account.credentialsEnc) return {};
    return decryptJson(account.credentialsEnc, this.vaultKey, buildAad(account.ownerUserId, account.accountId));
  }

  getAccountWithCredentials(accountId) {
    const acc = this.getAccountRaw(accountId);
    if (!acc) return null;
    return { ...acc, credentials: this.decryptAccountCredentials(acc) };
  }

  listAccounts(ownerUserId = null, { includeAll = false } = {}) {
    const accounts = this._readAccountsRaw();
    const state = this.getState();
    return accounts
      .filter((a) => includeAll || a.ownerUserId === ownerUserId)
      .map((a) => {
        let masked = {};
        try { masked = maskCredentialsForUi(a.approach, this.decryptAccountCredentials(a)); } catch (_) { masked = { decryptError: true }; }
        const policy = resolveFirmPolicy({
          firmKey: a.firmKey,
          firmName: a.firmName,
          approach: a.approach,
          environment: a.environment,
          startingBalance: a.riskProfile && a.riskProfile.startingBalance,
        });
        return {
          accountId: a.accountId,
          ownerUserId: a.ownerUserId,
          label: a.label,
          firmKey: policy.firmKey,
          firmName: a.firmName,
          approach: a.approach,
          marketClass: a.marketClass,
          environment: a.environment,
          enabled: Boolean(a.enabled),
          dryRun: Boolean(a.dryRun),
          executionMode: a.executionMode || policy.recommendedExecutionMode,
          executionOriginMode: a.executionOriginMode,
          firmPolicy: policy,
          complianceAttested: a.complianceAttested,
          riskProfile: a.riskProfile,
          credentialsMasked: masked,
          runtimeState: (state.accounts && state.accounts[a.accountId]) || null,
          createdAt: a.createdAt,
          updatedAt: a.updatedAt,
        };
      });
  }

  createAccount(ownerUserId, payload = {}) {
    const approach = String(payload.approach || "").trim();
    if (!VALID_APPROACHES.has(approach)) throw new Error("INVALID_APPROACH");
    const label = String(payload.label || "").trim();
    if (!label) throw new Error("LABEL_REQUIRED");

    const environment = ["demo", "evaluation", "funded", "live"].includes(payload.environment) ? payload.environment : "demo";
    const startingBalance = Number((payload.riskProfile && payload.riskProfile.startingBalance) || 50000);
    const policy = resolveFirmPolicy({
      firmKey: payload.firmKey,
      firmName: payload.firmName,
      approach,
      environment,
      startingBalance,
    });

    // Enforce firm-driven execution mode auto-selection
    let executionMode = payload.executionMode === "auto_live" || payload.executionMode === "manual_copilot"
      ? payload.executionMode
      : policy.recommendedExecutionMode;
    if (policy.hardBlockAutoLive) {
      executionMode = "manual_copilot";
    }

    const accountId = `fsfx_${crypto.randomBytes(6).toString("hex")}`;
    const creds = { ...(payload.credentials || {}) };
    if ((approach === "mt5_ea" || approach === "projectx") && !creds.hmacSecret && !creds.relayHmacSecret) {
      const secret = crypto.randomBytes(32).toString("hex");
      if (approach === "mt5_ea") creds.hmacSecret = secret;
      if (approach === "projectx") creds.relayHmacSecret = secret;
    }

    const executionOriginMode = payload.executionOriginMode || policy.recommendedOriginMode;
    const marketClass =
      payload.marketClass ||
      (approach === "delta_crypto" || approach === "binance_crypto"
        ? "crypto"
        : approach === "tradovate" || approach === "projectx"
        ? "futures_prop"
        : "forex_prop");

    const riskProfile = sanitizeRiskProfile({
      dayResetTimeUtc: policy.recommendedDayResetUtc,
      maxDrawdownType: policy.recommendedMaxDdType,
      dailyLossSafetyCushionPct: policy.recommendedDailyCushionPct,
      distinctStrategyOnly: policy.recommendedDistinctStrategyOnly,
      newsBufferMinutesBefore: policy.recommendedNewsBufferMin,
      newsBufferMinutesAfter: policy.recommendedNewsBufferMin,
      ...(payload.riskProfile || {}),
    });

    const nowIso = new Date().toISOString();
    const record = {
      accountId,
      ownerUserId,
      label: label.slice(0, 80),
      firmKey: policy.firmKey,
      firmName: String(payload.firmName || policy.firmLabel).trim().slice(0, 60),
      approach,
      marketClass,
      environment,
      enabled: executionMode === "manual_copilot" ? true : false, // Manual Co-Pilot can be active safely right away
      dryRun: executionMode === "manual_copilot" ? false : true,
      executionMode,
      executionOriginMode,
      complianceAttested: {
        attested: false,
        attestedAt: null,
        checklistVersion: "v1.0.1",
        allowDirectVpsOverride: false,
        notes: "",
      },
      riskProfile,
      credentialsEnc: encryptJson(creds, this.vaultKey, buildAad(ownerUserId, accountId)),
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const accounts = this._readAccountsRaw();
    accounts.push(record);
    this._writeAccountsRaw(accounts);

    this.updateAccountState(accountId, {
      balance: riskProfile.startingBalance,
      equity: riskProfile.startingBalance,
      dayStartEquity: riskProfile.startingBalance,
      highWaterMark: riskProfile.startingBalance,
      floatingPnl: 0,
      openPositions: [],
      dayKeyUtc: nowIso.slice(0, 10),
      lockedDaily: false,
      lockedHard: false,
      lockReason: "",
      lastEquityAt: null,
    });

    return {
      accountId,
      hmacSecretGenerated: creds.hmacSecret || creds.relayHmacSecret || null,
      firmPolicy: policy,
      account: this.listAccounts(ownerUserId).find((a) => a.accountId === accountId),
    };
  }

  updateAccount(ownerUserId, accountId, patch = {}, { isAdmin = false } = {}) {
    const accounts = this._readAccountsRaw();
    const idx = accounts.findIndex((a) => a.accountId === accountId);
    if (idx === -1) throw new Error("ACCOUNT_NOT_FOUND");
    const acc = accounts[idx];
    if (!isAdmin && acc.ownerUserId !== ownerUserId) throw new Error("FORBIDDEN_ACCOUNT");

    if (patch.label !== undefined) acc.label = String(patch.label).trim().slice(0, 80) || acc.label;
    if (patch.firmKey !== undefined) acc.firmKey = String(patch.firmKey).trim();
    if (patch.firmName !== undefined) acc.firmName = String(patch.firmName).trim().slice(0, 60) || acc.firmName;
    if (patch.environment && ["demo", "evaluation", "funded", "live"].includes(patch.environment)) acc.environment = patch.environment;
    if (patch.executionOriginMode && ["vps_direct", "local_device_relay", "read_only_analytics", "personal_ea_poll"].includes(patch.executionOriginMode)) {
      acc.executionOriginMode = patch.executionOriginMode;
    }
    if (patch.riskProfile) {
      acc.riskProfile = sanitizeRiskProfile({ ...acc.riskProfile, ...patch.riskProfile });
    }

    // Re-evaluate firm policy if firm/size/environment changed (e.g. upgraded TopstepX Combine -> Funded or FundedNext -> $50k)
    const policy = resolveFirmPolicy({
      firmKey: acc.firmKey,
      firmName: acc.firmName,
      approach: acc.approach,
      environment: acc.environment,
      startingBalance: acc.riskProfile && acc.riskProfile.startingBalance,
    });
    acc.firmKey = policy.firmKey;
    if (policy.hardBlockAutoLive) {
      acc.executionMode = "manual_copilot";
      acc.executionOriginMode = "read_only_analytics";
    } else if (patch.executionMode === "manual_copilot" || patch.executionMode === "auto_live") {
      acc.executionMode = patch.executionMode;
    }

    if (patch.credentials && typeof patch.credentials === "object") {
      const merged = { ...this.decryptAccountCredentials(acc) };
      for (const [k, v] of Object.entries(patch.credentials)) {
        if (v !== undefined && v !== null && v !== "") merged[k] = v;
      }
      acc.credentialsEnc = encryptJson(merged, this.vaultKey, buildAad(acc.ownerUserId, acc.accountId));
    }
    acc.updatedAt = new Date().toISOString();
    accounts[idx] = acc;
    this._writeAccountsRaw(accounts);
    return this.listAccounts(acc.ownerUserId).find((a) => a.accountId === accountId);
  }

  rotateHmacSecret(ownerUserId, accountId, { isAdmin = false } = {}) {
    const accounts = this._readAccountsRaw();
    const idx = accounts.findIndex((a) => a.accountId === accountId);
    if (idx === -1) throw new Error("ACCOUNT_NOT_FOUND");
    const acc = accounts[idx];
    if (!isAdmin && acc.ownerUserId !== ownerUserId) throw new Error("FORBIDDEN_ACCOUNT");
    const creds = this.decryptAccountCredentials(acc);
    const newSecret = crypto.randomBytes(32).toString("hex");
    if (acc.approach === "projectx") creds.relayHmacSecret = newSecret;
    else creds.hmacSecret = newSecret;
    acc.credentialsEnc = encryptJson(creds, this.vaultKey, buildAad(acc.ownerUserId, acc.accountId));
    acc.updatedAt = new Date().toISOString();
    accounts[idx] = acc;
    this._writeAccountsRaw(accounts);
    return { accountId, newSecret };
  }

  attestCompliance(ownerUserId, accountId, { notes = "", allowDirectVpsOverride = false } = {}, { isAdmin = false } = {}) {
    const accounts = this._readAccountsRaw();
    const idx = accounts.findIndex((a) => a.accountId === accountId);
    if (idx === -1) throw new Error("ACCOUNT_NOT_FOUND");
    const acc = accounts[idx];
    if (!isAdmin && acc.ownerUserId !== ownerUserId) throw new Error("FORBIDDEN_ACCOUNT");
    acc.complianceAttested = {
      attested: true,
      attestedAt: new Date().toISOString(),
      checklistVersion: "v1.0.1",
      allowDirectVpsOverride: Boolean(allowDirectVpsOverride),
      notes: String(notes || "").trim().slice(0, 240),
    };
    acc.updatedAt = new Date().toISOString();
    accounts[idx] = acc;
    this._writeAccountsRaw(accounts);
    return acc.complianceAttested;
  }

  toggleAccount(ownerUserId, accountId, { enabled, dryRun, executionMode }, { isAdmin = false } = {}) {
    const accounts = this._readAccountsRaw();
    const idx = accounts.findIndex((a) => a.accountId === accountId);
    if (idx === -1) throw new Error("ACCOUNT_NOT_FOUND");
    const acc = accounts[idx];
    if (!isAdmin && acc.ownerUserId !== ownerUserId) throw new Error("FORBIDDEN_ACCOUNT");

    const policy = resolveFirmPolicy({
      firmKey: acc.firmKey,
      firmName: acc.firmName,
      approach: acc.approach,
      environment: acc.environment,
      startingBalance: acc.riskProfile && acc.riskProfile.startingBalance,
    });

    const nextMode = executionMode === "manual_copilot" || executionMode === "auto_live"
      ? executionMode
      : (acc.executionMode || policy.recommendedExecutionMode);

    if (nextMode === "auto_live" && policy.hardBlockAutoLive) {
      const err = new Error("AUTO_LIVE_PROHIBITED_BY_FIRM_POLICY");
      err.detail = policy.policySummary;
      throw err;
    }

    const nextDryRun = dryRun !== undefined ? Boolean(dryRun) : Boolean(acc.dryRun);
    const nextEnabled = enabled !== undefined ? Boolean(enabled) : Boolean(acc.enabled);
    if (nextMode === "auto_live" && nextEnabled && !nextDryRun && !(acc.complianceAttested && acc.complianceAttested.attested)) {
      throw new Error("COMPLIANCE_ATTESTATION_REQUIRED");
    }

    acc.executionMode = nextMode;
    acc.enabled = nextEnabled;
    acc.dryRun = nextMode === "manual_copilot" ? false : nextDryRun;
    acc.updatedAt = new Date().toISOString();
    accounts[idx] = acc;
    this._writeAccountsRaw(accounts);
    return this.listAccounts(acc.ownerUserId).find((a) => a.accountId === accountId);
  }

  deleteAccount(ownerUserId, accountId, { isAdmin = false } = {}) {
    const accounts = this._readAccountsRaw();
    const acc = accounts.find((a) => a.accountId === accountId);
    if (!acc) throw new Error("ACCOUNT_NOT_FOUND");
    if (!isAdmin && acc.ownerUserId !== ownerUserId) throw new Error("FORBIDDEN_ACCOUNT");
    this._writeAccountsRaw(accounts.filter((a) => a.accountId !== accountId));
    this._writeRoutesRaw(this._readRoutesRaw().filter((r) => r.propAccountId !== accountId));
    const state = this.getState();
    if (state.accounts && state.accounts[accountId]) {
      delete state.accounts[accountId];
      this._saveState(state);
    }
    return { deleted: true, accountId };
  }

  _readRoutesRaw() {
    const doc = readJsonSafe(this.routesFile, { schemaVersion: 1, routes: [] });
    return Array.isArray(doc.routes) ? doc.routes : [];
  }
  _writeRoutesRaw(routes) { atomicWriteJson(this.routesFile, { schemaVersion: 1, updatedAt: new Date().toISOString(), routes }); }
  listRoutes(ownerUserId = null, { includeAll = false } = {}) { return this._readRoutesRaw().filter((r) => includeAll || r.ownerUserId === ownerUserId); }

  upsertRoute(ownerUserId, payload = {}) {
    const acc = this.getAccountRaw(payload.propAccountId);
    if (!acc || acc.ownerUserId !== ownerUserId) throw new Error("INVALID_PROP_ACCOUNT");
    const routes = this._readRoutesRaw();
    const routeId = payload.routeId || `rt_${crypto.randomBytes(5).toString("hex")}`;
    const idx = routes.findIndex((r) => r.routeId === routeId && r.ownerUserId === ownerUserId);
    const record = {
      routeId, ownerUserId, propAccountId: acc.accountId,
      strategyKey: String(payload.strategyKey || "first_engulfing").trim(),
      sourceSymbolFilter: String(payload.sourceSymbolFilter || "*").trim().toUpperCase(),
      targetSymbol: String(payload.targetSymbol || "XAUUSD").trim().toUpperCase(),
      qtyMode: payload.qtyMode === "risk_pct" ? "risk_pct" : "fixed",
      fixedQty: Math.max(0.01, Number(payload.fixedQty) || 0.1),
      riskPct: Math.max(0.05, Math.min(5, Number(payload.riskPct) || 0.5)),
      enabled: payload.enabled !== false,
      updatedAt: new Date().toISOString(),
    };
    if (idx === -1) routes.push(record);
    else routes[idx] = record;
    this._writeRoutesRaw(routes);
    return record;
  }

  deleteRoute(ownerUserId, routeId, { isAdmin = false } = {}) {
    const routes = this._readRoutesRaw();
    const target = routes.find((r) => r.routeId === routeId);
    if (!target) throw new Error("ROUTE_NOT_FOUND");
    if (!isAdmin && target.ownerUserId !== ownerUserId) throw new Error("FORBIDDEN_ROUTE");
    this._writeRoutesRaw(routes.filter((r) => r.routeId !== routeId));
    return { deleted: true, routeId };
  }

  getNewsCalendar() {
    const doc = readJsonSafe(this.newsFile, { schemaVersion: 1, events: [] });
    return Array.isArray(doc.events) ? doc.events : [];
  }

  saveNewsCalendar(events) {
    const clean = (Array.isArray(events) ? events : [])
      .filter((e) => e && e.title && e.scheduledUtc)
      .map((e) => ({
        id: String(e.id || `news_${crypto.randomBytes(4).toString("hex")}`),
        title: String(e.title).trim().slice(0, 120),
        currency: String(e.currency || "USD").trim().toUpperCase().slice(0, 6),
        impact: ["HIGH", "MEDIUM"].includes(String(e.impact || "").toUpperCase()) ? String(e.impact).toUpperCase() : "HIGH",
        scheduledUtc: new Date(e.scheduledUtc).toISOString(),
        bufferBeforeMin: Math.max(0, Math.min(60, Number(e.bufferBeforeMin ?? 3))),
        bufferAfterMin: Math.max(0, Math.min(60, Number(e.bufferAfterMin ?? 3))),
        enabled: e.enabled !== false,
      }));
    atomicWriteJson(this.newsFile, { schemaVersion: 1, updatedAt: new Date().toISOString(), events: clean });
    return clean;
  }

  getState() { return readJsonSafe(this.stateFile, { schemaVersion: 1, globalKillSwitch: false, userKillSwitches: {}, accounts: {} }); }
  _saveState(state) { atomicWriteJson(this.stateFile, { ...state, schemaVersion: 1, updatedAt: new Date().toISOString() }); }

  setKillSwitch({ active, userId = null, scope = "user" }) {
    const state = this.getState();
    if (scope === "global") state.globalKillSwitch = Boolean(active);
    else if (userId) { state.userKillSwitches = state.userKillSwitches || {}; state.userKillSwitches[userId] = Boolean(active); }
    this._saveState(state);
    return state;
  }

  updateAccountState(accountId, patch = {}) {
    const state = this.getState();
    state.accounts = state.accounts || {};
    state.accounts[accountId] = { ...(state.accounts[accountId] || {}), ...patch, updatedAt: new Date().toISOString() };
    this._saveState(state);
    return state.accounts[accountId];
  }

  appendAudit(entry) {
    const row = { ts: new Date().toISOString(), app: "FlowStateFx", ...entry };
    ensureDir(this.dataDir);
    fs.appendFileSync(this.auditFile, JSON.stringify(row) + "\n", { encoding: "utf8", mode: 0o600 });
    return row;
  }

  readAudit({ ownerUserId = null, includeAll = false, accountId = null, decision = null, limit = 100 } = {}) {
    if (!fs.existsSync(this.auditFile)) return [];
    const lines = fs.readFileSync(this.auditFile, "utf8").split("\n").filter(Boolean);
    const out = [];
    for (let i = lines.length - 1; i >= 0 && out.length < Math.min(500, Math.max(1, limit)); i--) {
      try {
        const row = JSON.parse(lines[i]);
        if (!includeAll && ownerUserId && row.ownerUserId && row.ownerUserId !== ownerUserId) continue;
        if (accountId && row.propAccountId !== accountId) continue;
        if (decision && row.decision !== decision) continue;
        out.push(row);
      } catch (_) {}
    }
    return out;
  }
}

module.exports = { PropStore, VALID_APPROACHES, DEFAULT_RISK_PROFILE, sanitizeRiskProfile, maskCredentialsForUi };
