"use strict";
const { URL } = require("url");
const { hmacSha256Hex } = require("../vault_crypto");
const WEBHOOK_PRESETS = {
  tradelocker: '{"secret":"{{secret}}","ticker":"{{symbol}}","action":"{{action}}","qty":{{qty}},"sl":{{sl}},"tp":{{tp}}}',
  pickmytrade: '{"symbol":"{{symbol}}","data":"{{action}}","quantity":{{qty}},"price":{{price}},"sl":{{sl}},"tp":{{tp}},"token":"{{secret}}"}',
  traderspost: '{"ticker":"{{symbol}}","action":"{{action}}","quantity":{{qty}},"stopLoss":{"stopPrice":{{sl}}},"takeProfit":{"limitPrice":{{tp}}}}',
  pineconnector: '{"licenseId":"{{secret}}","command":"{{action}}","symbol":"{{symbol}}","risk":{{qty}},"sl":{{sl}},"tp":{{tp}}}',
  generic: '{"app":"FlowStateFx","secret":"{{secret}}","symbol":"{{symbol}}","action":"{{action}}","qty":{{qty}},"price":{{price}},"sl":{{sl}},"tp":{{tp}}}',
};
function isBlockedSsrfHost(hostname) {
  const h = String(hostname || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!h || ["localhost", "127.0.0.1", "::1", "0.0.0.0"].includes(h) || h.endsWith(".local") || h.endsWith(".internal")) return true;
  if (/^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h) || /^fc|^fd|^fe80:/i.test(h)) return true;
  const m172 = h.match(/^172\.(\d+)\./);
  return Boolean(m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31);
}
function validateWebhookUrl(rawUrl) {
  let parsed; try { parsed = new URL(String(rawUrl || "").trim()); } catch (_) { throw new Error("WEBHOOK_URL_INVALID"); }
  if (parsed.protocol !== "https:") throw new Error("WEBHOOK_HTTPS_REQUIRED");
  if (isBlockedSsrfHost(parsed.hostname)) throw new Error("WEBHOOK_SSRF_HOST_BLOCKED");
  return parsed.toString();
}
function renderWebhookTemplate(templateStr, vars) {
  let rendered = String(templateStr || WEBHOOK_PRESETS.generic);
  const map = { "{{symbol}}": String(vars.symbol || ""), "{{action}}": String(vars.action || "").toLowerCase(), "{{ACTION}}": String(vars.action || "").toUpperCase(), "{{qty}}": String(vars.qty ?? 0), "{{price}}": vars.price != null ? String(vars.price) : "null", "{{sl}}": vars.sl != null ? String(vars.sl) : "null", "{{tp}}": vars.tp != null ? String(vars.tp) : "null", "{{secret}}": String(vars.secret || ""), "{{idempotencyKey}}": String(vars.idempotencyKey || "") };
  for (const [k, v] of Object.entries(map)) rendered = rendered.split(k).join(v);
  return rendered;
}
class WebhookAdapter {
  constructor(account, credentials) { this.account = account; this.credentials = credentials || {}; this.lastDispatchAt = null; }
  buildPayload(order) {
    const targetUrl = validateWebhookUrl(this.credentials.targetUrl);
    const bodyStr = renderWebhookTemplate(this.credentials.payloadTemplate || WEBHOOK_PRESETS.generic, { symbol: order.symbol, action: order.isEmergencyFlatten ? "close" : order.side, qty: order.qty, price: order.price, sl: order.sl, tp: order.tp, secret: this.credentials.webhookSecret || "", idempotencyKey: order.idempotencyKey || "" });
    const ts = Math.floor(Date.now() / 1000);
    return { targetUrl, bodyStr, ts, signature: this.credentials.webhookSecret ? hmacSha256Hex(this.credentials.webhookSecret, `${ts}.${bodyStr}`) : "" };
  }
  async connect() { return { ok: true, targetUrl: validateWebhookUrl(this.credentials.targetUrl), stateless: true }; }
  async disconnect() { return { ok: true }; }
  async placeOrder(order) {
    const built = this.buildPayload(order);
    if (order.dryRun) { let p = built.bodyStr; try { p = JSON.parse(built.bodyStr); } catch (_) {} return { ok: true, simulated: true, adapter: "webhook", targetUrl: built.targetUrl, payload: p }; }
    const headers = { "Content-Type": "application/json", "X-FlowStateFx-Timestamp": String(built.ts), "X-FlowStateFx-Idempotency-Key": String(order.idempotencyKey || ""), ...(built.signature ? { "X-FlowStateFx-Signature": built.signature } : {}), ...(this.credentials.customHeaders || {}) };
    let lastStatus = 0, lastText = "";
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const res = await fetch(built.targetUrl, { method: "POST", headers, body: built.bodyStr, signal: AbortSignal.timeout(6000) });
        lastStatus = res.status; lastText = (await res.text().catch(() => "")).slice(0, 300); this.lastDispatchAt = new Date().toISOString();
        if (res.ok) return { ok: true, simulated: false, adapter: "webhook", status: res.status, responseText: lastText };
        if (res.status < 500) throw new Error(`WEBHOOK_HTTP_${res.status}: ${lastText}`);
      } catch (err) { if (attempt === 2 || String(err.message || "").startsWith("WEBHOOK_HTTP_4")) throw err; }
      await new Promise((r) => setTimeout(r, 400));
    }
    throw new Error(`WEBHOOK_HTTP_${lastStatus}: ${lastText}`);
  }
  async flattenPosition(reason = "EMERGENCY_FLATTEN") { return this.placeOrder({ symbol: (this.account.riskProfile && this.account.riskProfile.allowedSymbols && this.account.riskProfile.allowedSymbols[0]) || "ALL", side: "CLOSE", qty: 0, isEmergencyFlatten: true, idempotencyKey: `flatten:${this.account.accountId}:${Date.now()}`, dryRun: Boolean(this.account.dryRun), reason }); }
  getHealth() { return { adapter: "webhook", connected: true, stateless: true, lastHeartbeatAt: this.lastDispatchAt }; }
}
module.exports = { WebhookAdapter, WEBHOOK_PRESETS, validateWebhookUrl, isBlockedSsrfHost, renderWebhookTemplate };
