"use strict";

const fs = require("fs");
const os = require("os");
const { monitorEventLoopDelay } = require("perf_hooks");
const { computeDrawdownMetrics, getActiveNewsBlackout } = require("./prop_risk_guard");

function readLinuxMemInfo() {
  try {
    if (!fs.existsSync("/proc/meminfo")) return null;
    const text = fs.readFileSync("/proc/meminfo", "utf8");
    const map = {};
    for (const line of text.split("\n")) {
      const m = line.match(/^([^:]+):\s+(\d+)\s+kB/);
      if (m) map[m[1]] = Number(m[2]) * 1024;
    }
    const total = map.MemTotal || os.totalmem();
    const avail = map.MemAvailable ?? os.freemem();
    const used = Math.max(0, total - avail);
    const swapTotal = map.SwapTotal || 0;
    const swapFree = map.SwapFree || 0;
    return {
      totalMb: Math.round(total / 1048576),
      usedMb: Math.round(used / 1048576),
      availMb: Math.round(avail / 1048576),
      usedPct: total > 0 ? Number(((used / total) * 100).toFixed(1)) : 0,
      swapTotalMb: Math.round(swapTotal / 1048576),
      swapUsedMb: Math.round(Math.max(0, swapTotal - swapFree) / 1048576),
    };
  } catch (_) {
    const total = os.totalmem();
    const free = os.freemem();
    return {
      totalMb: Math.round(total / 1048576),
      usedMb: Math.round((total - free) / 1048576),
      availMb: Math.round(free / 1048576),
      usedPct: total > 0 ? Number((((total - free) / total) * 100).toFixed(1)) : 0,
      swapTotalMb: 0,
      swapUsedMb: 0,
    };
  }
}

class TelemetryMonitor {
  constructor({ propStore, router, eaQueue }) {
    this.propStore = propStore;
    this.router = router;
    this.eaQueue = eaQueue;
    this.startedAt = Date.now();
    this.elDelay = monitorEventLoopDelay({ resolution: 20 });
    this.elDelay.enable();
  }

  getSnapshot() {
    const mem = readLinuxMemInfo();
    const procMem = process.memoryUsage();
    const accounts = this.propStore.listAccounts(null, { includeAll: true });
    const state = this.propStore.getState();
    const newsEvents = this.propStore.getNewsCalendar();
    const newsNow = getActiveNewsBlackout(newsEvents, Date.now(), { newsBlackoutEnabled: true });

    let minHeadroomPct = 100;
    let lockedCount = 0;
    let enabledCount = 0;
    const eaHeartbeats = [];

    for (const acc of accounts) {
      if (acc.enabled) enabledCount++;
      const st = (state.accounts && state.accounts[acc.accountId]) || {};
      if (st.lockedDaily || st.lockedHard) lockedCount++;
      const m = computeDrawdownMetrics(acc, st);
      if (acc.enabled && m.dailyHeadroomPct < minHeadroomPct) {
        minHeadroomPct = m.dailyHeadroomPct;
      }
      if (acc.approach === "mt5_ea" || acc.executionOriginMode === "local_device_relay") {
        const lastMs = st.lastEquityAt ? Date.parse(st.lastEquityAt) : 0;
        const ageSec = lastMs ? Math.round((Date.now() - lastMs) / 1000) : null;
        eaHeartbeats.push({
          accountId: acc.accountId,
          label: acc.label,
          approach: acc.approach,
          enabled: acc.enabled,
          heartbeatAgeSec: ageSec,
          stale: acc.enabled && (ageSec === null || ageSec >= 45),
        });
      }
    }

    const adapterHealth = this.router ? this.router.getHealthSummary() : { activeSockets: 0, adapters: [] };
    const queueStats = this.eaQueue ? this.eaQueue.getQueueStats() : { pending: 0, leased: 0 };

    return {
      app: "FlowStateFx",
      version: "1.0.0",
      timestampUtc: new Date().toISOString(),
      uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
      host: {
        hostname: os.hostname(),
        platform: `${os.platform()} ${os.release()}`,
        loadAvg: os.loadavg().map((n) => Number(n.toFixed(2))),
        cpus: os.cpus().length,
        ram: mem,
      },
      process: {
        pid: process.pid,
        rssMb: Math.round(procMem.rss / 1048576),
        heapUsedMb: Math.round(procMem.heapUsed / 1048576),
        heapTotalMb: Math.round(procMem.heapTotal / 1048576),
        eventLoopP99Ms: Number((this.elDelay.percentile(99) / 1e6).toFixed(2)),
      },
      desk: {
        totalAccounts: accounts.length,
        enabledAccounts: enabledCount,
        lockedAccounts: lockedCount,
        globalKillSwitch: Boolean(state.globalKillSwitch),
        activeSockets: adapterHealth.activeSockets,
        adapters: adapterHealth.adapters,
        eaHeartbeats,
        queueDepth: queueStats.pending + queueStats.leased,
        queueStats,
        newsBlackout: newsNow,
        minDrawdownHeadroomPct: enabledCount > 0 ? Number(minHeadroomPct.toFixed(1)) : 100,
      },
    };
  }
}

module.exports = { TelemetryMonitor, readLinuxMemInfo };
