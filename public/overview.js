"use strict";
(function () {
  function esc(s) { return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }
  function toast(msg) { const el = document.getElementById("toast"); el.textContent = msg; el.style.display = "block"; setTimeout(() => { el.style.display = "none"; }, 3000); }
  async function refreshMonitor() {
    if (document.hidden) return;
    const res = await fetch("/api/admin/system-monitor");
    if (res.status === 401 || res.status === 403) { window.location.href = "/landing"; return; }
    const { telemetry } = await res.json();
    const ram = telemetry.host.ram || {}, d = telemetry.desk || {};
    document.getElementById("kpi-grid").innerHTML = `
      <div class="card"><div class="card-sub">VPS Memory &amp; Swap</div><div class="card-title" style="font-size:22px; margin-top:6px;">${esc(ram.usedPct)}% <span style="font-size:13px; color:var(--muted);">(${esc(ram.usedMb)}/${esc(ram.totalMb)} MB)</span></div><div class="card-sub" style="margin-top:6px;">Node RSS: ${esc(telemetry.process.rssMb)} MB · Event Loop p99: ${esc(telemetry.process.eventLoopP99Ms)} ms</div></div>
      <div class="card"><div class="card-sub">Prop / FX / Crypto Connectors</div><div class="card-title" style="font-size:22px; margin-top:6px;">${esc(d.enabledAccounts)} / ${esc(d.totalAccounts)} Enabled</div><div class="card-sub" style="margin-top:6px;">Active Sockets: ${esc(d.activeSockets)} · Locked: ${esc(d.lockedAccounts)} · Queue Depth: ${esc(d.queueDepth)}</div></div>
      <div class="card"><div class="card-sub">Minimum Daily DD Headroom</div><div class="card-title" style="font-size:22px; margin-top:6px; color:${d.minDrawdownHeadroomPct < 30 ? "var(--danger)" : "var(--cyan)"};">${esc(d.minDrawdownHeadroomPct)}%</div><div class="card-sub" style="margin-top:6px;">News Blackout: ${d.newsBlackout && d.newsBlackout.active ? "ACTIVE" : "CLEAR"}</div></div>`;
    document.getElementById("hb-tbody").innerHTML = (d.eaHeartbeats || []).length
      ? d.eaHeartbeats.map((h) => `<tr><td>${esc(h.label)}</td><td>${esc(h.approach)}</td><td><span class="tag ${h.stale ? "danger" : "cyan"}">${h.stale ? "STALE" : "HEALTHY"}</span></td><td>${h.heartbeatAgeSec == null ? "Never" : h.heartbeatAgeSec + "s"}</td></tr>`).join("")
      : `<tr><td colspan="4" style="color:var(--muted);">No MQL5 EA or Local Relay bridges registered yet.</td></tr>`;
  }
  async function loadUsers() {
    const res = await fetch("/api/admin/users"); if (!res.ok) return;
    const { users } = await res.json();
    document.getElementById("users-tbody").innerHTML = (users || []).map((u) => `<tr><td><strong>${esc(u.username)}</strong></td><td><span class="tag">${esc(u.role)}</span></td><td><input type="checkbox" data-uid="${esc(u.id)}" ${u.permissions && u.permissions.allowPropHub ? "checked" : ""} ${u.role === "admin" ? "disabled" : ""} /></td><td><code>${esc(((u.permissions && u.permissions.allowedStrategies) || []).join(", "))}</code></td></tr>`).join("");
  }
  document.getElementById("users-tbody").addEventListener("change", async (e) => { const cb = e.target.closest("[data-uid]"); if (!cb) return; await fetch(`/api/admin/permissions/${cb.dataset.uid}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ allowPropHub: cb.checked }) }); toast("Operator permission updated."); });
  document.getElementById("btn-test-alert").addEventListener("click", async () => { const data = await (await fetch("/api/admin/alerts/test", { method: "POST" })).json(); toast(data.delivered ? "Test Telegram alert delivered!" : "Recorded locally."); });
  refreshMonitor(); loadUsers(); setInterval(refreshMonitor, 5000);
})();
