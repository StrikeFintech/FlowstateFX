#!/usr/bin/env node
"use strict";
const crypto = require("crypto");
const FSFX_BASE_URL = (process.env.FSFX_BASE_URL || "").replace(/\/+$/, "");
const FSFX_ACCOUNT_ID = (process.env.FSFX_ACCOUNT_ID || "").trim();
const FSFX_HMAC_SECRET = (process.env.FSFX_HMAC_SECRET || "").trim();
const PROJECTX_BASE_URL = (process.env.PROJECTX_BASE_URL || "https://api.topstepx.com").replace(/\/+$/, "");
const PROJECTX_USERNAME = (process.env.PROJECTX_USERNAME || "").trim();
const PROJECTX_API_KEY = (process.env.PROJECTX_API_KEY || "").trim();
const POLL_MS = Math.max(300, Number(process.env.POLL_MS || 500));

if (!FSFX_BASE_URL || !FSFX_ACCOUNT_ID || !FSFX_HMAC_SECRET) { console.error("[FlowStateFx Local Relay] Missing required env vars."); process.exit(1); }
let pxJwt = "", pxJwtExp = 0;
function sha256Hex(s) { return crypto.createHash("sha256").update(s || "", "utf8").digest("hex"); }
function hmacSha256Hex(secret, msg) { return crypto.createHmac("sha256", secret).update(msg, "utf8").digest("hex"); }

async function signedPost(apiPath, bodyObj) {
  const rawBody = JSON.stringify(bodyObj || {});
  const ts = Math.floor(Date.now() / 1000), nonce = crypto.randomBytes(12).toString("hex");
  const sig = hmacSha256Hex(FSFX_HMAC_SECRET, `${ts}.${nonce}.POST.${apiPath}.${sha256Hex(rawBody)}`);
  const res = await fetch(`${FSFX_BASE_URL}${apiPath}`, { method: "POST", headers: { "Content-Type": "application/json", "X-Prop-Account-Id": FSFX_ACCOUNT_ID, "X-Prop-Timestamp": String(ts), "X-Prop-Nonce": nonce, "X-Prop-Signature": sig }, body: rawBody, signal: AbortSignal.timeout(6000) });
  return res.json();
}
async function ensureProjectXJwt() {
  if (pxJwt && Date.now() < pxJwtExp - 120000) return pxJwt;
  const res = await fetch(`${PROJECTX_BASE_URL}/api/Auth/loginKey`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ userName: PROJECTX_USERNAME, apiKey: PROJECTX_API_KEY }), signal: AbortSignal.timeout(8000) });
  const data = await res.json();
  if (!res.ok || !data.token) throw new Error(data.errorMessage || "PROJECTX_LOCAL_AUTH_FAILED");
  pxJwt = data.token; pxJwtExp = Date.now() + 23 * 3600 * 1000; return pxJwt;
}
async function handleCommand(cmd) {
  try {
    const token = await ensureProjectXJwt();
    const ep = cmd.kind === "FLATTEN_ALL" ? "/api/Position/closeContract" : "/api/Order/place";
    const res = await fetch(`${PROJECTX_BASE_URL}${ep}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(cmd.brokerPayload || {}), signal: AbortSignal.timeout(8000) });
    const data = await res.json().catch(() => ({}));
    await signedPost("/api/prop/relay/ack", { commandId: cmd.commandId, status: res.ok && data.success !== false ? "FILLED" : "REJECTED", ticket: String(data.orderId || ""), error: data.errorMessage || "" });
  } catch (err) {
    await signedPost("/api/prop/relay/ack", { commandId: cmd.commandId, status: "REJECTED", error: err.message });
  }
}
async function loop() {
  try { const poll = await signedPost("/api/prop/relay/poll", {}); for (const cmd of poll.commands || []) await handleCommand(cmd); }
  catch (err) { console.error("[FlowStateFx Local Relay] Poll error:", err.message); }
  setTimeout(loop, POLL_MS);
}
console.log(`[FlowStateFx Local Relay] Active for ${FSFX_ACCOUNT_ID}`);
loop();
