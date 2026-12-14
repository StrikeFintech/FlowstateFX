"use strict";

function getSessionKey(unixSec, sessionAnchor = "ny_rollover") {
  const ms = Number(unixSec) * 1000;
  if (sessionAnchor === "utc_midnight") {
    return new Date(ms).toISOString().slice(0, 10);
  }
  // Forex / Gold NY 5 PM EST (22:00 UTC) rollover: shift +2 hours so 22:00 UTC starts next trading day
  const shifted = new Date(ms + 2 * 3600 * 1000);
  return shifted.toISOString().slice(0, 10);
}

function calcSmaSeededEma(values, length) {
  const out = new Array(values.length).fill(null);
  if (values.length < length) return out;
  let sum = 0;
  for (let i = 0; i < length; i++) sum += values[i];
  let ema = sum / length;
  out[length - 1] = ema;
  const k = 2 / (length + 1);
  for (let i = length; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
    out[i] = ema;
  }
  return out;
}

function evaluateFirstEngulfing(candles, opts = {}) {
  const sessionAnchor = opts.sessionAnchor || "ny_rollover";
  if (!Array.isArray(candles) || candles.length < 3) return { signal: null };
  const last = candles[candles.length - 1];
  const prev = candles[candles.length - 2];
  const sLast = getSessionKey(last.time, sessionAnchor);
  const sPrev = getSessionKey(prev.time, sessionAnchor);
  if (sLast !== sPrev) return { signal: null };
  const bullEngulf = prev.close < prev.open && last.close > last.open && last.close > prev.high;
  const bearEngulf = prev.close > prev.open && last.close < last.open && last.close < prev.low;
  if (bullEngulf) return { signal: "BUY", baseSl: Math.min(prev.low, last.low), reason: "First Engulfing Impulse (Bullish)" };
  if (bearEngulf) return { signal: "SELL", baseSl: Math.max(prev.high, last.high), reason: "First Engulfing Impulse (Bearish)" };
  return { signal: null };
}

function evaluateHalfPrevClose(candles, opts = {}) {
  const prevClose = Number(opts.prevSessionClose || 0);
  if (!prevClose || !candles.length) return { signal: null, levels: [] };
  const step = prevClose / 2;
  const levels = [prevClose - step, prevClose, prevClose + step];
  const last = candles[candles.length - 1];
  const prev = candles.length > 1 ? candles[candles.length - 2] : last;
  for (const lvl of levels) {
    if (prev.close <= lvl && last.close > lvl) {
      return { signal: "BUY", level: lvl, baseSl: last.low, levels, reason: `Mid-Close Equilibrium Cross Above ${lvl.toFixed(2)}` };
    }
    if (prev.close >= lvl && last.close < lvl) {
      return { signal: "SELL", level: lvl, baseSl: last.high, levels, reason: `Mid-Close Equilibrium Cross Below ${lvl.toFixed(2)}` };
    }
  }
  return { signal: null, levels };
}

function evaluateMagicLevels(candles, opts = {}) {
  const anchor = Number(opts.anchor || (candles[0] && candles[0].open) || 0);
  const zStep = Number(opts.zStep || 0.25);
  if (!anchor || anchor <= 0 || candles.length < 2) return { signal: null, levels: [] };
  const root = Math.sqrt(anchor);
  const levels = [];
  for (let n = -3; n <= 3; n++) {
    if (n === 0) continue;
    const val = Math.pow(root + n * zStep, 2);
    levels.push(Number(val.toFixed(4)));
  }
  const last = candles[candles.length - 1];
  const prev = candles[candles.length - 2];
  for (const lvl of levels) {
    if (prev.close <= lvl && last.close > lvl) {
      return { signal: "BUY", level: lvl, baseSl: last.low, levels, reason: `Gann SQ9 Flow Breakout Above ${lvl}` };
    }
    if (prev.close >= lvl && last.close < lvl) {
      return { signal: "SELL", level: lvl, baseSl: last.high, levels, reason: `Gann SQ9 Flow Breakdown Below ${lvl}` };
    }
  }
  return { signal: null, levels };
}

function evaluateMacdHistColor(candles) {
  if (!Array.isArray(candles) || candles.length < 36) return { signal: null };
  const closes = candles.map((c) => Number(c.close));
  const ema12 = calcSmaSeededEma(closes, 12);
  const ema26 = calcSmaSeededEma(closes, 26);
  const macd = closes.map((_, i) => (ema12[i] != null && ema26[i] != null ? ema12[i] - ema26[i] : null));
  const validMacd = macd.filter((v) => v != null);
  const sigArr = calcSmaSeededEma(validMacd, 9);
  if (sigArr.length < 3) return { signal: null };
  const n = validMacd.length;
  const hNow = validMacd[n - 1] - sigArr[n - 1];
  const hPrev = validMacd[n - 2] - sigArr[n - 2];
  if (hPrev <= 0 && hNow > 0) return { signal: "BUY", reason: "MACD 4-Color Positive Flip" };
  if (hPrev >= 0 && hNow < 0) return { signal: "SELL", reason: "MACD 4-Color Negative Flip" };
  return { signal: null };
}

function evaluateScalperPro(candles) {
  if (!Array.isArray(candles) || candles.length < 4) return { signal: null };
  const c2 = candles[candles.length - 1];
  const c1 = candles[candles.length - 2];
  const c0 = candles[candles.length - 3];
  const bullGold = c0.close < c0.open && c1.close > c1.open && c2.close > c2.open && c2.close > c0.high;
  const bearGold = c0.close > c0.open && c1.close < c1.open && c2.close < c2.open && c2.close < c0.low;
  if (bullGold) return { signal: "BUY", baseSl: Math.min(c1.low, c2.low), reason: "Gold Candle Scalper Long" };
  if (bearGold) return { signal: "SELL", baseSl: Math.max(c1.high, c2.high), reason: "Gold Candle Scalper Short" };
  return { signal: null };
}

function runStrategy(strategyKey, candles, opts = {}) {
  switch (strategyKey) {
    case "first_engulfing": return evaluateFirstEngulfing(candles, opts);
    case "half_prev_close": return evaluateHalfPrevClose(candles, opts);
    case "magic_levels": return evaluateMagicLevels(candles, opts);
    case "macd_hist_color": return evaluateMacdHistColor(candles, opts);
    case "scalper_pro": return evaluateScalperPro(candles, opts);
    default: return { signal: null };
  }
}

module.exports = {
  getSessionKey,
  calcSmaSeededEma,
  runStrategy,
};
