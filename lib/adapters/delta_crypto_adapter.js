"use strict";
const { hmacSha256Hex } = require("../vault_crypto");
class DeltaCryptoAdapter {
  constructor(account, credentials) { this.account = account; this.credentials = credentials || {}; this.connected = false; this.lastHeartbeatAt = null; }
  getBaseUrl() { return (this.credentials.baseUrl || "https://api.india.delta.exchange").replace(/\/+$/, ""); }
  _signHeaders(method, reqPath, bodyStr = "") {
    const ts = String(Math.floor(Date.now() / 1000));
    return { "Content-Type": "application/json", "api-key": this.credentials.apiKey || "", timestamp: ts, signature: hmacSha256Hex(this.credentials.apiSecret || "", `${method.toUpperCase()}${ts}${reqPath}${bodyStr}`) };
  }
  buildOrderPayload(order) {
    const isEmergency = Boolean(order.isEmergencyFlatten);
    const useMaker = !isEmergency && Boolean(this.credentials.postOnlyMaker) && order.price != null;
    return { product_symbol: String(order.symbol || "BTCUSD").toUpperCase(), size: Math.max(1, Math.round(Number(order.qty || 1))), side: String(order.side || "BUY").toUpperCase() === "SELL" ? "sell" : "buy", order_type: useMaker ? "limit_order" : "market_order", limit_price: useMaker ? String(order.price) : undefined, post_only: useMaker ? true : undefined, reduce_only: isEmergency ? true : undefined, client_order_id: String(order.idempotencyKey || `fsfx_${Date.now()}`).slice(0, 32) };
  }
  async connect() {
    if (!this.credentials.apiKey || !this.credentials.apiSecret) throw new Error("DELTA_CREDENTIALS_INCOMPLETE");
    const res = await fetch(`${this.getBaseUrl()}/v2/wallet/balances`, { headers: this._signHeaders("GET", "/v2/wallet/balances", ""), signal: AbortSignal.timeout(8000) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`DELTA_BALANCE_FAILED_${res.status}`);
    this.connected = true; this.lastHeartbeatAt = new Date().toISOString();
    const list = Array.isArray(data.result) ? data.result : [];
    const usd = list.find((b) => b.asset_symbol === "USD" || b.asset_symbol === "USDT") || list[0] || {};
    return { ok: true, balance: Number(usd.balance || 0) };
  }
  async disconnect() { this.connected = false; return { ok: true }; }
  async placeOrder(order) {
    const payload = this.buildOrderPayload(order);
    if (order.dryRun) return { ok: true, simulated: true, adapter: "delta_crypto", baseUrl: this.getBaseUrl(), payload };
    const bodyStr = JSON.stringify(payload);
    const res = await fetch(`${this.getBaseUrl()}/v2/orders`, { method: "POST", headers: this._signHeaders("POST", "/v2/orders", bodyStr), body: bodyStr, signal: AbortSignal.timeout(8000) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.success === false) throw new Error((data.error && data.error.code) || `DELTA_ORDER_FAILED_${res.status}`);
    this.lastHeartbeatAt = new Date().toISOString();
    return { ok: true, simulated: false, adapter: "delta_crypto", response: data };
  }
  async flattenPosition(reason = "EMERGENCY_FLATTEN") {
    const bodyStr = JSON.stringify({ close_all_portfolio: true, close_all_isolated: true });
    const res = await fetch(`${this.getBaseUrl()}/v2/positions/close_all`, { method: "POST", headers: this._signHeaders("POST", "/v2/positions/close_all", bodyStr), body: bodyStr, signal: AbortSignal.timeout(8000) });
    return { ok: res.ok, adapter: "delta_crypto", reason, response: await res.json().catch(() => ({})) };
  }
  getHealth() { return { adapter: "delta_crypto", baseUrl: this.getBaseUrl(), connected: this.connected, lastHeartbeatAt: this.lastHeartbeatAt }; }
}
module.exports = { DeltaCryptoAdapter };
