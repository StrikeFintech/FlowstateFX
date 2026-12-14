"use strict";
const crypto = require("crypto");
const path = require("path");
const { atomicWriteJson, readJsonSafe, sha256Hex, hmacSha256Hex, timingSafeEqualHex } = require("../vault_crypto");
const LEASE_TIMEOUT_MS = 15000, TIMESTAMP_WINDOW_SEC = 30, NONCE_TTL_MS = 90000;

class Mt5EaQueue {
  constructor(dataDir) {
    this.queueFile = path.join(dataDir, "fsfx_ea_queue.json");
    this.nonceCache = new Map();
    const loaded = readJsonSafe(this.queueFile, { schemaVersion: 1, commands: [], ackedIds: [] });
    this.commands = Array.isArray(loaded.commands) ? loaded.commands : [];
    this.ackedIds = new Set(Array.isArray(loaded.ackedIds) ? loaded.ackedIds : []);
  }
  _persist() { atomicWriteJson(this.queueFile, { schemaVersion: 1, updatedAt: new Date().toISOString(), commands: this.commands.slice(-250), ackedIds: Array.from(this.ackedIds).slice(-500) }); }
  _pruneNonces(nowMs = Date.now()) { for (const [k, exp] of this.nonceCache.entries()) if (nowMs > exp) this.nonceCache.delete(k); }
  verifySignedRequest({ secret, accountId, timestampSec, nonce, method, reqPath, rawBody, signature, nowMs = Date.now() }) {
    if (!secret) return { ok: false, error: "HMAC_SECRET_MISSING" };
    const ts = Number(timestampSec);
    if (!Number.isFinite(ts) || Math.abs(Math.floor(nowMs / 1000) - ts) > TIMESTAMP_WINDOW_SEC) return { ok: false, error: "TIMESTAMP_OUT_OF_WINDOW" };
    const cleanNonce = String(nonce || "").trim();
    if (cleanNonce.length < 8 || cleanNonce.length > 128) return { ok: false, error: "INVALID_NONCE" };
    this._pruneNonces(nowMs);
    const nonceKey = `${accountId}:${cleanNonce}`;
    if (this.nonceCache.has(nonceKey)) return { ok: false, error: "NONCE_REPLAY_DETECTED" };
    const expected = hmacSha256Hex(secret, `${ts}.${cleanNonce}.${String(method || "POST").toUpperCase()}.${reqPath}.${sha256Hex(rawBody || "")}`);
    if (!timingSafeEqualHex(signature, expected)) return { ok: false, error: "INVALID_HMAC_SIGNATURE" };
    this.nonceCache.set(nonceKey, nowMs + NONCE_TTL_MS);
    return { ok: true };
  }
  enqueueCommand(accountId, payload) {
    const idempotencyKey = payload.idempotencyKey || `cmd_${crypto.randomBytes(6).toString("hex")}`;
    const dup = this.commands.find((c) => c.accountId === accountId && c.idempotencyKey === idempotencyKey && c.status !== "EXPIRED");
    if (dup) return dup;
    if (this.ackedIds.has(idempotencyKey)) return { duplicate: true, idempotencyKey };
    const cmd = { commandId: `fsfx_cmd_${crypto.randomBytes(6).toString("hex")}`, accountId, idempotencyKey, kind: payload.kind || "ORDER", symbol: payload.symbol || "", side: payload.side || "", qty: Number(payload.qty || 0), orderType: payload.orderType || "MARKET", price: payload.price ?? null, sl: payload.sl ?? null, tp: payload.tp ?? null, magicNumber: Number(payload.magicNumber || 884500), maxSlippagePoints: Number(payload.maxSlippagePoints || 20), reason: payload.reason || "", brokerPayload: payload.brokerPayload || null, status: "PENDING", createdAt: new Date().toISOString(), leasedUntilMs: 0, attempts: 0 };
    this.commands.push(cmd); this._persist(); return cmd;
  }
  pollCommands(accountId, { maxItems = 5, nowMs = Date.now() } = {}) {
    const leased = []; let dirty = false;
    for (const cmd of this.commands) {
      if (cmd.accountId !== accountId || ["ACKED", "REJECTED", "EXPIRED"].includes(cmd.status)) continue;
      if (cmd.status === "LEASED" && nowMs < cmd.leasedUntilMs) continue;
      if (leased.length >= maxItems) break;
      cmd.status = "LEASED"; cmd.leasedUntilMs = nowMs + LEASE_TIMEOUT_MS; cmd.attempts = (cmd.attempts || 0) + 1;
      leased.push(cmd); dirty = true;
    }
    if (dirty) this._persist();
    return leased;
  }
  ackCommand(accountId, { commandId, status = "FILLED", ticket = "", fillPrice = null, error = "" }) {
    const cmd = this.commands.find((c) => c.accountId === accountId && c.commandId === commandId);
    if (!cmd) return { ok: false, error: "COMMAND_NOT_FOUND" };
    cmd.status = status === "REJECTED" ? "REJECTED" : "ACKED"; cmd.resultStatus = status; cmd.ticket = String(ticket || ""); cmd.fillPrice = fillPrice != null ? Number(fillPrice) : null; cmd.error = String(error || ""); cmd.ackedAt = new Date().toISOString();
    if (cmd.idempotencyKey) this.ackedIds.add(cmd.idempotencyKey);
    this._persist(); return { ok: true, command: cmd };
  }
  purgeAccount(accountId) { this.commands = this.commands.filter((c) => c.accountId !== accountId); this._persist(); }
  getQueueStats() {
    let pending = 0, leased = 0, acked = 0;
    for (const c of this.commands) { if (c.status === "PENDING") pending++; else if (c.status === "LEASED") leased++; else if (c.status === "ACKED") acked++; }
    return { pending, leased, acked };
  }
}
module.exports = { Mt5EaQueue, LEASE_TIMEOUT_MS, TIMESTAMP_WINDOW_SEC };
