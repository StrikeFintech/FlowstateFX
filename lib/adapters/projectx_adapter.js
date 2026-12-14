"use strict";
class ProjectXAdapter {
  constructor(account, credentials, { eaQueue } = {}) { this.account = account; this.credentials = credentials || {}; this.eaQueue = eaQueue; this.jwtToken = this.credentials.jwtToken || ""; this.jwtExpiresAt = Number(this.credentials.jwtExpiresAt || 0); this.connected = false; this.lastHeartbeatAt = null; }
  getApiBaseUrl() { return (this.credentials.apiBaseUrl || "https://api.topstepx.com").replace(/\/+$/, ""); }
  isLocalRelayMode() { return this.account.executionOriginMode === "local_device_relay"; }
  buildOrderPayload(order) {
    return { accountId: Number(this.credentials.projectxAccountId || 0), contractId: String(order.symbol || "CON.F.US.MGC.Z26"), type: String(order.orderType || "MARKET").toUpperCase() === "LIMIT" ? 1 : 2, side: String(order.side || "BUY").toUpperCase() === "SELL" ? 1 : 0, size: Math.max(1, Math.round(Number(order.qty || 1))), limitPrice: order.price != null ? Number(order.price) : null, stopLossPrice: order.sl != null ? Number(order.sl) : null, takeProfitPrice: order.tp != null ? Number(order.tp) : null, customTag: order.idempotencyKey || `fsfx_${Date.now()}` };
  }
  async connect() {
    if (this.isLocalRelayMode() || this.account.executionOriginMode === "read_only_analytics") { this.connected = true; return { ok: true, mode: this.account.executionOriginMode }; }
    const { userName, apiKey } = this.credentials;
    if (!userName || !apiKey) throw new Error("PROJECTX_CREDENTIALS_INCOMPLETE");
    const res = await fetch(`${this.getApiBaseUrl()}/api/Auth/loginKey`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify({ userName, apiKey }), signal: AbortSignal.timeout(8000) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.token) throw new Error(data.errorMessage || `PROJECTX_AUTH_FAILED_${res.status}`);
    this.jwtToken = data.token; this.jwtExpiresAt = Date.now() + 23 * 3600 * 1000; this.connected = true; this.lastHeartbeatAt = new Date().toISOString();
    return { ok: true, mode: this.account.executionOriginMode };
  }
  async disconnect() { this.connected = false; return { ok: true }; }
  async placeOrder(order) {
    const payload = this.buildOrderPayload(order);
    if (order.dryRun) return { ok: true, simulated: true, adapter: "projectx", executionOriginMode: this.account.executionOriginMode, payload };
    if (this.isLocalRelayMode()) {
      const cmd = this.eaQueue.enqueueCommand(this.account.accountId, { kind: "PROJECTX_ORDER", symbol: order.symbol, side: order.side, qty: order.qty, orderType: order.orderType, price: order.price, sl: order.sl, tp: order.tp, idempotencyKey: order.idempotencyKey, brokerPayload: payload });
      return { ok: true, simulated: false, adapter: "projectx", queuedForLocalRelay: true, commandId: cmd.commandId };
    }
    await this.connect();
    const res = await fetch(`${this.getApiBaseUrl()}/api/Order/place`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.jwtToken}` }, body: JSON.stringify(payload), signal: AbortSignal.timeout(8000) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.success === false) throw new Error(data.errorMessage || `PROJECTX_ORDER_FAILED_${res.status}`);
    return { ok: true, simulated: false, adapter: "projectx", response: data };
  }
  async flattenPosition(reason = "EMERGENCY_FLATTEN") {
    if (this.isLocalRelayMode() && this.eaQueue) {
      const cmd = this.eaQueue.enqueueCommand(this.account.accountId, { kind: "FLATTEN_ALL", reason, idempotencyKey: `flatten:${this.account.accountId}:${Date.now()}` });
      return { ok: true, adapter: "projectx", queuedForLocalRelay: true, commandId: cmd.commandId };
    }
    await this.connect();
    const res = await fetch(`${this.getApiBaseUrl()}/api/Position/closeContract`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.jwtToken}` }, body: JSON.stringify({ accountId: Number(this.credentials.projectxAccountId || 0) }), signal: AbortSignal.timeout(8000) });
    return { ok: res.ok, adapter: "projectx", reason, response: await res.json().catch(() => ({})) };
  }
  getHealth() { return { adapter: "projectx", executionOriginMode: this.account.executionOriginMode, connected: this.connected, lastHeartbeatAt: this.lastHeartbeatAt }; }
}
module.exports = { ProjectXAdapter };
