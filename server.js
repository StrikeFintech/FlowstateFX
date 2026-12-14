"use strict";

const express = require("express");
const fs = require("fs");
const path = require("path");
const { AuthStore, ALL_STRATEGIES } = require("./lib/auth_store");
const { PropStore } = require("./lib/prop_store");
const { CopilotStore } = require("./lib/copilot_store");
const { FIRM_CATALOG, resolveFirmPolicy } = require("./lib/firm_compliance_matrix");
const { Mt5EaQueue } = require("./lib/adapters/mt5_ea_queue");
const { ExecutionRouter } = require("./lib/execution_router");
const { TelemetryMonitor } = require("./lib/telemetry_monitor");
const { TelegramWatchdog } = require("./lib/telegram_watchdog");
const { computeDrawdownMetrics, getActiveNewsBlackout } = require("./lib/prop_risk_guard");
const { WEBHOOK_PRESETS } = require("./lib/adapters/webhook_adapter");

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || "").split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0) out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function normalizeClientIp(req) {
  return String(req.ip || (req.socket && req.socket.remoteAddress) || "").replace(/^::ffff:/i, "");
}

function createApp(opts = {}) {
  const appDir = opts.appDir || __dirname;
  const dataDir = opts.dataDir || path.join(appDir, "data");
  const authStore = new AuthStore(dataDir, { sessionSecret: opts.sessionSecret });
  const propStore = new PropStore(dataDir);
  const copilotStore = new CopilotStore(dataDir);
  const eaQueue = new Mt5EaQueue(dataDir);

  const router = new ExecutionRouter({ propStore, eaQueue, copilotStore, watchdog: null });
  const telemetry = new TelemetryMonitor({ propStore, router, eaQueue });
  const watchdog = new TelegramWatchdog({ dataDir, telemetryMonitor: telemetry });
  router.watchdog = watchdog;
  if (!opts.disableWatchdog) watchdog.start();

  const app = express();
  app.set("trust proxy", 1);
  app.use(express.json({ limit: "256kb", verify: (req, _res, buf) => { req.rawBody = buf.toString("utf8"); } }));
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    next();
  });

  function resolveSessionUser(req) {
    const cookies = parseCookies(req);
    const bearer = (req.headers.authorization || "").replace(/^Bearer\s+/i, "").trim();
    return authStore.verifySessionToken(cookies.fsfx_session || bearer);
  }
  function requireAuth(req, res, next) {
    const user = resolveSessionUser(req);
    if (!user) return req.path.startsWith("/api/") ? res.status(401).json({ error: "UNAUTHORIZED" }) : res.redirect(302, "/landing");
    req.user = user; return next();
  }
  function requireAdmin(req, res, next) {
    const user = resolveSessionUser(req);
    if (!user) return req.path.startsWith("/api/") ? res.status(401).json({ error: "UNAUTHORIZED" }) : res.redirect(302, "/landing");
    if (user.role !== "admin") return req.path.startsWith("/api/") ? res.status(403).json({ error: "ADMIN_REQUIRED" }) : res.redirect(302, "/landing");
    req.user = user; return next();
  }
  function requirePropPermission(req, res, next) {
    if (!req.user) return res.status(401).json({ error: "UNAUTHORIZED" });
    if (req.user.role === "admin" || (req.user.permissions && req.user.permissions.allowPropHub)) return next();
    return res.status(403).json({ error: "PROP_HUB_NOT_PERMITTED" });
  }
  function verifyMachineHmac(req, res, next) {
    const accountId = String(req.headers["x-prop-account-id"] || "").trim();
    if (!accountId) return res.status(401).json({ error: "MISSING_ACCOUNT_ID" });
    const full = propStore.getAccountWithCredentials(accountId);
    if (!full) return res.status(404).json({ error: "ACCOUNT_NOT_FOUND" });
    const secret = full.credentials.hmacSecret || full.credentials.relayHmacSecret || "";
    const check = eaQueue.verifySignedRequest({ secret, accountId, timestampSec: req.headers["x-prop-timestamp"], nonce: req.headers["x-prop-nonce"], method: req.method, reqPath: req.path, rawBody: req.rawBody || "", signature: req.headers["x-prop-signature"] });
    if (!check.ok) return res.status(401).json({ error: check.error });
    req.propAccount = full; return next();
  }

  app.get("/health", (_req, res) => res.json({ ok: true, app: "FlowStateFx", version: "1.0.1", timeUtc: new Date().toISOString() }));
  app.get("/api/time", (_req, res) => res.json({ nowMs: Date.now(), isoUtc: new Date().toISOString() }));
  app.get("/landing", (_req, res) => res.sendFile(path.join(appDir, "public", "landing.html")));
  app.get("/landing.html", (_req, res) => res.redirect(301, "/landing"));
  app.get("/", requireAuth, requirePropPermission, (_req, res) => res.sendFile(path.join(appDir, "public", "app.html")));
  app.get("/prop", requireAuth, requirePropPermission, (_req, res) => res.sendFile(path.join(appDir, "public", "app.html")));
  app.get("/overview", requireAdmin, (_req, res) => res.sendFile(path.join(appDir, "views", "overview.html")));
  app.use((req, res, next) => (req.path === "/app.html" ? res.redirect(302, "/") : next()));
  app.use(express.static(path.join(appDir, "public"), { index: false }));

  // Auth
  app.post("/api/auth/request-totp-push", async (req, res) => {
    const { username, password } = req.body || {};
    const issued = authStore.issuePushCode(username, password);
    if (!issued.ok) return res.status(issued.error === "PUSH_COOLDOWN" ? 429 : 401).json(issued);
    const delivery = await watchdog.enqueueAlert("LOGIN_PUSH", `Login Verification Code for ${issued.username}: ${issued.code} (valid 90s)`, issued.telegramChatId);
    return res.json({ ok: true, ttlSec: issued.ttlSec, delivered: delivery.delivered });
  });
  app.post("/api/auth/login", (req, res) => {
    const { username, password, totpCode } = req.body || {};
    const result = authStore.authenticate(username, password, totpCode);
    if (!result.ok) return res.status(401).json({ error: result.error });
    const secure = req.secure || req.headers["x-forwarded-proto"] === "https";
    res.cookie("fsfx_session", result.token, { httpOnly: true, sameSite: "lax", secure: Boolean(secure), maxAge: 12 * 3600 * 1000 });
    return res.json({ ok: true, user: result.user });
  });
  app.post("/api/auth/logout", (_req, res) => { res.clearCookie("fsfx_session"); return res.json({ ok: true }); });
  app.get("/api/auth/me", requireAuth, (req, res) => res.json({ user: req.user, strategies: ALL_STRATEGIES, webhookPresets: WEBHOOK_PRESETS, firmCatalog: FIRM_CATALOG }));

  // Firm Policy Resolver
  app.get("/api/prop/firm-catalog", requireAuth, requirePropPermission, (_req, res) => res.json({ firms: FIRM_CATALOG }));
  app.post("/api/prop/resolve-policy", requireAuth, requirePropPermission, (req, res) => {
    const b = req.body || {};
    res.json({ policy: resolveFirmPolicy({ firmKey: b.firmKey, firmName: b.firmName, approach: b.approach, environment: b.environment, startingBalance: b.startingBalance }) });
  });

  // Accounts
  app.get("/api/prop/accounts", requireAuth, requirePropPermission, (req, res) => {
    const accounts = propStore.listAccounts(req.user.id).map((acc) => ({ ...acc, metrics: computeDrawdownMetrics(acc, acc.runtimeState || {}) }));
    res.json({ accounts, pendingCopilotCount: copilotStore.getPendingCount(req.user.id) });
  });
  app.post("/api/prop/accounts", requireAuth, requirePropPermission, (req, res) => {
    try { res.status(201).json(propStore.createAccount(req.user.id, req.body || {})); }
    catch (err) { res.status(400).json({ error: err.message, detail: err.detail || "" }); }
  });
  app.put("/api/prop/accounts/:id", requireAuth, requirePropPermission, async (req, res) => {
    try {
      const updated = propStore.updateAccount(req.user.id, req.params.id, req.body || {}, { isAdmin: req.user.role === "admin" });
      await router.syncAccountLifecycle(req.params.id);
      res.json({ account: updated });
    } catch (err) {
      res.status(err.message === "FORBIDDEN_ACCOUNT" ? 403 : err.message === "ACCOUNT_NOT_FOUND" ? 404 : 400).json({ error: err.message, detail: err.detail || "" });
    }
  });
  app.delete("/api/prop/accounts/:id", requireAuth, requirePropPermission, async (req, res) => {
    try {
      await router.disconnectAccount(req.params.id);
      eaQueue.purgeAccount(req.params.id);
      res.json(propStore.deleteAccount(req.user.id, req.params.id, { isAdmin: req.user.role === "admin" }));
    } catch (err) { res.status(err.message === "FORBIDDEN_ACCOUNT" ? 403 : 404).json({ error: err.message }); }
  });
  app.post("/api/prop/accounts/:id/toggle", requireAuth, requirePropPermission, async (req, res) => {
    try {
      const updated = propStore.toggleAccount(req.user.id, req.params.id, req.body || {}, { isAdmin: req.user.role === "admin" });
      await router.syncAccountLifecycle(req.params.id);
      res.json({ account: updated });
    } catch (err) { res.status(400).json({ error: err.message, detail: err.detail || "" }); }
  });
  app.post("/api/prop/accounts/:id/attest-compliance", requireAuth, requirePropPermission, (req, res) => {
    try { res.json({ ok: true, complianceAttested: propStore.attestCompliance(req.user.id, req.params.id, req.body || {}, { isAdmin: req.user.role === "admin" }) }); }
    catch (err) { res.status(400).json({ error: err.message }); }
  });
  app.post("/api/prop/accounts/:id/test-connect", requireAuth, requirePropPermission, async (req, res) => {
    try {
      const acc = propStore.getAccountRaw(req.params.id);
      if (!acc) return res.status(404).json({ error: "ACCOUNT_NOT_FOUND" });
      if (req.user.role !== "admin" && acc.ownerUserId !== req.user.id) return res.status(403).json({ error: "FORBIDDEN_ACCOUNT" });
      res.json(await router.testConnection(req.params.id));
    } catch (err) { res.status(502).json({ ok: false, error: err.message }); }
  });
  app.post("/api/prop/accounts/:id/flatten", requireAuth, requirePropPermission, async (req, res) => {
    try { res.json(await router.flattenAccount(req.user.id, req.params.id, (req.body && req.body.reason) || "MANUAL_DESK_FLATTEN", { isAdmin: req.user.role === "admin" })); }
    catch (err) { res.status(400).json({ ok: false, error: err.message }); }
  });
  app.post("/api/prop/accounts/:id/unlock-daily", requireAuth, requirePropPermission, (req, res) => {
    const acc = propStore.getAccountRaw(req.params.id);
    if (!acc) return res.status(404).json({ error: "ACCOUNT_NOT_FOUND" });
    if (req.user.role !== "admin" && acc.ownerUserId !== req.user.id) return res.status(403).json({ error: "FORBIDDEN_ACCOUNT" });
    if (String((req.body && req.body.confirm) || "").trim().toUpperCase() !== "UNLOCK") return res.status(400).json({ error: "CONFIRMATION_REQUIRED" });
    const st = propStore.updateAccountState(req.params.id, { lockedDaily: false, lockReason: "" });
    propStore.appendAudit({ ownerUserId: req.user.id, propAccountId: req.params.id, decision: "ADMIN_UNLOCK", code: "DAILY_LOCK_CLEARED", detail: "Manual daily unlock." });
    res.json({ ok: true, state: st });
  });
  app.post("/api/prop/kill-switch", requireAuth, requirePropPermission, async (req, res) => {
    const { active, flattenAll, scope } = req.body || {};
    const targetScope = scope === "global" && req.user.role === "admin" ? "global" : "user";
    const state = propStore.setKillSwitch({ active: Boolean(active), userId: req.user.id, scope: targetScope });
    let flattened = 0;
    if (active && flattenAll) {
      for (const acc of propStore.listAccounts(req.user.id, { includeAll: targetScope === "global" })) {
        if (acc.enabled && !acc.dryRun) {
          await router.flattenAccount(acc.ownerUserId, acc.accountId, "KILL_SWITCH_FLATTEN", { isAdmin: true }).catch(() => {});
          flattened++;
        }
      }
    }
    res.json({ ok: true, globalKillSwitch: state.globalKillSwitch, userKillSwitch: Boolean(state.userKillSwitches && state.userKillSwitches[req.user.id]), flattened });
  });

  // Manual Co-Pilot Trade Ticket Endpoints
  app.get("/api/prop/copilot/tickets", requireAuth, requirePropPermission, (req, res) => {
    res.json({
      tickets: copilotStore.listTickets(req.user.id, { includeAll: req.user.role === "admin" && req.query.all === "true", status: req.query.status || null }),
      pendingCount: copilotStore.getPendingCount(req.user.id),
    });
  });

  app.post("/api/prop/copilot/tickets/test", requireAuth, requirePropPermission, async (req, res) => {
    const b = req.body || {};
    const acc = propStore.getAccountRaw(b.propAccountId);
    if (!acc) return res.status(404).json({ error: "ACCOUNT_NOT_FOUND" });
    if (req.user.role !== "admin" && acc.ownerUserId !== req.user.id) return res.status(403).json({ error: "FORBIDDEN_ACCOUNT" });
    const out = await router.executeOrder(
      {
        ownerUserId: req.user.id,
        propAccountId: acc.accountId,
        symbol: b.symbol || (acc.riskProfile && acc.riskProfile.allowedSymbols && acc.riskProfile.allowedSymbols[0]) || "XAUUSD",
        side: b.side || "BUY",
        qty: Number(b.qty || 0.25),
        riskPct: Number(b.riskPct || (acc.riskProfile && acc.riskProfile.defaultRiskPctPerTrade) || 0.5),
        price: b.price != null && b.price !== "" ? Number(b.price) : 2652.4,
        sl: b.sl != null && b.sl !== "" ? Number(b.sl) : 2647.4,
        tp: b.tp != null && b.tp !== "" ? Number(b.tp) : 2667.4,
        strategyKey: b.strategyKey || "scalper_pro",
        idempotencyKey: `cp_test:${Date.now()}`,
        isManualCopilot: true,
      },
      { forceDryRun: false, sendCopilotAlert: true }
    );
    res.json(out);
  });

  app.post("/api/prop/copilot/tickets/:ticketId/mark-placed", requireAuth, requirePropPermission, (req, res) => {
    try {
      const ticket = copilotStore.markPlaced(req.user.id, req.params.ticketId, req.body || {}, { isAdmin: req.user.role === "admin" });
      // Track manually placed position inside openPositions so Gate 8 Anti-Hedging guards other accounts!
      const state = propStore.getState();
      const accSt = (state.accounts && state.accounts[ticket.propAccountId]) || {};
      const positions = Array.isArray(accSt.openPositions) ? [...accSt.openPositions] : [];
      if (!positions.some((p) => p.ticketId === ticket.ticketId)) {
        positions.push({ ticketId: ticket.ticketId, symbol: ticket.symbol, side: ticket.side, qty: ticket.suggestedQty, fillPrice: ticket.manualFillPrice, manual: true });
        propStore.updateAccountState(ticket.propAccountId, { openPositions: positions });
      }
      propStore.appendAudit({
        ownerUserId: ticket.ownerUserId, propAccountId: ticket.propAccountId, symbol: ticket.symbol, side: ticket.side,
        qty: ticket.suggestedQty, decision: "MANUAL_PLACED", code: "COPILOT_CONFIRMED",
        detail: `User marked Co-Pilot ticket ${ticket.ticketId} manually placed (tracked for G8 anti-hedge).`,
      });
      res.json({ ok: true, ticket });
    } catch (err) { res.status(400).json({ error: err.message }); }
  });

  app.post("/api/prop/copilot/tickets/:ticketId/mark-closed", requireAuth, requirePropPermission, (req, res) => {
    try {
      const ticket = copilotStore.markClosed(req.user.id, req.params.ticketId, req.body || {}, { isAdmin: req.user.role === "admin" });
      const state = propStore.getState();
      const accSt = (state.accounts && state.accounts[ticket.propAccountId]) || {};
      const nextPositions = (Array.isArray(accSt.openPositions) ? accSt.openPositions : []).filter((p) => p.ticketId !== ticket.ticketId);
      propStore.updateAccountState(ticket.propAccountId, { openPositions: nextPositions });
      propStore.appendAudit({
        ownerUserId: ticket.ownerUserId, propAccountId: ticket.propAccountId, symbol: ticket.symbol, side: ticket.side,
        decision: "MANUAL_CLOSED", code: "COPILOT_CLOSED",
        detail: `User closed manual Co-Pilot ticket ${ticket.ticketId}.`,
      });
      res.json({ ok: true, ticket });
    } catch (err) { res.status(400).json({ error: err.message }); }
  });

  app.post("/api/prop/copilot/tickets/:ticketId/skip", requireAuth, requirePropPermission, (req, res) => {
    try {
      const ticket = copilotStore.skipTicket(req.user.id, req.params.ticketId, req.body || {}, { isAdmin: req.user.role === "admin" });
      res.json({ ok: true, ticket });
    } catch (err) { res.status(400).json({ error: err.message }); }
  });

  // Routes, Simulator, News, Audit
  app.get("/api/prop/routes", requireAuth, requirePropPermission, (req, res) => res.json({ routes: propStore.listRoutes(req.user.id) }));
  app.post("/api/prop/routes", requireAuth, requirePropPermission, (req, res) => {
    try {
      const strategyKey = String((req.body && req.body.strategyKey) || "");
      const allowed = (req.user.permissions && req.user.permissions.allowedStrategies) || [];
      if (req.user.role !== "admin" && !allowed.includes(strategyKey)) return res.status(403).json({ error: "STRATEGY_NOT_PERMITTED" });
      res.status(201).json({ route: propStore.upsertRoute(req.user.id, req.body || {}) });
    } catch (err) { res.status(400).json({ error: err.message }); }
  });
  app.delete("/api/prop/routes/:routeId", requireAuth, requirePropPermission, (req, res) => {
    try { res.json(propStore.deleteRoute(req.user.id, req.params.routeId, { isAdmin: req.user.role === "admin" })); }
    catch (err) { res.status(400).json({ error: err.message }); }
  });
  app.post("/api/prop/simulate", requireAuth, requirePropPermission, async (req, res) => {
    const b = req.body || {};
    res.json(await router.executeOrder({
      ownerUserId: req.user.id, propAccountId: b.propAccountId, symbol: b.symbol || "XAUUSD", side: b.side || "BUY",
      qty: Number(b.qty || 0.1), orderType: b.orderType || "MARKET",
      price: b.price != null && b.price !== "" ? Number(b.price) : null,
      sl: b.sl != null && b.sl !== "" ? Number(b.sl) : null,
      tp: b.tp != null && b.tp !== "" ? Number(b.tp) : null,
      strategyKey: b.strategyKey || "scalper_pro", idempotencyKey: `sim:${Date.now()}`, dryRun: true,
    }, { forceDryRun: true, sendCopilotAlert: false }));
  });
  app.get("/api/prop/news-calendar", requireAuth, requirePropPermission, (_req, res) => {
    const events = propStore.getNewsCalendar();
    res.json({ events, activeBlackout: getActiveNewsBlackout(events, Date.now(), { newsBlackoutEnabled: true }) });
  });
  app.put("/api/prop/news-calendar", requireAuth, requirePropPermission, (req, res) => res.json({ ok: true, events: propStore.saveNewsCalendar((req.body && req.body.events) || []) }));
  app.get("/api/prop/risk/status", requireAuth, requirePropPermission, (req, res) => {
    const state = propStore.getState();
    const accounts = propStore.listAccounts(req.user.id);
    res.json({
      globalKillSwitch: Boolean(state.globalKillSwitch),
      userKillSwitch: Boolean(state.userKillSwitches && state.userKillSwitches[req.user.id]),
      newsBlackout: getActiveNewsBlackout(propStore.getNewsCalendar(), Date.now(), { newsBlackoutEnabled: true }),
      pendingCopilotCount: copilotStore.getPendingCount(req.user.id),
      accounts: accounts.map((a) => ({
        accountId: a.accountId, label: a.label, enabled: a.enabled, dryRun: a.dryRun, executionMode: a.executionMode,
        metrics: computeDrawdownMetrics(a, a.runtimeState || {}),
        lockedDaily: Boolean(a.runtimeState && a.runtimeState.lockedDaily),
        lockedHard: Boolean(a.runtimeState && a.runtimeState.lockedHard),
      })),
    });
  });
  app.get("/api/prop/audit", requireAuth, requirePropPermission, (req, res) => {
    res.json({ rows: propStore.readAudit({ ownerUserId: req.user.id, includeAll: req.user.role === "admin" && req.query.all === "true", accountId: req.query.accountId || null, decision: req.query.decision || null, limit: parseInt(req.query.limit, 10) || 100 }) });
  });

  // EA & Relay Downloads + Machine HMAC Endpoints
  app.post("/api/prop/ea/rotate-secret/:id", requireAuth, requirePropPermission, (req, res) => {
    try { res.json(propStore.rotateHmacSecret(req.user.id, req.params.id, { isAdmin: req.user.role === "admin" })); }
    catch (err) { res.status(400).json({ error: err.message }); }
  });
  app.get("/api/prop/ea/download/:id", requireAuth, requirePropPermission, (req, res) => {
    const full = propStore.getAccountWithCredentials(req.params.id);
    if (!full) return res.status(404).json({ error: "ACCOUNT_NOT_FOUND" });
    if (req.user.role !== "admin" && full.ownerUserId !== req.user.id) return res.status(403).json({ error: "FORBIDDEN_ACCOUNT" });
    let src = fs.readFileSync(path.join(appDir, "deploy", "FlowStateFx_MT5Bridge_v1.mq5"), "utf8");
    const proto = req.headers["x-forwarded-proto"] || req.protocol || "https";
    const host = req.headers.host || "flowstatefx.example.com";
    src = src.replace("__FSFX_BASE_URL__", `${proto}://${host}`).replace("__FSFX_ACCOUNT_ID__", full.accountId).replace("__FSFX_MAGIC_NUMBER__", String(full.credentials.magicNumber || 884500));
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="FlowStateFx_MT5Bridge_${full.accountId}.mq5"`);
    res.send(src);
  });
  app.get("/api/prop/relay/download/:id", requireAuth, requirePropPermission, (req, res) => {
    const full = propStore.getAccountWithCredentials(req.params.id);
    if (!full) return res.status(404).json({ error: "ACCOUNT_NOT_FOUND" });
    if (req.user.role !== "admin" && full.ownerUserId !== req.user.id) return res.status(403).json({ error: "FORBIDDEN_ACCOUNT" });
    res.setHeader("Content-Type", "application/javascript; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="flowstatefx_local_relay_${full.accountId}.js"`);
    res.sendFile(path.join(appDir, "deploy", "flowstatefx_local_relay.js"));
  });

  const handlePoll = (req, res) => res.json({ ok: true, serverTimeUtc: new Date().toISOString(), commands: eaQueue.pollCommands(req.propAccount.accountId, { maxItems: 5 }) });
  const handleAck = (req, res) => {
    const out = eaQueue.ackCommand(req.propAccount.accountId, req.body || {});
    if (!out.ok) return res.status(404).json(out);
    propStore.appendAudit({ ownerUserId: req.propAccount.ownerUserId, propAccountId: req.propAccount.accountId, decision: out.command.resultStatus === "REJECTED" ? "REJECTED" : "FILLED", code: "BRIDGE_ACK", detail: `Command ${out.command.commandId} ticket=${out.command.ticket || "n/a"} ${out.command.error || ""}`.trim() });
    res.json(out);
  };
  const handleHeartbeat = async (req, res) => res.json(await router.ingestEquityHeartbeat(req.propAccount.accountId, req.body || {}));

  app.post("/api/prop/ea/poll", verifyMachineHmac, handlePoll);
  app.post("/api/prop/ea/ack", verifyMachineHmac, handleAck);
  app.post("/api/prop/ea/heartbeat", verifyMachineHmac, handleHeartbeat);
  app.post("/api/prop/relay/poll", verifyMachineHmac, handlePoll);
  app.post("/api/prop/relay/ack", verifyMachineHmac, handleAck);
  app.post("/api/prop/relay/heartbeat", verifyMachineHmac, handleHeartbeat);

  app.post("/api/prop/internal/signal", async (req, res) => {
    const ip = normalizeClientIp(req);
    const expectedSecret = (process.env.FSFX_INTERNAL_SECRET || "").trim();
    if (!["127.0.0.1", "::1"].includes(ip) || !expectedSecret || req.headers["x-fsfx-secret"] !== expectedSecret) return res.status(403).json({ error: "LOOPBACK_SECRET_REQUIRED" });
    res.json({ ok: true, results: await router.dispatchStrategySignal(req.body || {}) });
  });

  // Admin
  app.get("/api/admin/users", requireAdmin, (_req, res) => res.json({ users: authStore.listUsers(), allStrategies: ALL_STRATEGIES }));
  app.post("/api/admin/users", requireAdmin, (req, res) => { try { res.status(201).json(authStore.createUser(req.body || {})); } catch (err) { res.status(400).json({ error: err.message }); } });
  app.put("/api/admin/permissions/:userId", requireAdmin, (req, res) => res.json({ ok: true, permissions: authStore.setPermissions(req.params.userId, req.body || {}) }));
  app.get("/api/admin/system-monitor", requireAdmin, (_req, res) => res.json({ telemetry: telemetry.getSnapshot(), alertConfig: watchdog.getConfig(), alertHistory: watchdog.getHistory(30) }));
  app.put("/api/admin/alerts/config", requireAdmin, (req, res) => res.json({ ok: true, alertConfig: watchdog.updateConfig(req.body || {}) }));
  app.post("/api/admin/alerts/test", requireAdmin, async (_req, res) => res.json({ ok: true, ...(await watchdog.enqueueAlert("TEST", "FlowStateFx v1.0.1 Admin Watchdog test alert — all systems nominal.")) }));

  return { app, authStore, propStore, copilotStore, eaQueue, router, telemetry, watchdog };
}

if (require.main === module) {
  const port = Number(process.env.PORT || 4500);
  const { app } = createApp();
  app.listen(port, "127.0.0.1", () => console.log(`[FlowStateFx] v1.0.1 listening on http://127.0.0.1:${port}`));
}

module.exports = { createApp };
