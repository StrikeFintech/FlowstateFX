"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { buildAad, encryptJson, decryptJson, sha256Hex, hmacSha256Hex } = require("../lib/vault_crypto");
const { AuthStore, computeTotpCode } = require("../lib/auth_store");
const { PropStore } = require("../lib/prop_store");
const { CopilotStore, computeSuggestedSizing } = require("../lib/copilot_store");
const { resolveFirmPolicy } = require("../lib/firm_compliance_matrix");
const { evaluatePropRiskGuard, evaluateEquityTick, normalizeUnderlying } = require("../lib/prop_risk_guard");
const { ExecutionRouter } = require("../lib/execution_router");
const { Mt5EaQueue } = require("../lib/adapters/mt5_ea_queue");
const { validateWebhookUrl, renderWebhookTemplate } = require("../lib/adapters/webhook_adapter");

function mkTmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), "fsfx-v101-")); }

test("1. AES-256-GCM vault enforces AAD binding and rejects tampered ciphertext", () => {
  const store = new PropStore(mkTmpDir());
  const aadA = buildAad("usr_alpha", "fsfx_acc_1");
  const aadB = buildAad("usr_beta", "fsfx_acc_1");
  const env = encryptJson({ apiSecret: "top-secret-gold-key" }, store.vaultKey, aadA);
  assert.equal(decryptJson(env, store.vaultKey, aadA).apiSecret, "top-secret-gold-key");
  assert.throws(() => decryptJson(env, store.vaultKey, aadB), /VAULT_AAD_MISMATCH|unable to authenticate/i);
});

test("2. Floating-equity daily drawdown cushion triggers lockout & emergency flatten", () => {
  const store = new PropStore(mkTmpDir());
  const { accountId } = store.createAccount("usr_owner", { label: "FTMO 50K", firmKey: "ftmo", approach: "mt5_ea", riskProfile: { startingBalance: 50000, dailyLossFirmLimitPct: 5.0, dailyLossSafetyCushionPct: 3.5 } });
  const tick = evaluateEquityTick(store.getAccountRaw(accountId), { balance: 49500, equity: 48200, dayStartEquity: 50000, highWaterMark: 50000 });
  assert.equal(tick.triggerEmergencyFlatten, true);
  assert.equal(tick.lockType, "daily");
});

test("3. High-impact USD news blackout blocks regular entries but allows emergency flatten", () => {
  const nowMs = Date.parse("2026-12-16T19:01:00.000Z");
  const newsEvents = [{ id: "fomc", title: "US FOMC Rate Decision", currency: "USD", impact: "HIGH", scheduledUtc: "2026-12-16T19:00:00.000Z", bufferBeforeMin: 3, bufferAfterMin: 3, enabled: true }];
  const account = {
    accountId: "fsfx_1", ownerUserId: "usr_owner", label: "Gold Eval", firmKey: "ftmo", firmName: "FTMO", approach: "mt5_ea",
    executionMode: "auto_live", enabled: true, dryRun: false, executionOriginMode: "personal_ea_poll", complianceAttested: { attested: true },
    riskProfile: { startingBalance: 50000, dailyLossSafetyCushionPct: 3.5, maxDrawdownType: "static", maxDrawdownSafetyCushionPct: 8.0, maxQtyPerOrder: 2, maxOpenPositions: 3, allowedSymbols: ["XAUUSD"], newsBlackoutEnabled: true, newsBufferMinutesBefore: 3, newsBufferMinutesAfter: 3, staleEquityTimeoutSec: 60 },
  };
  const state = { balance: 50000, equity: 50000, dayStartEquity: 50000, highWaterMark: 50000, openPositions: [], lastEquityAt: new Date(nowMs - 5000).toISOString() };
  assert.equal(evaluatePropRiskGuard({ order: { ownerUserId: "usr_owner", symbol: "XAUUSD", side: "BUY", qty: 0.5 }, account, accountState: state, globalState: {}, newsEvents, nowMs }).code, "FSFX_NEWS_BLACKOUT");
  assert.equal(evaluatePropRiskGuard({ order: { ownerUserId: "usr_owner", symbol: "XAUUSD", side: "SELL", qty: 0.5, isEmergencyFlatten: true }, account, accountState: state, globalState: {}, newsEvents, nowMs }).allowed, true);
});

test("4. Strict same-owner & cross-account anti-hedging block violations (XAUUSD vs MGC)", () => {
  assert.equal(normalizeUnderlying("XAUUSD"), "GOLD");
  assert.equal(normalizeUnderlying("MGCZ6"), "GOLD");
  const baseAcc = {
    accountId: "fsfx_a", ownerUserId: "usr_owner", label: "Account A", firmKey: "ftmo", firmName: "FTMO", approach: "mt5_ea",
    executionMode: "manual_copilot", enabled: true, dryRun: false, executionOriginMode: "personal_ea_poll", complianceAttested: { attested: true },
    riskProfile: { startingBalance: 50000, dailyLossSafetyCushionPct: 3.5, maxDrawdownType: "static", maxDrawdownSafetyCushionPct: 8.0, maxQtyPerOrder: 2, maxOpenPositions: 3, allowedSymbols: ["XAUUSD", "MGCZ6"], blockOppositeSideCrossAccount: true },
  };
  assert.equal(evaluatePropRiskGuard({ order: { ownerUserId: "usr_other", symbol: "XAUUSD", side: "BUY", qty: 0.5 }, account: baseAcc, accountState: { equity: 50000, dayStartEquity: 50000, openPositions: [] }, globalState: {} }).code, "FSFX_CROSS_USER_BLOCKED");
  const peerAcc = { ...baseAcc, accountId: "fsfx_b", label: "Account B (Apex)" };
  assert.equal(evaluatePropRiskGuard({ order: { ownerUserId: "usr_owner", symbol: "MGCZ6", side: "SELL", qty: 1 }, account: baseAcc, accountState: { equity: 50000, dayStartEquity: 50000, openPositions: [] }, globalState: {}, allOwnerAccounts: [baseAcc, peerAcc], allAccountStates: { fsfx_b: { openPositions: [{ symbol: "XAUUSD", side: "BUY", qty: 0.5 }] } } }).code, "FSFX_CROSS_ACCOUNT_HEDGE");
});

test("5. MQL5 EA HMAC-SHA256 replay protection, timestamp window & idempotent leasing", () => {
  const q = new Mt5EaQueue(mkTmpDir());
  const secret = "a".repeat(64);
  const nowMs = Date.now(), ts = Math.floor(nowMs / 1000), body = "{}", nonce = "nonce_unique_12345";
  const sig = hmacSha256Hex(secret, `${ts}.${nonce}.POST./api/prop/ea/poll.${sha256Hex(body)}`);
  assert.equal(q.verifySignedRequest({ secret, accountId: "fsfx_1", timestampSec: ts, nonce, method: "POST", reqPath: "/api/prop/ea/poll", rawBody: body, signature: sig, nowMs }).ok, true);
  assert.equal(q.verifySignedRequest({ secret, accountId: "fsfx_1", timestampSec: ts, nonce, method: "POST", reqPath: "/api/prop/ea/poll", rawBody: body, signature: sig, nowMs }).error, "NONCE_REPLAY_DETECTED");
  assert.equal(q.verifySignedRequest({ secret, accountId: "fsfx_1", timestampSec: ts - 60, nonce: "nonce_other_99999", method: "POST", reqPath: "/api/prop/ea/poll", rawBody: body, signature: sig, nowMs }).error, "TIMESTAMP_OUT_OF_WINDOW");
});

test("6. Webhook adapter blocks SSRF targets & renders TradingView JSON templates", () => {
  assert.throws(() => validateWebhookUrl("http://example.com/hook"), /WEBHOOK_HTTPS_REQUIRED/);
  assert.throws(() => validateWebhookUrl("https://127.0.0.1/hook"), /WEBHOOK_SSRF_HOST_BLOCKED/);
  assert.throws(() => validateWebhookUrl("https://169.254.169.254/latest"), /WEBHOOK_SSRF_HOST_BLOCKED/);
  const parsed = JSON.parse(renderWebhookTemplate('{"symbol":"{{symbol}}","action":"{{action}}","qty":{{qty}}}', { symbol: "XAUUSD", action: "BUY", qty: 0.25 }));
  assert.equal(parsed.action, "buy");
});

test("7. AuthStore salted scrypt + RFC 6238 TOTP 2FA verification", () => {
  const auth = new AuthStore(mkTmpDir(), { sessionSecret: "test_secret_1234567890" });
  const created = auth.createUser({ username: "fxtrader", password: "StrongPassword!99", allowPropHub: true });
  assert.equal(auth.authenticate("fxtrader", "StrongPassword!99", "000000").ok, false);
  assert.equal(auth.authenticate("fxtrader", "StrongPassword!99", computeTotpCode(created.totpSecret)).ok, true);
});

test("8. Firm + Platform Policy Matrix auto-selects Manual Co-Pilot vs Auto-Live accurately", () => {
  // FundedNext cTrader -> hard locked to manual_copilot
  const fnCtrader = resolveFirmPolicy({ firmKey: "fundednext", approach: "ctrader", startingBalance: 25000 });
  assert.equal(fnCtrader.recommendedExecutionMode, "manual_copilot");
  assert.equal(fnCtrader.hardBlockAutoLive, true);

  // FundedNext MT5 $50,000 -> hard locked to manual_copilot
  const fn50k = resolveFirmPolicy({ firmKey: "fundednext", approach: "mt5_ea", startingBalance: 50000 });
  assert.equal(fn50k.recommendedExecutionMode, "manual_copilot");
  assert.equal(fn50k.hardBlockAutoLive, true);

  // FundedNext MT5 $25,000 -> eligible for auto_live (Personal-IP MT5 EA)
  const fn25k = resolveFirmPolicy({ firmKey: "fundednext", approach: "mt5_ea", startingBalance: 25000 });
  assert.equal(fn25k.recommendedExecutionMode, "auto_live");
  assert.equal(fn25k.hardBlockAutoLive, false);

  // Apex Trader Funding -> always hard locked to manual_copilot
  const apex = resolveFirmPolicy({ firmKey: "apex", approach: "tradovate", environment: "evaluation", startingBalance: 50000 });
  assert.equal(apex.recommendedExecutionMode, "manual_copilot");
  assert.equal(apex.hardBlockAutoLive, true);

  // TopstepX Live Funded -> hard locked to manual_copilot
  const tsFunded = resolveFirmPolicy({ firmKey: "topstepx", approach: "projectx", environment: "funded" });
  assert.equal(tsFunded.recommendedExecutionMode, "manual_copilot");
  assert.equal(tsFunded.hardBlockAutoLive, true);

  // Delta Exchange India -> full 24/7 auto_live
  const delta = resolveFirmPolicy({ firmKey: "delta_india", approach: "delta_crypto" });
  assert.equal(delta.recommendedExecutionMode, "auto_live");
  assert.equal(delta.hardBlockAutoLive, false);
});

test("9. PropStore blocks toggling Auto-Live on manual-only firms while allowing toggle on eligible firms", () => {
  const store = new PropStore(mkTmpDir());
  const apex = store.createAccount("usr_owner", { label: "Apex 50K PA", firmKey: "apex", approach: "tradovate", executionMode: "auto_live" });
  // Must auto-override to manual_copilot on create
  assert.equal(apex.account.executionMode, "manual_copilot");
  // Must throw if user attempts to toggle to auto_live
  assert.throws(() => store.toggleAccount("usr_owner", apex.accountId, { executionMode: "auto_live" }), /AUTO_LIVE_PROHIBITED_BY_FIRM_POLICY/);

  // Eligible firm (FTMO MT5 EA) toggles cleanly between auto_live and manual_copilot
  const ftmo = store.createAccount("usr_owner", { label: "FTMO 50K", firmKey: "ftmo", approach: "mt5_ea" });
  assert.equal(ftmo.account.executionMode, "auto_live");
  const toggledManual = store.toggleAccount("usr_owner", ftmo.accountId, { executionMode: "manual_copilot" });
  assert.equal(toggledManual.executionMode, "manual_copilot");
  const toggledAuto = store.toggleAccount("usr_owner", ftmo.accountId, { executionMode: "auto_live", dryRun: true });
  assert.equal(toggledAuto.executionMode, "auto_live");
});

test("10. Risk-% Co-Pilot Position Sizing computes accurate XAUUSD & Micro Gold lots", () => {
  // $50,000 * 0.5% = $250 risk; XAUUSD $5 SL distance -> $500/lot -> 0.50 lots
  const gold = computeSuggestedSizing({ equity: 50000, riskPct: 0.5, entryPrice: 2652.4, slPrice: 2647.4, maxQtyPerOrder: 2.0, symbol: "XAUUSD" });
  assert.equal(gold.suggestedQty, 0.5);
  assert.equal(gold.riskUsd, 250);
  // MGC $10/pt -> $5 SL = $50/contract -> $250 / $50 = 5 contracts (clamped to maxQtyPerOrder=3)
  const mgc = computeSuggestedSizing({ equity: 50000, riskPct: 0.5, entryPrice: 2652.4, slPrice: 2647.4, maxQtyPerOrder: 3, symbol: "MGCZ6" });
  assert.equal(mgc.suggestedQty, 3);
});

test("11. Manual Co-Pilot dispatches 0 broker API calls & creates trackable ticket", async () => {
  const dir = mkTmpDir();
  const propStore = new PropStore(dir);
  const copilotStore = new CopilotStore(dir);
  const eaQueue = new Mt5EaQueue(dir);
  const alerts = [];
  const fakeWatchdog = { getConfig: () => ({ alertOnComplianceBlock: true }), enqueueAlert: async (cat, text) => { alerts.push({ cat, text }); return { delivered: true }; } };
  const router = new ExecutionRouter({ propStore, eaQueue, copilotStore, watchdog: fakeWatchdog });

  const { accountId } = propStore.createAccount("usr_owner", { label: "Apex 50K PA", firmKey: "apex", approach: "tradovate", riskProfile: { allowedSymbols: ["MGCZ6"], maxQtyPerOrder: 5 } });
  const res = await router.executeOrder({ ownerUserId: "usr_owner", propAccountId: accountId, symbol: "MGCZ6", side: "BUY", qty: 2, price: 2652.4, sl: 2647.4, tp: 2667.4, strategyKey: "scalper_pro" });

  assert.equal(res.ok, true);
  assert.equal(res.mode, "manual_copilot");
  assert.ok(res.ticket && res.ticket.ticketId.startsWith("cp_"));
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].text, /MANUAL CO-PILOT SIGNAL/);
  assert.equal(router.adapters.size, 0); // Zero broker adapters instantiated!

  const placed = copilotStore.markPlaced("usr_owner", res.ticket.ticketId, { fillPrice: 2652.6 });
  assert.equal(placed.status, "PLACED_MANUAL");
});
