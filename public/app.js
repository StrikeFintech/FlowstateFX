"use strict";

(function () {
  const state = { me: null, accounts: [], routes: [], news: [], tickets: [], firmCatalog: [], webhookPresets: {}, killActive: false, currentModalPolicy: null };

  function toast(text) {
    const el = document.getElementById("toast");
    el.textContent = text;
    el.style.display = "block";
    clearTimeout(el._t);
    el._t = setTimeout(() => { el.style.display = "none"; }, 3800);
  }

  async function api(url, opts = {}) {
    const res = await fetch(url, { headers: { "Content-Type": "application/json", ...(opts.headers || {}) }, ...opts });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) { window.location.href = "/landing"; throw new Error("UNAUTHORIZED"); }
    if (!res.ok) throw new Error(data.detail ? `${data.error}: ${data.detail}` : (data.error || `HTTP_${res.status}`));
    return data;
  }

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/\x22/g, "&quot;");
  }

  // Navigation Tabs
  document.querySelectorAll(".nav-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".nav-btn").forEach((b) => b.classList.remove("active"));
      document.querySelectorAll(".tab-pane").forEach((p) => p.classList.remove("active"));
      btn.classList.add("active");
      document.getElementById(`tab-${btn.dataset.tab}`).classList.add("active");
      if (btn.dataset.tab === "audit") loadAudit();
      if (btn.dataset.tab === "copilot") loadCopilotTickets();
    });
  });

  function tickClock() { document.getElementById("pill-utc").textContent = new Date().toISOString().slice(11, 19) + " UTC"; }
  tickClock(); setInterval(tickClock, 1000);
  document.getElementById("mt5-whitelist-url").textContent = window.location.origin;

  function renderDynamicCredFields(approach, isCopilot) {
    const box = document.getElementById("dynamic-cred-fields");
    if (isCopilot) {
      box.innerHTML = `<div class="field" style="grid-column:1/-1;"><label>Broker API Credentials (Optional in Manual Co-Pilot)</label><input disabled value="0 broker credentials needed in Alert-Only Co-Pilot mode — you enter clicks manually in your broker app." /></div>`;
      return;
    }
    const fieldsByApproach = {
      ctrader: [
        { k: "hostType", label: "Host Type (demo | live)", val: "demo" },
        { k: "clientId", label: "Client ID" },
        { k: "clientSecret", label: "Client Secret", type: "password" },
        { k: "accessToken", label: "OAuth Access Token", type: "password" },
        { k: "ctidTraderAccountId", label: "cTID Trader Account ID" },
      ],
      tradovate: [
        { k: "env", label: "Environment (demo | live)", val: "demo" },
        { k: "username", label: "Tradovate Username" },
        { k: "password", label: "Tradovate Password", type: "password" },
        { k: "accountSpec", label: "Account Spec" },
        { k: "tradovateAccountId", label: "Account ID" },
        { k: "cid", label: "API CID" },
        { k: "sec", label: "API Secret", type: "password" },
      ],
      projectx: [
        { k: "platform", label: "Platform (topstepx | custom)", val: "topstepx" },
        { k: "apiBaseUrl", label: "API Base URL", val: "https://api.topstepx.com" },
        { k: "userName", label: "Username" },
        { k: "apiKey", label: "ProjectX API Key", type: "password" },
        { k: "projectxAccountId", label: "Account ID" },
      ],
      mt5_cloud: [
        { k: "provider", label: "Provider (metaapi | custom_rest)", val: "metaapi" },
        { k: "region", label: "Region", val: "london" },
        { k: "mt5AccountId", label: "Bridge Account ID" },
        { k: "apiToken", label: "Bridge API Token", type: "password" },
        { k: "magicNumber", label: "Magic Number", val: "884500" },
      ],
      mt5_ea: [
        { k: "mt5Login", label: "MT5 Account Number (display only)" },
        { k: "magicNumber", label: "EA Magic Number", val: "884500" },
        { k: "maxSlippagePoints", label: "Max Slippage (points)", val: "20" },
      ],
      webhook: [
        { k: "targetUrl", label: "HTTPS Webhook URL", val: "https://" },
        { k: "webhookSecret", label: "Webhook Secret / License Key", type: "password" },
        { k: "payloadTemplate", label: "JSON Payload Template", textarea: true, val: state.webhookPresets.tradelocker || "" },
      ],
      delta_crypto: [
        { k: "apiKey", label: "Delta API Key" },
        { k: "apiSecret", label: "Delta API Secret", type: "password" },
        { k: "postOnlyMaker", label: "Post-Only Maker Entries (true | false)", val: "true" },
      ],
      binance_crypto: [
        { k: "marketType", label: "Market Type (futures | spot)", val: "futures" },
        { k: "apiKey", label: "Binance API Key" },
        { k: "apiSecret", label: "Binance API Secret", type: "password" },
      ],
    };
    box.innerHTML = (fieldsByApproach[approach] || [])
      .map((f) =>
        f.textarea
          ? `<div class="field" style="grid-column:1/-1;"><label>${esc(f.label)}</label><textarea data-cred="${esc(f.k)}">${esc(f.val || "")}</textarea></div>`
          : `<div class="field"><label>${esc(f.label)}</label><input data-cred="${esc(f.k)}" type="${f.type || "text"}" value="${esc(f.val || "")}" /></div>`
      )
      .join("");
  }

  function updateModalToggleLabels() {
    const toggle = document.getElementById("acc-manual-copilot-toggle");
    const isCopilot = toggle.checked;
    const pol = state.currentModalPolicy;
    document.getElementById("modal-mode-label").textContent = isCopilot
      ? "Manual Co-Pilot Mode: ON (Alert-Only · 0 Broker API Orders)"
      : "Auto-Live Execution Mode: ON (Compliant Connector Dispatch)";
    document.getElementById("modal-mode-sub").textContent = pol && pol.hardBlockAutoLive
      ? `Locked to Manual Co-Pilot by ${pol.firmLabel} firm rules to prevent account breach.`
      : isCopilot
      ? "Signals run through all 9 risk gates and push formatted Telegram trade tickets for your manual click."
      : "Signals route through the selected connector (starts safely in DRY-RUN until attested).";
    renderDynamicCredFields(document.getElementById("acc-approach").value, isCopilot);
  }

  async function refreshModalPolicy(autoPickApproach = false) {
    const firmKey = document.getElementById("acc-firm-key").value;
    if (autoPickApproach) {
      const entry = state.firmCatalog.find((f) => f.key === firmKey);
      if (entry && entry.defaultApproaches && entry.defaultApproaches[0]) {
        document.getElementById("acc-approach").value = entry.defaultApproaches[0];
      }
    }
    const approach = document.getElementById("acc-approach").value;
    const environment = document.getElementById("acc-env").value;
    const startingBalance = Number(document.getElementById("acc-balance").value || 50000);

    try {
      const { policy } = await api("/api/prop/resolve-policy", {
        method: "POST",
        body: JSON.stringify({ firmKey, approach, environment, startingBalance }),
      });
      state.currentModalPolicy = policy;

      const box = document.getElementById("modal-policy-box");
      box.className = `policy-box ${policy.severity || "info"}`;
      const checks = (policy.rulesChecklist || []).map((c) => `<li>${esc(c)}</li>`).join("");
      box.innerHTML = `<strong>${esc(policy.badge)}</strong><div style="margin-top:4px;">${esc(policy.policySummary)}</div>${checks ? `<ul>${checks}</ul>` : ""}`;

      // Auto-select toggle & risk defaults based on selected Firm + Broker Platform + Size + Stage
      const toggle = document.getElementById("acc-manual-copilot-toggle");
      toggle.checked = policy.recommendedExecutionMode === "manual_copilot";
      toggle.disabled = Boolean(policy.hardBlockAutoLive);

      document.getElementById("acc-news-buf").value = policy.recommendedNewsBufferMin;
      document.getElementById("acc-dd-type").value = policy.recommendedMaxDdType;
      document.getElementById("acc-daily-cushion").value = policy.recommendedDailyCushionPct;
      updateModalToggleLabels();
    } catch (err) {
      toast("Policy resolve error: " + err.message);
    }
  }

  document.getElementById("acc-firm-key").addEventListener("change", () => refreshModalPolicy(true));
  document.getElementById("acc-approach").addEventListener("change", () => refreshModalPolicy(false));
  document.getElementById("acc-env").addEventListener("change", () => refreshModalPolicy(false));
  document.getElementById("acc-balance").addEventListener("change", () => refreshModalPolicy(false));
  document.getElementById("acc-manual-copilot-toggle").addEventListener("change", updateModalToggleLabels);

  const modal = document.getElementById("modal-add");
  document.getElementById("btn-open-add-account").addEventListener("click", () => {
    modal.classList.add("open");
    refreshModalPolicy(false);
  });
  document.getElementById("btn-close-modal").addEventListener("click", () => modal.classList.remove("open"));

  document.getElementById("form-add-account").addEventListener("submit", async (e) => {
    e.preventDefault();
    const isCopilot = document.getElementById("acc-manual-copilot-toggle").checked;
    const creds = {};
    if (!isCopilot) {
      document.querySelectorAll("[data-cred]").forEach((el) => {
        let v = el.value.trim();
        if (el.dataset.cred === "postOnlyMaker") v = v.toLowerCase() === "true";
        if (v !== "") creds[el.dataset.cred] = v;
      });
    }
    const symbols = document.getElementById("acc-symbols").value.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
    const firmKey = document.getElementById("acc-firm-key").value;
    const firmCustom = document.getElementById("acc-firm-custom").value.trim();
    const newsBuf = Number(document.getElementById("acc-news-buf").value || 5);
    try {
      const res = await api("/api/prop/accounts", {
        method: "POST",
        body: JSON.stringify({
          label: document.getElementById("acc-label").value.trim(),
          firmKey,
          firmName: firmCustom || undefined,
          approach: document.getElementById("acc-approach").value,
          environment: document.getElementById("acc-env").value,
          executionMode: isCopilot ? "manual_copilot" : "auto_live",
          riskProfile: {
            startingBalance: Number(document.getElementById("acc-balance").value),
            dailyLossSafetyCushionPct: Number(document.getElementById("acc-daily-cushion").value),
            maxDrawdownType: document.getElementById("acc-dd-type").value,
            newsBufferMinutesBefore: newsBuf,
            newsBufferMinutesAfter: newsBuf,
            maxQtyPerOrder: Number(document.getElementById("acc-max-qty").value),
            defaultRiskPctPerTrade: Number(document.getElementById("acc-risk-pct").value),
            allowedSymbols: symbols,
          },
          credentials: creds,
        }),
      });
      modal.classList.remove("open");
      toast(`Account sealed in ${res.account.executionMode === "manual_copilot" ? "MANUAL CO-PILOT" : "AUTO-LIVE"} mode!`);
      if (!isCopilot && res.hmacSecretGenerated) alert(`Save this HMAC Secret for ${res.accountId} (shown once):\n\n${res.hmacSecretGenerated}`);
      await loadAll();
    } catch (err) { toast("Error: " + err.message); }
  });

  function renderAccounts() {
    const grid = document.getElementById("accounts-grid");
    const simSel = document.getElementById("sim-account");
    const rtSel = document.getElementById("rt-account");
    const cpSel = document.getElementById("cp-test-account");
    const bridgeCards = document.getElementById("bridge-cards");

    if (!state.accounts.length) {
      grid.innerHTML = `<div class="card"><div class="card-title">No Accounts Connected Yet</div><div class="card-sub">Click "+ Connect Account" to choose your Prop Firm &amp; Broker Platform—FlowStateFx will auto-configure Manual Co-Pilot or compliant Auto-Live mode.</div></div>`;
      simSel.innerHTML = rtSel.innerHTML = cpSel.innerHTML = "";
      bridgeCards.innerHTML = `<div class="card"><div class="card-sub">Create an eligible MT5 EA or Local-Device Relay account to download bridge files.</div></div>`;
      return;
    }

    const optsHtml = state.accounts.map((a) => `<option value="${esc(a.accountId)}">${esc(a.label)} (${a.executionMode === "manual_copilot" ? "CO-PILOT" : a.approach.toUpperCase()})</option>`).join("");
    simSel.innerHTML = rtSel.innerHTML = cpSel.innerHTML = optsHtml;

    grid.innerHTML = state.accounts
      .map((a) => {
        const m = a.metrics || {};
        const st = a.runtimeState || {};
        const pol = a.firmPolicy || {};
        const isCopilot = a.executionMode === "manual_copilot";
        const locked = st.lockedDaily || st.lockedHard;
        const pct = Math.max(0, Math.min(100, Number(m.dailyHeadroomPct ?? 100)));
        const barCls = pct <= 25 ? "danger" : pct <= 55 ? "warn" : "";
        const attested = Boolean(a.complianceAttested && a.complianceAttested.attested);
        return `<div class="card ${locked ? "locked" : ""} ${isCopilot ? "copilot-card" : ""}">
          <div class="card-head">
            <div><div class="card-title">${esc(a.label)}</div><div class="card-sub">${esc(a.firmName)} · ${esc(a.approach.toUpperCase())} · $${esc((a.riskProfile && a.riskProfile.startingBalance) || 50000)}</div></div>
            <span class="tag ${isCopilot ? "gold" : (a.dryRun ? "sky" : "cyan")}">${isCopilot ? "MANUAL CO-PILOT" : (a.dryRun ? "AUTO DRY-RUN" : "AUTO LIVE")}</span>
          </div>
          <div class="badges">
            <span class="tag">${esc(a.environment)}</span>
            <span class="tag ${a.enabled ? "cyan" : ""}">${a.enabled ? "ENABLED" : "PAUSED"}</span>
            ${pol.hardBlockAutoLive ? `<span class="tag danger">FIRM MANUAL-ONLY</span>` : `<span class="tag ${attested ? "cyan" : "gold"}">${attested ? "COMPLIANCE OK" : "NEEDS ATTESTATION"}</span>`}
            ${locked ? `<span class="tag danger">LOCKED</span>` : ""}
          </div>

          <div class="mode-toggle-row">
            <div>
              <div class="mode-toggle-label">${isCopilot ? "Manual Co-Pilot (Alert-Only)" : "Auto-Live Connector"}</div>
              <div class="mode-toggle-sub">${pol.hardBlockAutoLive ? "Locked ON by firm policy (0 broker API orders)" : "Toggle between Manual Co-Pilot & Auto-Live"}</div>
            </div>
            <label class="switch">
              <input type="checkbox" data-toggle-copilot="${esc(a.accountId)}" ${isCopilot ? "checked" : ""} ${pol.hardBlockAutoLive ? "disabled" : ""} />
              <span class="slider"></span>
            </label>
          </div>

          <div class="dd-meter-wrap">
            <div class="dd-meter-label"><span>Daily Cushion Headroom</span><span>$${esc(m.dailyHeadroomUsd ?? 0)} (${pct}%)</span></div>
            <div class="dd-bar"><div class="dd-fill ${barCls}" style="width:${pct}%"></div></div>
            <div class="dd-meter-label" style="margin-top:5px;"><span>Equity $${esc(m.currentEquity ?? 0)}</span><span>News &plusmn;${esc((a.riskProfile && a.riskProfile.newsBufferMinutesBefore) ?? 3)}m</span></div>
          </div>

          <div class="card-actions">
            <button class="btn btn-sm" data-act="toggle-enable" data-id="${esc(a.accountId)}">${a.enabled ? "Pause" : "Enable"}</button>
            ${!isCopilot ? `<button class="btn btn-sm btn-gold" data-act="toggle-mode" data-id="${esc(a.accountId)}">${a.dryRun ? "Switch Live" : "Switch Dry-Run"}</button>` : ""}
            ${!isCopilot && !attested ? `<button class="btn btn-sm btn-primary" data-act="attest" data-id="${esc(a.accountId)}">Attest Compliance</button>` : ""}
            <button class="btn btn-sm" data-act="test" data-id="${esc(a.accountId)}">Test</button>
            <button class="btn btn-sm btn-danger" data-act="flatten" data-id="${esc(a.accountId)}">Flatten</button>
            <button class="btn btn-sm" data-act="delete" data-id="${esc(a.accountId)}">Delete</button>
          </div>
        </div>`;
      })
      .join("");

    const bridgeAccounts = state.accounts.filter((a) => a.executionMode !== "manual_copilot" && (a.approach === "mt5_ea" || a.executionOriginMode === "local_device_relay"));
    bridgeCards.innerHTML = bridgeAccounts.length
      ? bridgeAccounts
          .map((a) => `<div class="card">
              <div class="card-title">${esc(a.label)}</div>
              <div class="card-sub">ID: <code>${esc(a.accountId)}</code> · Last Heartbeat: ${esc((a.runtimeState && a.runtimeState.lastEquityAt) || "Never")}</div>
              <div class="card-actions">
                ${a.approach === "mt5_ea" ? `<a class="btn btn-primary btn-sm" href="/api/prop/ea/download/${esc(a.accountId)}" style="text-decoration:none;">Download .mq5 EA</a>` : ""}
                ${a.executionOriginMode === "local_device_relay" ? `<a class="btn btn-primary btn-sm" href="/api/prop/relay/download/${esc(a.accountId)}" style="text-decoration:none;">Download Local Relay .js</a>` : ""}
                <button class="btn btn-sm btn-gold" data-act="rotate-secret" data-id="${esc(a.accountId)}">Rotate HMAC Secret</button>
              </div>
            </div>`)
          .join("")
      : `<div class="card"><div class="card-sub">No Auto-Live MT5 EA or Local-Device Relay accounts active. Accounts in Manual Co-Pilot do not require bridge files.</div></div>`;
  }

  // Per-Account Manual Co-Pilot Toggle Switch Listener
  document.addEventListener("change", async (e) => {
    const sw = e.target.closest("[data-toggle-copilot]");
    if (!sw) return;
    const id = sw.dataset.toggleCopilot;
    const nextMode = sw.checked ? "manual_copilot" : "auto_live";
    try {
      await api(`/api/prop/accounts/${id}/toggle`, {
        method: "POST",
        body: JSON.stringify({ executionMode: nextMode, dryRun: nextMode === "auto_live" ? true : false }),
      });
      toast(nextMode === "manual_copilot" ? "Switched to Manual Co-Pilot (Alert-Only · 0 API orders)." : "Switched to Auto-Live (safe DRY-RUN until attested).");
      await loadAll();
    } catch (err) {
      sw.checked = !sw.checked;
      toast("Blocked: " + err.message);
    }
  });

  // Co-Pilot Tickets Renderer & Actions
  async function loadCopilotTickets() {
    const data = await api("/api/prop/copilot/tickets");
    state.tickets = data.tickets || [];
    const badge = document.getElementById("copilot-badge");
    badge.textContent = String(data.pendingCount || 0);
    badge.classList.toggle("show", (data.pendingCount || 0) > 0);

    const grid = document.getElementById("copilot-tickets-grid");
    if (!state.tickets.length) {
      grid.innerHTML = `<div class="card"><div class="card-title">No Manual Co-Pilot Tickets Yet</div><div class="card-sub">When a strategy fires on a Manual Co-Pilot account (or you click Generate Test Ticket above), formatted one-glance tickets appear here and on Telegram.</div></div>`;
      return;
    }
    grid.innerHTML = state.tickets
      .map((t) => {
        const statusCls = t.status === "PENDING" ? "gold" : t.status === "PLACED_MANUAL" ? "cyan" : "";
        return `<div class="card copilot-card">
          <div class="card-head">
            <div><div class="card-title">${esc(t.side)} ${esc(t.symbol)} &middot; Qty ${esc(t.suggestedQty)}</div><div class="card-sub">${esc(t.accountLabel)} (${esc(t.firmName)}) &middot; <code>${esc(t.ticketId)}</code></div></div>
            <span class="tag ${statusCls}">${esc(t.status)}</span>
          </div>
          <div class="badges">
            <span class="tag sky">Entry ${esc(t.entryPrice ?? "MARKET")}</span>
            <span class="tag danger">SL ${esc(t.sl ?? "Manual")}</span>
            <span class="tag cyan">TP ${esc(t.tp ?? "Manual")}</span>
            ${t.rrRatio ? `<span class="tag gold">R:R 1:${esc(t.rrRatio)}</span>` : ""}
          </div>
          <div class="card-sub">Risk ~${esc(t.riskPct)}% ($${esc(t.riskUsd)}) &middot; Strategy: <code>${esc(t.strategyKey)}</code> &middot; 0 API Orders Sent</div>
          <div class="card-actions">
            ${t.status === "PENDING" ? `<button class="btn btn-primary btn-sm" data-cp-act="place" data-id="${esc(t.ticketId)}">Mark Manually Placed</button><button class="btn btn-sm" data-cp-act="skip" data-id="${esc(t.ticketId)}">Skip</button>` : ""}
            ${t.status === "PLACED_MANUAL" ? `<button class="btn btn-gold btn-sm" data-cp-act="close" data-id="${esc(t.ticketId)}">Mark Position Closed</button>` : ""}
          </div>
        </div>`;
      })
      .join("");
  }

  document.getElementById("btn-refresh-copilot").addEventListener("click", loadCopilotTickets);
  document.getElementById("btn-send-cp-test").addEventListener("click", async () => {
    try {
      const res = await api("/api/prop/copilot/tickets/test", {
        method: "POST",
        body: JSON.stringify({
          propAccountId: document.getElementById("cp-test-account").value,
          symbol: document.getElementById("cp-test-symbol").value.trim().toUpperCase(),
          side: document.getElementById("cp-test-side").value,
          price: document.getElementById("cp-test-price").value,
          sl: document.getElementById("cp-test-sl").value,
          tp: document.getElementById("cp-test-tp").value,
        }),
      });
      if (!res.allowed) toast(`Blocked by 9-Gate Shield: ${res.code} — ${res.detail}`);
      else toast(`Co-Pilot Ticket ${res.ticket ? res.ticket.ticketId : ""} created!`);
      await loadCopilotTickets();
    } catch (err) { toast("Co-Pilot Error: " + err.message); }
  });

  document.addEventListener("click", async (e) => {
    const cpBtn = e.target.closest("[data-cp-act]");
    if (cpBtn) {
      const id = cpBtn.dataset.id, act = cpBtn.dataset.cpAct;
      try {
        if (act === "place") {
          const fillPrice = prompt("Optional: enter your manual fill price (leave blank to use signal entry):", "");
          await api(`/api/prop/copilot/tickets/${id}/mark-placed`, { method: "POST", body: JSON.stringify({ fillPrice }) });
          toast("Marked Manually Placed — tracked for G8 Cross-Account Anti-Hedging!");
        } else if (act === "close") {
          await api(`/api/prop/copilot/tickets/${id}/mark-closed`, { method: "POST", body: JSON.stringify({}) });
          toast("Manual position marked closed.");
        } else if (act === "skip") {
          await api(`/api/prop/copilot/tickets/${id}/skip`, { method: "POST", body: JSON.stringify({ reason: "DISMISSED_BY_OPERATOR" }) });
          toast("Ticket skipped.");
        }
        await loadCopilotTickets();
      } catch (err) { toast("Ticket update failed: " + err.message); }
      return;
    }

    const btn = e.target.closest("[data-act]");
    if (!btn) return;
    const id = btn.dataset.id, act = btn.dataset.act;
    const acc = state.accounts.find((a) => a.accountId === id);
    try {
      if (act === "toggle-enable" && acc) {
        await api(`/api/prop/accounts/${id}/toggle`, { method: "POST", body: JSON.stringify({ enabled: !acc.enabled }) });
        toast(acc.enabled ? "Account paused." : "Account enabled.");
      } else if (act === "toggle-mode" && acc) {
        await api(`/api/prop/accounts/${id}/toggle`, { method: "POST", body: JSON.stringify({ dryRun: !acc.dryRun }) });
        toast(acc.dryRun ? "Switched to LIVE execution." : "Switched to DRY-RUN mode.");
      } else if (act === "attest") {
        if (!confirm("Confirm: (1) Single-owner account, (2) Firm permits this connector & origin mode, (3) Reviewed daily DD cushions.")) return;
        await api(`/api/prop/accounts/${id}/attest-compliance`, { method: "POST", body: JSON.stringify({ notes: "Operator attested via Flow Desk" }) });
        toast("Compliance attestation recorded.");
      } else if (act === "test") {
        const r = await api(`/api/prop/accounts/${id}/test-connect`, { method: "POST" });
        toast("Test OK: " + JSON.stringify(r.details || r));
      } else if (act === "flatten") {
        if (!confirm("Dispatch immediate EMERGENCY FLATTEN for this account?")) return;
        const r = await api(`/api/prop/accounts/${id}/flatten`, { method: "POST", body: JSON.stringify({ reason: "MANUAL_DESK_FLATTEN" }) });
        toast(r.note || "Emergency flatten dispatched.");
      } else if (act === "delete") {
        if (!confirm("Delete this account and purge its encrypted vault record?")) return;
        await api(`/api/prop/accounts/${id}`, { method: "DELETE" });
        toast("Account deleted.");
      } else if (act === "rotate-secret") {
        const r = await api(`/api/prop/ea/rotate-secret/${id}`, { method: "POST" });
        alert(`New HMAC Secret for ${id}:\n\n${r.newSecret}`);
      } else if (act === "del-route") {
        await api(`/api/prop/routes/${id}`, { method: "DELETE" });
        toast("Route deleted.");
      }
      await loadAll();
    } catch (err) { toast("Action failed: " + err.message); }
  });

  // News, Routes, Simulator, Audit, Kill Switch
  function renderNews() {
    document.getElementById("news-tbody").innerHTML = state.news
      .map((ev, idx) => `<tr>
          <td><input data-ni="${idx}" data-nk="title" value="${esc(ev.title)}" /></td>
          <td><input data-ni="${idx}" data-nk="currency" value="${esc(ev.currency || "USD")}" style="width:64px;" /></td>
          <td><input data-ni="${idx}" data-nk="scheduledUtc" value="${esc(ev.scheduledUtc)}" /></td>
          <td><input data-ni="${idx}" data-nk="bufferBeforeMin" type="number" value="${esc(ev.bufferBeforeMin ?? 5)}" style="width:58px;" /> / <input data-ni="${idx}" data-nk="bufferAfterMin" type="number" value="${esc(ev.bufferAfterMin ?? 5)}" style="width:58px;" /></td>
          <td><input data-ni="${idx}" data-nk="enabled" type="checkbox" ${ev.enabled !== false ? "checked" : ""} /></td>
          <td><button class="btn btn-sm" type="button" data-del-news="${idx}">X</button></td>
        </tr>`).join("");
  }
  document.getElementById("btn-add-news").addEventListener("click", () => {
    state.news.push({ title: "US High-Impact Release", currency: "USD", impact: "HIGH", scheduledUtc: new Date(Date.now() + 3600000).toISOString(), bufferBeforeMin: 5, bufferAfterMin: 5, enabled: true });
    renderNews();
  });
  document.getElementById("news-tbody").addEventListener("click", (e) => { const b = e.target.closest("[data-del-news]"); if (b) { state.news.splice(Number(b.dataset.delNews), 1); renderNews(); } });
  document.getElementById("btn-save-news").addEventListener("click", async () => {
    document.querySelectorAll("[data-ni]").forEach((el) => { const i = Number(el.dataset.ni), k = el.dataset.nk; if (state.news[i]) state.news[i][k] = el.type === "checkbox" ? el.checked : el.type === "number" ? Number(el.value) : el.value; });
    try { const res = await api("/api/prop/news-calendar", { method: "PUT", body: JSON.stringify({ events: state.news }) }); state.news = res.events; renderNews(); toast("USD News Blackout calendar saved."); } catch (err) { toast("Error: " + err.message); }
  });

  function renderRoutes() {
    document.getElementById("routes-tbody").innerHTML = state.routes.map((r) => {
      const acc = state.accounts.find((a) => a.accountId === r.propAccountId);
      return `<tr><td><code>${esc(r.strategyKey)}</code></td><td>${esc(acc ? acc.label : r.propAccountId)}</td><td><strong>${esc(r.targetSymbol)}</strong></td><td>${esc(r.fixedQty)} / ${esc(r.riskPct || 0.5)}%</td><td><span class="tag cyan">${r.enabled ? "ACTIVE" : "PAUSED"}</span></td><td><button class="btn btn-sm" data-act="del-route" data-id="${esc(r.routeId)}">Remove</button></td></tr>`;
    }).join("");
  }
  document.getElementById("btn-save-route").addEventListener("click", async () => {
    try {
      await api("/api/prop/routes", { method: "POST", body: JSON.stringify({ strategyKey: document.getElementById("rt-strategy").value, propAccountId: document.getElementById("rt-account").value, targetSymbol: document.getElementById("rt-symbol").value.trim().toUpperCase(), fixedQty: Number(document.getElementById("rt-qty").value), riskPct: Number(document.getElementById("rt-risk").value) }) });
      toast("Strategy route bound."); await loadAll();
    } catch (err) { toast("Route error: " + err.message); }
  });

  document.getElementById("btn-run-sim").addEventListener("click", async () => {
    const outEl = document.getElementById("sim-output");
    outEl.textContent = "Running 9-gate risk evaluation...";
    try {
      const res = await api("/api/prop/simulate", { method: "POST", body: JSON.stringify({ propAccountId: document.getElementById("sim-account").value, symbol: document.getElementById("sim-symbol").value.trim().toUpperCase(), side: document.getElementById("sim-side").value, qty: Number(document.getElementById("sim-qty").value), sl: document.getElementById("sim-sl").value || null, tp: document.getElementById("sim-tp").value || null }) });
      outEl.textContent = JSON.stringify(res, null, 2);
    } catch (err) { outEl.textContent = "Simulation error: " + err.message; }
  });

  async function loadAudit() {
    const filter = document.getElementById("audit-filter").value;
    const data = await api(`/api/prop/audit?limit=100${filter ? "&decision=" + encodeURIComponent(filter) : ""}`);
    document.getElementById("audit-tbody").innerHTML = (data.rows || [])
      .map((r) => `<tr><td style="font-family:var(--mono); font-size:11.5px;">${esc((r.ts || "").replace("T", " ").slice(0, 19))}</td><td><code>${esc(r.propAccountId || "-")}</code></td><td><span class="tag ${r.decision === "BLOCKED" || r.decision === "EMERGENCY_FLATTEN" ? "danger" : (r.decision === "COPILOT_ALERT" ? "gold" : "cyan")}">${esc(r.decision)}</span></td><td><code>${esc(r.code || "")}</code></td><td>${esc(r.detail || "")}</td></tr>`).join("");
  }
  document.getElementById("btn-refresh-audit").addEventListener("click", loadAudit);
  document.getElementById("audit-filter").addEventListener("change", loadAudit);

  document.getElementById("btn-kill-switch").addEventListener("click", async () => {
    const next = !state.killActive;
    if (next && !confirm("Activate FlowStateFx Kill Switch and halt all prop/FX/crypto routing?")) return;
    await api("/api/prop/kill-switch", { method: "POST", body: JSON.stringify({ active: next, flattenAll: false }) });
    toast(next ? "Kill Switch ENGAGED." : "Kill Switch DISARMED."); await loadAll();
  });
  document.getElementById("btn-logout").addEventListener("click", async () => { await api("/api/auth/logout", { method: "POST" }); window.location.href = "/landing"; });

  async function loadAll() {
    const [meData, accData, rtData, newsData, riskData] = await Promise.all([
      api("/api/auth/me"), api("/api/prop/accounts"), api("/api/prop/routes"), api("/api/prop/news-calendar"), api("/api/prop/risk/status"),
    ]);
    state.me = meData.user;
    state.webhookPresets = meData.webhookPresets || {};
    state.firmCatalog = meData.firmCatalog || [];
    state.accounts = accData.accounts || [];
    state.routes = rtData.routes || [];
    state.news = newsData.events || [];
    state.killActive = Boolean(riskData.globalKillSwitch || riskData.userKillSwitch);

    const firmSel = document.getElementById("acc-firm-key");
    if (!firmSel.options.length && state.firmCatalog.length) {
      firmSel.innerHTML = state.firmCatalog.map((f) => `<option value="${esc(f.key)}">${esc(f.label)}</option>`).join("");
    }
    if (state.me && state.me.role === "admin") document.getElementById("link-overview").style.display = "inline-flex";

    const newsPill = document.getElementById("pill-news");
    if (newsData.activeBlackout && newsData.activeBlackout.active) { newsPill.className = "pill danger"; newsPill.textContent = `USD NEWS BLACKOUT: ${newsData.activeBlackout.event.title}`; }
    else { newsPill.className = "pill ok"; newsPill.textContent = "USD NEWS: CLEAR"; }

    const killPill = document.getElementById("pill-kill");
    killPill.className = state.killActive ? "pill danger" : "pill ok";
    killPill.textContent = state.killActive ? "KILL SWITCH ENGAGED" : "DESK: ARMED";

    const badge = document.getElementById("copilot-badge");
    const pendingCnt = accData.pendingCopilotCount || 0;
    badge.textContent = String(pendingCnt);
    badge.classList.toggle("show", pendingCnt > 0);

    renderAccounts();
    renderRoutes();
    renderNews();
    await loadCopilotTickets();
  }
  loadAll().catch((err) => toast("Init failed: " + err.message));
})();
