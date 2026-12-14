"use strict";

const path = require("path");
const { atomicWriteJson, readJsonSafe } = require("./vault_crypto");

const DEFAULT_CONFIG = {
  enabled: true,
  ramAlertPct: 85,
  ramRecoverPct: 75,
  ramCooldownMin: 15,
  eaStaleSec: 45,
  eaCooldownMin: 10,
  alertOnDrawdownLockout: true,
  alertOnComplianceBlock: true,
};

class TelegramWatchdog {
  constructor({ dataDir, telemetryMonitor }) {
    this.dataDir = dataDir;
    this.telemetry = telemetryMonitor;
    this.configFile = path.join(dataDir, "fsfx_alert_config.json");
    this.historyFile = path.join(dataDir, "fsfx_alert_history.json");
    this.config = { ...DEFAULT_CONFIG, ...readJsonSafe(this.configFile, {}) };
    this.state = {
      ramAlertActive: false,
      lastRamAlertAt: 0,
      eaStaleLastAt: {},
    };
    this.sendQueue = [];
    this.draining = false;
    this.timer = null;
  }

  getConfig() {
    return {
      ...this.config,
      telegramConfigured: Boolean(process.env.FSFX_TELEGRAM_BOT_TOKEN && process.env.FSFX_TELEGRAM_CHAT_ID),
    };
  }

  updateConfig(patch = {}) {
    this.config = {
      ...this.config,
      enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : this.config.enabled,
      ramAlertPct: Math.max(50, Math.min(98, Number(patch.ramAlertPct) || this.config.ramAlertPct)),
      ramRecoverPct: Math.max(40, Math.min(90, Number(patch.ramRecoverPct) || this.config.ramRecoverPct)),
      ramCooldownMin: Math.max(1, Math.min(120, Number(patch.ramCooldownMin) || this.config.ramCooldownMin)),
      eaStaleSec: Math.max(15, Math.min(600, Number(patch.eaStaleSec) || this.config.eaStaleSec)),
      eaCooldownMin: Math.max(1, Math.min(120, Number(patch.eaCooldownMin) || this.config.eaCooldownMin)),
      alertOnDrawdownLockout:
        patch.alertOnDrawdownLockout !== undefined
          ? Boolean(patch.alertOnDrawdownLockout)
          : this.config.alertOnDrawdownLockout,
      alertOnComplianceBlock:
        patch.alertOnComplianceBlock !== undefined
          ? Boolean(patch.alertOnComplianceBlock)
          : this.config.alertOnComplianceBlock,
    };
    atomicWriteJson(this.configFile, this.config);
    return this.getConfig();
  }

  getHistory(limit = 50) {
    const arr = readJsonSafe(this.historyFile, []);
    return Array.isArray(arr) ? arr.slice(0, limit) : [];
  }

  _recordHistory(entry) {
    const prev = readJsonSafe(this.historyFile, []);
    const next = [{ ts: new Date().toISOString(), ...entry }, ...(Array.isArray(prev) ? prev : [])].slice(0, 120);
    atomicWriteJson(this.historyFile, next);
  }

  enqueueAlert(category, text, chatIdOverride = null) {
    const tagged = `[FlowStateFx] ${text}`;
    this._recordHistory({ category, text: tagged });
    const botToken = (process.env.FSFX_TELEGRAM_BOT_TOKEN || "").trim();
    const chatId = (chatIdOverride || process.env.FSFX_TELEGRAM_CHAT_ID || "").trim();
    if (!botToken || !chatId) {
      return Promise.resolve({ delivered: false, reason: "TELEGRAM_NOT_CONFIGURED" });
    }
    return new Promise((resolve) => {
      this.sendQueue.push({ botToken, chatId, text: tagged, resolve });
      this._drain();
    });
  }

  async _drain() {
    if (this.draining) return;
    this.draining = true;
    while (this.sendQueue.length > 0) {
      const item = this.sendQueue.shift();
      try {
        const res = await fetch(`https://api.telegram.org/bot${item.botToken}/sendMessage`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chat_id: item.chatId, text: item.text, disable_web_page_preview: true }),
          signal: AbortSignal.timeout(8000),
        });
        if (res.status === 429) {
          const data = await res.json().catch(() => ({}));
          const waitMs = Math.min(15000, ((data.parameters && data.parameters.retry_after) || 3) * 1000);
          await new Promise((r) => setTimeout(r, waitMs));
        }
        item.resolve({ delivered: res.ok, status: res.status });
      } catch (err) {
        item.resolve({ delivered: false, error: err.message });
      }
      // 1.2s pacing between outbound Telegram alerts
      await new Promise((r) => setTimeout(r, 1200));
    }
    this.draining = false;
  }

  evaluateTick() {
    if (!this.config.enabled || !this.telemetry) return;
    const snap = this.telemetry.getSnapshot();
    const now = Date.now();
    const ramPct = snap.host && snap.host.ram ? snap.host.ram.usedPct : 0;

    if (ramPct >= this.config.ramAlertPct) {
      const cooldownMs = this.config.ramCooldownMin * 60000;
      if (!this.state.ramAlertActive || now - this.state.lastRamAlertAt >= cooldownMs) {
        this.state.ramAlertActive = true;
        this.state.lastRamAlertAt = now;
        this.enqueueAlert("VPS_RAM", `HIGH VPS RAM: ${ramPct}% used (${snap.host.ram.usedMb}/${snap.host.ram.totalMb} MB)`);
      }
    } else if (this.state.ramAlertActive && ramPct <= this.config.ramRecoverPct) {
      this.state.ramAlertActive = false;
      this.enqueueAlert("VPS_RAM_RECOVERED", `VPS RAM recovered to ${ramPct}%`);
    }

    for (const hb of snap.desk.eaHeartbeats || []) {
      if (!hb.enabled || !hb.stale) continue;
      const lastSent = this.state.eaStaleLastAt[hb.accountId] || 0;
      if (now - lastSent >= this.config.eaCooldownMin * 60000) {
        this.state.eaStaleLastAt[hb.accountId] = now;
        this.enqueueAlert(
          "EA_HEARTBEAT_STALE",
          `Bridge heartbeat stale on ${hb.label} (${hb.heartbeatAgeSec == null ? "never seen" : hb.heartbeatAgeSec + "s ago"}).`
        );
      }
    }
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.evaluateTick(), 15000);
    if (typeof this.timer.unref === "function") this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

module.exports = { TelegramWatchdog, DEFAULT_CONFIG };
