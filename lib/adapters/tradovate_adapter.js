"use strict";
const TRADOVATE_HOSTS = { demo: "https://demo.tradovateapi.com/v1", live: "https://live.tradovateapi.com/v1" };
class TradovateAdapter {
  constructor(account, credentials) { this.account = account; this.credentials = credentials || {}; this.accessToken = this.credentials.accessToken || ""; this.tokenExpiresAt = Number(this.credentials.tokenExpiresAt || 0); this.connected = false; this.lastHeartbeatAt = null; }
  getBaseUrl() { return String(this.credentials.env || "demo").toLowerCase() === "live" ? TRADOVATE_HOSTS.live : TRADOVATE_HOSTS.demo; }
  buildOrderPayload(order) {
    const action = String(order.side || "BUY").toUpperCase() === "SELL" ? "Sell" : "Buy";
    const orderType = String(order.orderType || "MARKET").toUpperCase() === "LIMIT" ? "Limit" : "Market";
    const base = { accountSpec: this.credentials.accountSpec || "", accountId: Number(this.credentials.tradovateAccountId || 0), action, symbol: String(order.symbol || "MGCZ6").toUpperCase(), orderQty: Math.max(1, Math.round(Number(order.qty || 1))), orderType, price: orderType === "Limit" && order.price != null ? Number(order.price) : undefined, isAutomated: true, customTag50: "FlowStateFx" };
    if (order.sl != null || order.tp != null) {
      return { endpoint: "/order/placeOSO", body: { ...base, bracket1: order.tp != null ? { action: action === "Buy" ? "Sell" : "Buy", orderType: "Limit", price: Number(order.tp) } : undefined, bracket2: order.sl != null ? { action: action === "Buy" ? "Sell" : "Buy", orderType: "Stop", stopPrice: Number(order.sl) } : undefined } };
    }
    return { endpoint: "/order/placeorder", body: base };
  }
  async connect() {
    const now = Date.now();
    if (this.accessToken && this.tokenExpiresAt > now + 60000) { this.connected = true; this.lastHeartbeatAt = new Date().toISOString(); return { ok: true, env: this.credentials.env || "demo", ordersOnlyMode: true }; }
    const { username, password, appId, appVersion, cid, sec, deviceId } = this.credentials;
    if (!username || !password) throw new Error("TRADOVATE_CREDENTIALS_INCOMPLETE");
    const res = await fetch(`${this.getBaseUrl()}/auth/accesstokenrequest`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify({ name: username, password, appId: appId || "FlowStateFx", appVersion: appVersion || "1.0.1", cid: Number(cid || 0), sec: sec || "", deviceId: deviceId || `fsfx-${this.account.accountId}` }), signal: AbortSignal.timeout(8000) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.accessToken) throw new Error(data.errorText || `TRADOVATE_AUTH_FAILED_${res.status}`);
    this.accessToken = data.accessToken; this.tokenExpiresAt = data.expirationTime ? Date.parse(data.expirationTime) : now + 45 * 60000; this.connected = true; this.lastHeartbeatAt = new Date().toISOString();
    return { ok: true, env: this.credentials.env || "demo", ordersOnlyMode: true };
  }
  async disconnect() { this.connected = false; return { ok: true }; }
  async placeOrder(order) {
    const built = this.buildOrderPayload(order);
    if (order.dryRun) return { ok: true, simulated: true, adapter: "tradovate", baseUrl: this.getBaseUrl(), ...built };
    await this.connect();
    const res = await fetch(`${this.getBaseUrl()}${built.endpoint}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.accessToken}` }, body: JSON.stringify(built.body), signal: AbortSignal.timeout(8000) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.errorText || `TRADOVATE_ORDER_FAILED_${res.status}`);
    this.lastHeartbeatAt = new Date().toISOString();
    return { ok: true, simulated: false, adapter: "tradovate", response: data };
  }
  async flattenPosition(reason = "EMERGENCY_FLATTEN") {
    await this.connect();
    const res = await fetch(`${this.getBaseUrl()}/order/liquidateposition`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.accessToken}` }, body: JSON.stringify({ accountId: Number(this.credentials.tradovateAccountId || 0), admin: false, customTag50: `FSFX:${reason}` }), signal: AbortSignal.timeout(8000) });
    return { ok: res.ok, adapter: "tradovate", reason, response: await res.json().catch(() => ({})) };
  }
  getHealth() { return { adapter: "tradovate", baseUrl: this.getBaseUrl(), connected: this.connected, ordersOnlyMode: true, lastHeartbeatAt: this.lastHeartbeatAt }; }
}
module.exports = { TradovateAdapter, TRADOVATE_HOSTS };
