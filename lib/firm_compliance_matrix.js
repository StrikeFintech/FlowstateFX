"use strict";

const FIRM_CATALOG = [
  { key: "fundednext", label: "FundedNext", category: "forex_prop", defaultApproaches: ["mt5_ea", "ctrader", "webhook"] },
  { key: "apex", label: "Apex Trader Funding", category: "futures_prop", defaultApproaches: ["tradovate"] },
  { key: "topstepx", label: "TopstepX (ProjectX)", category: "futures_prop", defaultApproaches: ["projectx"] },
  { key: "fundingpips", label: "FundingPips", category: "forex_prop", defaultApproaches: ["mt5_ea", "ctrader", "webhook"] },
  { key: "ftmo", label: "FTMO", category: "forex_prop", defaultApproaches: ["mt5_ea", "ctrader"] },
  { key: "the5ers", label: "The5ers", category: "forex_prop", defaultApproaches: ["mt5_ea"] },
  { key: "alpha_capital", label: "Alpha Capital Group", category: "forex_prop", defaultApproaches: ["mt5_ea", "ctrader", "webhook"] },
  { key: "e8_markets", label: "E8 Markets / E8 Futures", category: "forex_prop", defaultApproaches: ["mt5_ea", "projectx", "webhook"] },
  { key: "maven", label: "Maven Trading", category: "forex_prop", defaultApproaches: ["mt5_ea", "ctrader", "webhook"] },
  { key: "take_profit_trader", label: "Take Profit Trader", category: "futures_prop", defaultApproaches: ["tradovate"] },
  { key: "personal_fx", label: "Personal Retail FX / Futures Broker", category: "personal_fx", defaultApproaches: ["ctrader", "tradovate", "mt5_ea", "mt5_cloud", "webhook"] },
  { key: "delta_india", label: "Delta Exchange India (Crypto)", category: "crypto", defaultApproaches: ["delta_crypto"] },
  { key: "binance", label: "Binance Spot / Futures (Crypto)", category: "crypto", defaultApproaches: ["binance_crypto"] },
  { key: "custom_firm", label: "Other / Custom Prop Firm", category: "forex_prop", defaultApproaches: ["mt5_ea", "ctrader", "tradovate", "projectx", "mt5_cloud", "webhook"] },
];

function inferFirmKey(firmKey, firmName = "") {
  const k = String(firmKey || "").trim().toLowerCase();
  if (FIRM_CATALOG.some((f) => f.key === k)) return k;
  const n = String(firmName || "").toLowerCase();
  if (n.includes("fundednext") || n.includes("funded next")) return "fundednext";
  if (n.includes("apex")) return "apex";
  if (n.includes("topstep")) return "topstepx";
  if (n.includes("fundingpips") || n.includes("funding pips")) return "fundingpips";
  if (n.includes("ftmo")) return "ftmo";
  if (n.includes("5ers") || n.includes("five")) return "the5ers";
  if (n.includes("alpha capital") || n.includes("alphacapital")) return "alpha_capital";
  if (n.includes("e8")) return "e8_markets";
  if (n.includes("maven")) return "maven";
  if (n.includes("take profit") || n.includes("tpt")) return "take_profit_trader";
  if (n.includes("delta")) return "delta_india";
  if (n.includes("binance")) return "binance";
  if (n.includes("personal") || n.includes("ic markets") || n.includes("pepperstone") || n.includes("exness")) return "personal_fx";
  return "custom_firm";
}

/**
 * Resolves exact execution mode, compliance guards, and recommended defaults
 * dynamically from Firm + Broker Platform (approach) + Environment + Account Size.
 */
function resolveFirmPolicy({ firmKey, firmName = "", approach = "mt5_ea", environment = "demo", startingBalance = 50000 } = {}) {
  const key = inferFirmKey(firmKey, firmName);
  const catalogEntry = FIRM_CATALOG.find((f) => f.key === key) || FIRM_CATALOG[FIRM_CATALOG.length - 1];
  const bal = Number(startingBalance || 50000);
  const app = String(approach || "mt5_ea").toLowerCase();
  const env = String(environment || "demo").toLowerCase();

  const base = {
    firmKey: key,
    firmLabel: catalogEntry.label,
    approach: app,
    environment: env,
    startingBalance: bal,
    recommendedExecutionMode: "manual_copilot", // "manual_copilot" | "auto_live"
    autoLivePermitted: false,
    hardBlockAutoLive: false,
    recommendedOriginMode: app === "mt5_ea" ? "personal_ea_poll" : app === "projectx" ? "local_device_relay" : "vps_direct",
    recommendedNewsBufferMin: 5,
    recommendedDailyCushionPct: 3.5,
    recommendedMaxDdType: "trailing_eod",
    recommendedDistinctStrategyOnly: false,
    recommendedDayResetUtc: "22:00",
    severity: "info", // "ok" | "info" | "warn" | "locked"
    badge: "MANUAL CO-PILOT RECOMMENDED",
    policySummary: "",
    rulesChecklist: [],
  };

  // 1. FundedNext
  if (key === "fundednext") {
    base.recommendedDistinctStrategyOnly = true;
    base.recommendedMaxDdType = "static";
    if (app === "ctrader" || app === "webhook") {
      return {
        ...base,
        recommendedExecutionMode: "manual_copilot",
        autoLivePermitted: false,
        hardBlockAutoLive: true,
        recommendedOriginMode: "read_only_analytics",
        severity: "locked",
        badge: "MANUAL CO-PILOT ONLY (CTRADER/MATCH-TRADER)",
        policySummary: "FundedNext prohibits automated bots and EAs on cTrader and Match-Trader regardless of account size. FlowStateFx locks this account to Manual Co-Pilot (Alert-Only) so you place clicks manually.",
        rulesChecklist: [
          "Zero automated API/EA order submission on FundedNext cTrader or Match-Trader.",
          "Receive formatted Telegram trade tickets and enter manually in cTrader/Match-Trader.",
          "Hold trades > 30 seconds and keep daily server messages well under 2,000/day.",
        ],
      };
    }
    if ((app === "mt5_ea" || app === "mt5_cloud") && bal >= 50000) {
      return {
        ...base,
        recommendedExecutionMode: "manual_copilot",
        autoLivePermitted: false,
        hardBlockAutoLive: true,
        recommendedOriginMode: "read_only_analytics",
        severity: "locked",
        badge: "MANUAL CO-PILOT ONLY (ACCOUNT >= $50K)",
        policySummary: "FundedNext restricts MT5 EAs strictly to accounts below $50,000. Accounts of $50,000+ must be traded manually in both Challenge and Funded stages—Auto-Live is locked.",
        rulesChecklist: [
          "MT5 EAs are only allowed on FundedNext accounts strictly under $50,000.",
          "Use Manual Co-Pilot alerts to place entries manually in MT5 Desktop/Mobile.",
          "To enable MT5 EA automation, select an account size below $50,000 (e.g., $6k/$15k/$25k).",
        ],
      };
    }
    if (app === "mt5_ea" && bal < 50000) {
      return {
        ...base,
        recommendedExecutionMode: "auto_live",
        autoLivePermitted: true,
        hardBlockAutoLive: false,
        recommendedOriginMode: "personal_ea_poll",
        severity: "ok",
        badge: "PERSONAL-IP MT5 EA ELIGIBLE (<$50K)",
        policySummary: "FundedNext permits custom self-owned MT5 EAs on accounts under $50,000 with a distinct strategy per account. You can toggle freely between Manual Co-Pilot and Auto-Live.",
        rulesChecklist: [
          "Run FlowStateFx_MT5Bridge_v1.mq5 on your personal PC IP with distinct strategy settings.",
          "Avoid identical trade mirroring across accounts; respect the $300k aggregate EA strategy cap.",
          "Maintain hold duration > 30s and confirm EA add-on eligibility on your specific Stellar tier.",
        ],
      };
    }
    return {
      ...base,
      recommendedExecutionMode: "manual_copilot",
      autoLivePermitted: true,
      hardBlockAutoLive: false,
      severity: "warn",
      badge: "CO-PILOT DEFAULT (CLOUD MT5 CAUTION)",
      policySummary: "Cloud MT5 uses shared server IPs. Prefer Self-Hosted Personal-IP MT5 EA (<$50k) or stay in Manual Co-Pilot unless FundedNext confirms cloud hosting in writing.",
      rulesChecklist: ["Confirm written approval for cloud MT5 hosting before toggling Auto-Live."],
    };
  }

  // 2. Apex Trader Funding
  if (key === "apex") {
    return {
      ...base,
      recommendedExecutionMode: "manual_copilot",
      autoLivePermitted: false,
      hardBlockAutoLive: true,
      recommendedOriginMode: "read_only_analytics",
      recommendedMaxDdType: "trailing_intraday",
      recommendedNewsBufferMin: 3,
      severity: "locked",
      badge: "MANUAL CO-PILOT ONLY (APEX NO-BOT RULE)",
      policySummary: "Apex prohibits automated bots, scripts, and webhooks that place/modify/cancel orders without real-time human action—while explicitly permitting non-executing alert tools and manually placed native SL/TP brackets.",
      rulesChecklist: [
        "FlowStateFx runs in Manual Co-Pilot (Alert-Only) mode with zero API order transmission.",
        "Enter orders manually in Tradovate/Rithmic with native SL/TP brackets (max 5:1 SL:TP ratio).",
        "Flatten all positions before 4:59 PM ET and observe Apex's 30% negative PnL (MAE) rule.",
      ],
    };
  }

  // 3. TopstepX (ProjectX)
  if (key === "topstepx") {
    base.recommendedMaxDdType = "trailing_eod";
    if (env === "funded" || env === "live") {
      return {
        ...base,
        recommendedExecutionMode: "manual_copilot",
        autoLivePermitted: false,
        hardBlockAutoLive: true,
        recommendedOriginMode: "read_only_analytics",
        severity: "locked",
        badge: "MANUAL CO-PILOT ONLY (LIVE FUNDED LFA)",
        policySummary: "Topstep prohibits ProjectX API trading on Live Funded Accounts (LFA). FlowStateFx automatically switches to Manual Co-Pilot (Alert-Only) so you trade manually in TopstepX.",
        rulesChecklist: [
          "ProjectX Gateway API is unavailable on Topstep Live Funded Accounts.",
          "Use FlowStateFx Telegram tickets & read-only telemetry, placing clicks manually in TopstepX.",
        ],
      };
    }
    return {
      ...base,
      recommendedExecutionMode: "manual_copilot",
      autoLivePermitted: true,
      hardBlockAutoLive: false,
      recommendedOriginMode: "local_device_relay",
      severity: "warn",
      badge: "CO-PILOT OR PERSONAL-PC LOCAL RELAY",
      policySummary: "Topstep permits custom ProjectX bots on Practice/Combine/Express strictly from a personal device (VPS/VPN order triggers and relays are banned). VPS stays read-only analytics; run Local Relay only on your home PC or keep Manual Co-Pilot ON.",
      rulesChecklist: [
        "Never route order triggers from Oracle VPS/VPN to TopstepX.",
        "Use Manual Co-Pilot (default) OR execute directly from your home PC via ProjectX.",
        "Disarm API execution immediately when promoted to a Live Funded Account.",
      ],
    };
  }

  // 4. FundingPips
  if (key === "fundingpips") {
    base.recommendedNewsBufferMin = 6; // Covers +/-5m Master rule (bump to 11m for Zero)
    base.recommendedMaxDdType = "static";
    if (app === "mt5_ea") {
      return {
        ...base,
        recommendedExecutionMode: "auto_live",
        autoLivePermitted: true,
        hardBlockAutoLive: false,
        recommendedOriginMode: "personal_ea_poll",
        severity: "ok",
        badge: "PERSONAL-IP MT5 EA ELIGIBLE (±6m NEWS)",
        policySummary: "FundingPips permits custom self-owned MT5 EAs from your personal residential IP (avoid shared VPN/VPS IPs). News buffer auto-set to ±6 min (increase to ±11 min for Zero accounts).",
        rulesChecklist: [
          "Use Approach 3 (Personal-IP MT5 EA) on your home computer—never shared VPS IPs.",
          "Keep ±5 min (Master) or ±10 min (Zero) USD news blackout windows enabled.",
          "Toggle Manual Co-Pilot ON anytime you want hands-on review before entry.",
        ],
      };
    }
    return {
      ...base,
      recommendedExecutionMode: "manual_copilot",
      autoLivePermitted: true,
      hardBlockAutoLive: false,
      recommendedOriginMode: "read_only_analytics",
      severity: "warn",
      badge: "MANUAL CO-PILOT RECOMMENDED",
      policySummary: "For FundingPips on cTrader/Cloud MT5/Webhooks, FlowStateFx defaults to Manual Co-Pilot to avoid shared-IP or platform automation flags unless confirmed in writing.",
      rulesChecklist: ["Keep Manual Co-Pilot enabled or switch to Approach 3 Personal-IP MT5 EA."],
    };
  }

  // 5. Alpha Capital Group
  if (key === "alpha_capital") {
    return {
      ...base,
      recommendedExecutionMode: "manual_copilot",
      autoLivePermitted: false,
      hardBlockAutoLive: true,
      recommendedOriginMode: "read_only_analytics",
      recommendedNewsBufferMin: 6,
      recommendedMaxDdType: "static",
      severity: "locked",
      badge: "MANUAL CO-PILOT ONLY (ALPHA CAPITAL)",
      policySummary: "Alpha Capital allows manual trading and risk/trade managers rather than full automated EAs, plus enforces ±5 min news restrictions and >2 min average hold duration. Locked to Manual Co-Pilot.",
      rulesChecklist: [
        "Execute manually in MT5/cTrader using FlowStateFx Co-Pilot trade tickets.",
        "Keep average trade duration > 2 minutes and respect ±5 min high-impact news blackouts.",
      ],
    };
  }

  // 6. Maven Trading
  if (key === "maven") {
    return {
      ...base,
      recommendedExecutionMode: "manual_copilot",
      autoLivePermitted: false,
      hardBlockAutoLive: true,
      recommendedOriginMode: "read_only_analytics",
      severity: "locked",
      badge: "MANUAL CO-PILOT ONLY (NO EAs ALLOWED)",
      policySummary: "Maven Trading prohibits automated EAs and bots. FlowStateFx locks this profile to Manual Co-Pilot (Alert-Only) mode.",
      rulesChecklist: ["Place all entries manually in the broker terminal from FlowStateFx Telegram alerts."],
    };
  }

  // 7. FTMO, The5ers, E8 Markets
  if (key === "ftmo" || key === "the5ers" || key === "e8_markets") {
    base.recommendedMaxDdType = "static";
    base.recommendedNewsBufferMin = 5;
    if (app === "mt5_ea") {
      return {
        ...base,
        recommendedExecutionMode: "auto_live",
        autoLivePermitted: true,
        hardBlockAutoLive: false,
        recommendedOriginMode: "personal_ea_poll",
        severity: "ok",
        badge: "CUSTOM MT5 EA PERMITTED (TOGGLE READY)",
        policySummary: `${catalogEntry.label} permits self-owned custom MQL5 EAs when you own the strategy (no shared commercial bots or HFT). Toggle seamlessly between Auto-Live and Manual Co-Pilot.`,
        rulesChecklist: [
          "Use self-owned FlowStateFx_MT5Bridge_v1.mq5 on your personal IP.",
          "Never mirror identical signals across multiple unrelated users.",
          "Respect program-specific news trading windows (default ±5 min active).",
        ],
      };
    }
    return {
      ...base,
      recommendedExecutionMode: "manual_copilot",
      autoLivePermitted: true,
      hardBlockAutoLive: false,
      severity: "info",
      badge: "CO-PILOT DEFAULT (TOGGLEABLE)",
      policySummary: `${catalogEntry.label} on ${app.toUpperCase()} starts safely in Manual Co-Pilot. You may toggle Auto-Live once you confirm API/bridge eligibility for your specific account tier.`,
      rulesChecklist: ["Verify platform-specific automation eligibility with support before switching to Auto-Live."],
    };
  }

  // 8. Take Profit Trader
  if (key === "take_profit_trader") {
    return {
      ...base,
      recommendedExecutionMode: "manual_copilot",
      autoLivePermitted: true,
      hardBlockAutoLive: false,
      recommendedMaxDdType: "trailing_eod",
      recommendedNewsBufferMin: 3,
      severity: "info",
      badge: "CO-PILOT DEFAULT (FUTURES EOD)",
      policySummary: "Take Profit Trader defaults to Manual Co-Pilot with EOD trailing floor tracking. Toggle Auto-Live only after confirming automated order rules for your Test/PRO tier.",
      rulesChecklist: ["Respect EOD/Intraday PRO drawdown rules and close before daily CME settlement."],
    };
  }

  // 9. Personal Retail FX/Futures & Direct Crypto (Delta India / Binance)
  if (key === "personal_fx" || key === "delta_india" || key === "binance" || app === "delta_crypto" || app === "binance_crypto") {
    const isCrypto = key === "delta_india" || key === "binance" || app === "delta_crypto" || app === "binance_crypto";
    return {
      ...base,
      recommendedExecutionMode: "auto_live",
      autoLivePermitted: true,
      hardBlockAutoLive: false,
      recommendedOriginMode: app === "mt5_ea" ? "personal_ea_poll" : "vps_direct",
      recommendedNewsBufferMin: isCrypto ? 0 : 2,
      recommendedDayResetUtc: isCrypto ? "00:00" : "22:00",
      severity: "ok",
      badge: isCrypto ? "24/7 FULL AUTO-LIVE READY" : "RETAIL BROKER AUTO-LIVE READY",
      policySummary: isCrypto
        ? "Direct crypto exchange APIs encourage full 24/7 automation with zero prop-firm restrictions. Toggle Manual Co-Pilot anytime if you want manual confirmation."
        : "Personal retail brokerages permit full API/EA automation from your VPS or personal PC. You can toggle between Auto-Live and Manual Co-Pilot freely.",
      rulesChecklist: [
        isCrypto ? "Delta supports post_only Maker entries; SL & Flatten always force instant Market orders." : "Ensure symbol whitelist & max lot cap match your retail account leverage.",
      ],
    };
  }

  // 10. Custom / Unknown Prop Firm -> Safe Default to Manual Co-Pilot
  return {
    ...base,
    recommendedExecutionMode: "manual_copilot",
    autoLivePermitted: true,
    hardBlockAutoLive: false,
    severity: "info",
    badge: "CO-PILOT SAFE DEFAULT",
    policySummary: "Custom prop firm defaults to Manual Co-Pilot (Alert-Only) so no accidental API orders fire. Toggle to Auto-Live only after confirming written EA/API permission from your firm.",
    rulesChecklist: ["Confirm written firm permission before switching from Manual Co-Pilot to Auto-Live."],
  };
}

module.exports = {
  FIRM_CATALOG,
  inferFirmKey,
  resolveFirmPolicy,
};
