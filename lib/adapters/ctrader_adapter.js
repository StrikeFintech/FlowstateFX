"use strict";
const WebSocket = require("ws");
const CTRADER_ENDPOINTS = { demo: "wss://demo.ctraderapi.com:5036", live: "wss://live.ctraderapi.com:5036" };
const PAYLOAD_TYPES = { APPLICATION_AUTH_REQ: 2100, ACCOUNT_AUTH_REQ: 2102, NEW_ORDER_REQ: 2106, CLOSE_POSITION_REQ: 2111, RECONCILE_REQ: 2124, TRADER_REQ: 2121, TRADER_RES: 2122, HEARTBEAT_EVENT: 51 };

class CTraderAdapter {
  constructor(account, credentials, { onEquityUpdate } = {}) {
    this.account = account; this.credentials = credentials || {}; this.onEquityUpdate = onEquityUpdate;
    this.ws = null; this.connected = false; this.lastHeartbeatAt = null; this.heartbeatTimer = null; this.pending = new Map(); this.msgCounter = 0;
  }
  getEndpoint() { return String(this.credentials.hostType || "demo").toLowerCase() === "live" ? CTRADER_ENDPOINTS.live : CTRADER_ENDPOINTS.demo; }
  buildOrderPayload(order) {
    return {
      clientMsgId: order.idempotencyKey || `fsfx_${Date.now()}`,
      payloadType: PAYLOAD_TYPES.NEW_ORDER_REQ,
      payload: {
        ctidTraderAccountId: Number(this.credentials.ctidTraderAccountId || 0),
        symbolName: String(order.symbol || "XAUUSD").toUpperCase(),
        orderType: String(order.orderType || "MARKET").toUpperCase() === "LIMIT" ? 2 : 1,
        tradeSide: String(order.side || "BUY").toUpperCase() === "SELL" ? 2 : 1,
        volume: Math.round(Number(order.qty || 0.01) * 100000 * 100),
        limitPrice: order.price != null ? Number(order.price) : undefined,
        stopLoss: order.sl != null ? Number(order.sl) : undefined,
        takeProfit: order.tp != null ? Number(order.tp) : undefined,
        label: `FSFX:${order.strategyKey || "manual"}`,
        comment: order.idempotencyKey || "",
      },
    };
  }
  async connect() {
    if (this.connected && this.ws && this.ws.readyState === WebSocket.OPEN) return { ok: true, endpoint: this.getEndpoint() };
    const { clientId, clientSecret, accessToken, ctidTraderAccountId } = this.credentials;
    if (!clientId || !clientSecret || !accessToken || !ctidTraderAccountId) throw new Error("CTRADER_CREDENTIALS_INCOMPLETE");
    const endpoint = this.getEndpoint();
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(endpoint, { handshakeTimeout: 8000 });
      this.ws = ws; let settled = false;
      ws.on("open", async () => {
        try {
          await this._sendAndWait(PAYLOAD_TYPES.APPLICATION_AUTH_REQ, { clientId, clientSecret }, 8000);
          await this._sendAndWait(PAYLOAD_TYPES.ACCOUNT_AUTH_REQ, { ctidTraderAccountId: Number(ctidTraderAccountId), accessToken }, 8000);
          this.connected = true; this.lastHeartbeatAt = new Date().toISOString();
          this.heartbeatTimer = setInterval(() => { if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ payloadType: PAYLOAD_TYPES.HEARTBEAT_EVENT })); }, 25000);
          if (typeof this.heartbeatTimer.unref === "function") this.heartbeatTimer.unref();
          settled = true; resolve({ ok: true, endpoint });
        } catch (err) { this.disconnect(); if (!settled) { settled = true; reject(err); } }
      });
      ws.on("message", (raw) => {
        this.lastHeartbeatAt = new Date().toISOString();
        try {
          const msg = JSON.parse(String(raw));
          if (msg.clientMsgId && this.pending.has(msg.clientMsgId)) { const p = this.pending.get(msg.clientMsgId); this.pending.delete(msg.clientMsgId); clearTimeout(p.timer); p.resolve(msg); }
          if (msg.payloadType === PAYLOAD_TYPES.TRADER_RES && msg.payload && this.onEquityUpdate) {
            const scale = Math.pow(10, Number(msg.payload.moneyDigits || 2));
            const balance = Number(msg.payload.balance || 0) / scale;
            this.onEquityUpdate({ balance, equity: balance, floatingPnl: 0, openPositions: [] });
          }
        } catch (_) {}
      });
      ws.on("error", (err) => { this.connected = false; if (!settled) { settled = true; reject(err); } });
      ws.on("close", () => { this.connected = false; if (this.heartbeatTimer) clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; });
    });
  }
  _sendAndWait(payloadType, payload, timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return reject(new Error("CTRADER_WS_NOT_OPEN"));
      const clientMsgId = `fsfx_${++this.msgCounter}_${Date.now()}`;
      const timer = setTimeout(() => { this.pending.delete(clientMsgId); reject(new Error(`CTRADER_TIMEOUT_${payloadType}`)); }, timeoutMs);
      this.pending.set(clientMsgId, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ clientMsgId, payloadType, payload }));
    });
  }
  async disconnect() {
    this.connected = false; if (this.heartbeatTimer) clearInterval(this.heartbeatTimer); this.heartbeatTimer = null;
    for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error("CTRADER_DISCONNECTED")); }
    this.pending.clear(); if (this.ws) { try { this.ws.close(); } catch (_) {} this.ws = null; }
    return { ok: true };
  }
  async placeOrder(order) {
    const payload = this.buildOrderPayload(order);
    if (order.dryRun) return { ok: true, simulated: true, adapter: "ctrader", endpoint: this.getEndpoint(), payload };
    await this.connect();
    return { ok: true, simulated: false, adapter: "ctrader", response: await this._sendAndWait(payload.payloadType, payload.payload, 8000) };
  }
  async flattenPosition(reason = "EMERGENCY_FLATTEN") {
    const ctidTraderAccountId = Number(this.credentials.ctidTraderAccountId || 0);
    if (!this.connected) await this.connect();
    const rec = await this._sendAndWait(PAYLOAD_TYPES.RECONCILE_REQ, { ctidTraderAccountId }, 8000);
    const closed = [];
    for (const pos of (rec && rec.payload && rec.payload.position) || []) {
      closed.push({ positionId: pos.positionId, result: await this._sendAndWait(PAYLOAD_TYPES.CLOSE_POSITION_REQ, { ctidTraderAccountId, positionId: pos.positionId, volume: pos.tradeData ? pos.tradeData.volume : 0 }, 8000) });
    }
    return { ok: true, adapter: "ctrader", reason, closedCount: closed.length, closed };
  }
  getHealth() { return { adapter: "ctrader", endpoint: this.getEndpoint(), connected: this.connected, lastHeartbeatAt: this.lastHeartbeatAt }; }
}
module.exports = { CTraderAdapter, CTRADER_ENDPOINTS };
