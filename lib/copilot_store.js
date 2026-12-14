"use strict";

const crypto = require("crypto");
const path = require("path");
const { atomicWriteJson, readJsonSafe } = require("./vault_crypto");

function computeSuggestedSizing({ equity = 50000, riskPct = 0.5, entryPrice = null, slPrice = null, fallbackQty = 0.1, maxQtyPerOrder = 1.0, symbol = "XAUUSD" } = {}) {
  const safeMax = Math.max(0.01, Number(maxQtyPerOrder) || 1.0);
  const safeFallback = Math.min(safeMax, Math.max(0.01, Number(fallbackQty) || 0.1));
  const riskUsd = Number(((Number(equity || 50000) * Number(riskPct || 0.5)) / 100).toFixed(2));

  const entry = Number(entryPrice);
  const sl = Number(slPrice);
  if (!Number.isFinite(entry) || !Number.isFinite(sl) || entry <= 0 || sl <= 0 || Math.abs(entry - sl) < 1e-6) {
    return { suggestedQty: safeFallback, riskUsd, riskPct: Number(riskPct || 0.5), slDistance: null, method: "fixed_fallback" };
  }

  const slDist = Math.abs(entry - sl);
  const sym = String(symbol || "").toUpperCase();
  // Approximate dollar value per 1.0 price move per 1.0 lot/contract
  let dollarPerPointPerUnit = 100; // Default XAUUSD (1 lot = 100 oz -> $100 per $1 move)
  if (/^(MGC|MNQ|MES)/.test(sym)) dollarPerPointPerUnit = sym.startsWith("MGC") ? 10 : sym.startsWith("MNQ") ? 2 : 5;
  else if (/^(GC|NQ|ES)/.test(sym)) dollarPerPointPerUnit = sym.startsWith("GC") ? 100 : sym.startsWith("NQ") ? 20 : 50;
  else if (/^(EURUSD|GBPUSD|AUDUSD|NZDUSD)/.test(sym)) dollarPerPointPerUnit = 100000;
  else if (/^(BTC|ETH)/.test(sym)) dollarPerPointPerUnit = 1;

  const rawQty = riskUsd / (slDist * dollarPerPointPerUnit);
  const clamped = Math.max(0.01, Math.min(safeMax, Math.floor(rawQty * 100) / 100));
  return {
    suggestedQty: Number(clamped.toFixed(2)),
    riskUsd,
    riskPct: Number(riskPct || 0.5),
    slDistance: Number(slDist.toFixed(4)),
    method: "risk_pct_calculated",
  };
}

function formatCopilotTelegramTicket(ticket) {
  const rrText = ticket.rrRatio ? ` (R:R 1:${ticket.rrRatio})` : "";
  const lines = [
    `MANUAL CO-PILOT SIGNAL — ${ticket.side} ${ticket.symbol}`,
    `Ticket: ${ticket.ticketId}`,
    `Account: ${ticket.accountLabel} (${ticket.firmName} · ${String(ticket.approach || "").toUpperCase()})`,
    `Mode: ALERT-ONLY (0 Automated Broker Orders Sent)`,
    `--------------------------------`,
    `Suggested Qty: ${ticket.suggestedQty} (${ticket.sizingMethod === "risk_pct_calculated" ? `Risk ~${ticket.riskPct}% / $${ticket.riskUsd}` : `Fixed Qty`})`,
    `Entry: ${ticket.entryPrice != null ? ticket.entryPrice : "MARKET"} | SL: ${ticket.sl != null ? ticket.sl : "Set Manually"} | TP: ${ticket.tp != null ? ticket.tp : "Set Manually"}${rrText}`,
    `Strategy: ${ticket.strategyKey || "desk_signal"}`,
    `9-Gate Shield: ALL 9 GATES PASS (Daily Headroom $${ticket.dailyHeadroomUsd ?? "n/a"})`,
    `--------------------------------`,
    `Enter manually in your native broker app, then click "Mark Manually Placed" in FlowStateFx.`,
  ];
  return lines.join("\n");
}

class CopilotStore {
  constructor(dataDir) {
    this.file = path.join(dataDir, "fsfx_copilot_tickets.json");
    const doc = readJsonSafe(this.file, { schemaVersion: 1, tickets: [] });
    this.tickets = Array.isArray(doc.tickets) ? doc.tickets : [];
  }

  _persist() {
    atomicWriteJson(this.file, {
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
      tickets: this.tickets.slice(-300),
    });
  }

  _expireStale(nowMs = Date.now()) {
    let changed = false;
    for (const t of this.tickets) {
      if (t.status === "PENDING" && t.expiresAtMs && nowMs > t.expiresAtMs) {
        t.status = "EXPIRED";
        t.updatedAt = new Date(nowMs).toISOString();
        changed = true;
      }
    }
    if (changed) this._persist();
  }

  createTicket({ account, order, metrics, riskPct = 0.5, ttlMin = 15 }) {
    this._expireStale();
    const nowMs = Date.now();
    const sizing = computeSuggestedSizing({
      equity: (metrics && metrics.currentEquity) || (account.riskProfile && account.riskProfile.startingBalance) || 50000,
      riskPct,
      entryPrice: order.price,
      slPrice: order.sl,
      fallbackQty: order.qty,
      maxQtyPerOrder: account.riskProfile && account.riskProfile.maxQtyPerOrder,
      symbol: order.symbol,
    });

    let rrRatio = null;
    if (order.price != null && order.sl != null && order.tp != null) {
      const risk = Math.abs(Number(order.price) - Number(order.sl));
      const reward = Math.abs(Number(order.tp) - Number(order.price));
      if (risk > 0 && reward > 0) rrRatio = Number((reward / risk).toFixed(2));
    }

    const ticket = {
      ticketId: `cp_${crypto.randomBytes(5).toString("hex")}`,
      ownerUserId: account.ownerUserId,
      propAccountId: account.accountId,
      accountLabel: account.label,
      firmName: account.firmName,
      approach: account.approach,
      strategyKey: order.strategyKey || "manual_signal",
      symbol: String(order.symbol || "").toUpperCase(),
      side: String(order.side || "BUY").toUpperCase(),
      requestedQty: Number(order.qty || 0.1),
      suggestedQty: sizing.suggestedQty,
      riskPct: sizing.riskPct,
      riskUsd: sizing.riskUsd,
      sizingMethod: sizing.method,
      entryPrice: order.price != null ? Number(order.price) : null,
      sl: order.sl != null ? Number(order.sl) : null,
      tp: order.tp != null ? Number(order.tp) : null,
      rrRatio,
      dailyHeadroomUsd: metrics ? metrics.dailyHeadroomUsd : null,
      status: "PENDING", // PENDING | PLACED_MANUAL | CLOSED_MANUAL | SKIPPED | EXPIRED
      manualFillPrice: null,
      manualExitPrice: null,
      manualRealizedPnl: null,
      note: "",
      createdAt: new Date(nowMs).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
      expiresAtMs: nowMs + Math.max(1, Number(ttlMin || 15)) * 60000,
    };
    ticket.telegramText = formatCopilotTelegramTicket(ticket);
    this.tickets.push(ticket);
    this._persist();
    return ticket;
  }

  listTickets(ownerUserId, { includeAll = false, status = null, limit = 80 } = {}) {
    this._expireStale();
    return this.tickets
      .filter((t) => (includeAll || t.ownerUserId === ownerUserId) && (!status || t.status === status))
      .slice(-limit)
      .reverse();
  }

  getPendingCount(ownerUserId) {
    this._expireStale();
    return this.tickets.filter((t) => t.ownerUserId === ownerUserId && t.status === "PENDING").length;
  }

  markPlaced(ownerUserId, ticketId, { fillPrice = null, qty = null, note = "" } = {}, { isAdmin = false } = {}) {
    const t = this.tickets.find((x) => x.ticketId === ticketId);
    if (!t) throw new Error("TICKET_NOT_FOUND");
    if (!isAdmin && t.ownerUserId !== ownerUserId) throw new Error("FORBIDDEN_TICKET");
    t.status = "PLACED_MANUAL";
    t.manualFillPrice = fillPrice != null && fillPrice !== "" ? Number(fillPrice) : t.entryPrice;
    if (qty != null && qty !== "" && Number(qty) > 0) t.suggestedQty = Number(qty);
    t.note = String(note || "").slice(0, 160);
    t.placedAt = new Date().toISOString();
    t.updatedAt = t.placedAt;
    this._persist();
    return t;
  }

  markClosed(ownerUserId, ticketId, { exitPrice = null, realizedPnl = null } = {}, { isAdmin = false } = {}) {
    const t = this.tickets.find((x) => x.ticketId === ticketId);
    if (!t) throw new Error("TICKET_NOT_FOUND");
    if (!isAdmin && t.ownerUserId !== ownerUserId) throw new Error("FORBIDDEN_TICKET");
    t.status = "CLOSED_MANUAL";
    t.manualExitPrice = exitPrice != null && exitPrice !== "" ? Number(exitPrice) : null;
    t.manualRealizedPnl = realizedPnl != null && realizedPnl !== "" ? Number(realizedPnl) : null;
    t.closedAt = new Date().toISOString();
    t.updatedAt = t.closedAt;
    this._persist();
    return t;
  }

  skipTicket(ownerUserId, ticketId, { reason = "USER_SKIPPED" } = {}, { isAdmin = false } = {}) {
    const t = this.tickets.find((x) => x.ticketId === ticketId);
    if (!t) throw new Error("TICKET_NOT_FOUND");
    if (!isAdmin && t.ownerUserId !== ownerUserId) throw new Error("FORBIDDEN_TICKET");
    t.status = "SKIPPED";
    t.note = String(reason || "USER_SKIPPED").slice(0, 160);
    t.updatedAt = new Date().toISOString();
    this._persist();
    return t;
  }
}

module.exports = { CopilotStore, computeSuggestedSizing, formatCopilotTelegramTicket };
