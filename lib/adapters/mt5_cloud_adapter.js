"use strict";
class Mt5CloudAdapter {
  constructor(account, credentials) { this.account = account; this.credentials = credentials || {}; this.connected = false; this.lastHeartbeatAt = null; }
  getBaseUrl() {
    if (this.credentials.baseUrl) return String(this.credentials.baseUrl).replace(/\/+$/, "");
    return `https://mt-client-api-v1.${this.credentials.region || "london"}.agiliumtrade.ai`;
  }
  buildOrderPayload(order) {
    const side = String(order.side || "BUY").toUpperCase();
    const isLimit = String(order.orderType || "MARKET").toUpperCase() === "LIMIT";
    const actionType = side === "SELL" ? (isLimit ? "ORDER_TYPE_SELL_LIMIT" : "ORDER_TYPE_SELL") : (isLimit ? "ORDER_TYPE_BUY_LIMIT" : "ORDER_TYPE_BUY");
    return { actionType, symbol: String(order.symbol || "XAUUSD").toUpperCase(), volume: Number(order.qty || 0.01), openPrice: isLimit && order.price != null ? Number(order.price) : undefined, stopLoss: order.sl != null ? Number(order.sl) : undefined, takeProfit: order.tp != null ? Number(order.tp) : undefined, comment: `FSFX:${order.strategyKey || "desk"}`.slice(0, 31), clientId: String(order.idempotencyKey || "").slice(0, 32), magic: Number(this.credentials.magicNumber || 884500) };
  }
  async connect() {
    if (!this.credentials.apiToken || !this.credentials.mt5AccountId) throw new Error("MT5_CLOUD_CREDENTIALS_INCOMPLETE");
    const infoRes = await fetch(`${this.getBaseUrl()}/users/current/accounts/${encodeURIComponent(this.credentials.mt5AccountId)}/account-information`, { headers: { "auth-token": this.credentials.apiToken }, signal: AbortSignal.timeout(8000) });
    const info = await infoRes.json().catch(() => ({}));
    if (!infoRes.ok) throw new Error(info.message || `MT5_CLOUD_INFO_FAILED_${infoRes.status}`);
    this.connected = true; this.lastHeartbeatAt = new Date().toISOString();
    return { ok: true, balance: Number(info.balance || 0), equity: Number(info.equity ?? info.balance ?? 0) };
  }
  async disconnect() { this.connected = false; return { ok: true }; }
  async placeOrder(order) {
    const payload = this.buildOrderPayload(order);
    if (order.dryRun) return { ok: true, simulated: true, adapter: "mt5_cloud", baseUrl: this.getBaseUrl(), payload };
    const res = await fetch(`${this.getBaseUrl()}/users/current/accounts/${encodeURIComponent(this.credentials.mt5AccountId)}/trade`, { method: "POST", headers: { "Content-Type": "application/json", "auth-token": this.credentials.apiToken }, body: JSON.stringify(payload), signal: AbortSignal.timeout(8000) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || `MT5_CLOUD_ORDER_FAILED_${res.status}`);
    this.lastHeartbeatAt = new Date().toISOString();
    return { ok: true, simulated: false, adapter: "mt5_cloud", response: data };
  }
  async flattenPosition(reason = "EMERGENCY_FLATTEN") {
    const base = `${this.getBaseUrl()}/users/current/accounts/${encodeURIComponent(this.credentials.mt5AccountId)}`;
    const positions = (await (await fetch(`${base}/positions`, { headers: { "auth-token": this.credentials.apiToken }, signal: AbortSignal.timeout(8000) })).json().catch(() => [])) || [];
    let closedCount = 0;
    for (const pos of Array.isArray(positions) ? positions : []) {
      const r = await fetch(`${base}/trade`, { method: "POST", headers: { "Content-Type": "application/json", "auth-token": this.credentials.apiToken }, body: JSON.stringify({ actionType: "POSITION_CLOSE_ID", positionId: pos.id }), signal: AbortSignal.timeout(8000) });
      if (r.ok) closedCount++;
    }
    return { ok: true, adapter: "mt5_cloud", reason, closedCount };
  }
  getHealth() { return { adapter: "mt5_cloud", provider: this.credentials.provider || "metaapi", connected: this.connected, lastHeartbeatAt: this.lastHeartbeatAt }; }
}
module.exports = { Mt5CloudAdapter };
