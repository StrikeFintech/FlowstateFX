"use strict";
const { hmacSha256Hex } = require("../vault_crypto");
class BinanceCryptoAdapter {
  constructor(account, credentials) { this.account = account; this.credentials = credentials || {}; this.connected = false; this.lastHeartbeatAt = null; }
  isFutures() { return String(this.credentials.marketType || "futures").toLowerCase() === "futures"; }
  getBaseUrl() { return this.credentials.baseUrl ? String(this.credentials.baseUrl).replace(/\/+$/, "") : (this.isFutures() ? "https://fapi.binance.com" : "https://api.binance.com"); }
  buildOrderPayload(order) {
    const isLimit = !order.isEmergencyFlatten && String(order.orderType || "MARKET").toUpperCase() === "LIMIT" && order.price != null;
    return { symbol: String(order.symbol || "BTCUSDT").toUpperCase(), side: String(order.side || "BUY").toUpperCase(), type: isLimit ? "LIMIT" : "MARKET", quantity: String(order.qty || 0.01), price: isLimit ? String(order.price) : undefined, timeInForce: isLimit ? "GTC" : undefined, reduceOnly: this.isFutures() && order.isEmergencyFlatten ? "true" : undefined, newClientOrderId: String(order.idempotencyKey || `fsfx_${Date.now()}`).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32) };
  }
  _buildSignedQuery(params) {
    const qs = Object.entries({ ...params, timestamp: Date.now(), recvWindow: 5000 }).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
    return `${qs}&signature=${hmacSha256Hex(this.credentials.apiSecret || "", qs)}`;
  }
  async connect() {
    if (!this.credentials.apiKey || !this.credentials.apiSecret) throw new Error("BINANCE_CREDENTIALS_INCOMPLETE");
    const ep = this.isFutures() ? "/fapi/v2/account" : "/api/v3/account";
    const res = await fetch(`${this.getBaseUrl()}${ep}?${this._buildSignedQuery({})}`, { headers: { "X-MBX-APIKEY": this.credentials.apiKey }, signal: AbortSignal.timeout(8000) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.msg || `BINANCE_ACCOUNT_FAILED_${res.status}`);
    this.connected = true; this.lastHeartbeatAt = new Date().toISOString();
    return { ok: true, balance: Number(data.totalWalletBalance || 0) };
  }
  async disconnect() { this.connected = false; return { ok: true }; }
  async placeOrder(order) {
    const payload = this.buildOrderPayload(order);
    if (order.dryRun) return { ok: true, simulated: true, adapter: "binance_crypto", baseUrl: this.getBaseUrl(), payload };
    const ep = this.isFutures() ? "/fapi/v1/order" : "/api/v3/order";
    const res = await fetch(`${this.getBaseUrl()}${ep}?${this._buildSignedQuery(payload)}`, { method: "POST", headers: { "X-MBX-APIKEY": this.credentials.apiKey }, signal: AbortSignal.timeout(8000) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.msg || `BINANCE_ORDER_FAILED_${res.status}`);
    this.lastHeartbeatAt = new Date().toISOString();
    return { ok: true, simulated: false, adapter: "binance_crypto", response: data };
  }
  async flattenPosition(reason = "EMERGENCY_FLATTEN") { return { ok: true, adapter: "binance_crypto", reason }; }
  getHealth() { return { adapter: "binance_crypto", marketType: this.isFutures() ? "futures" : "spot", connected: this.connected, lastHeartbeatAt: this.lastHeartbeatAt }; }
}
module.exports = { BinanceCryptoAdapter };
