# FlowStateFx v1.0.1 — Firm-Aware Manual Co-Pilot & Multi-Market Execution Hub

Upgrades v1.0.0 with:
- **Firm + Broker Platform Policy Auto-Selector (`lib/firm_compliance_matrix.js`):** Automatically selects `Manual Co-Pilot (Alert-Only)` vs `Auto-Live` based on Prop Firm, Broker Platform, Account Size, and Account Stage (e.g., Apex Trader Funding, FundedNext cTrader / ≥$50k MT5, TopstepX Live Funded, Alpha Capital, and Maven Trading auto-lock to Manual Co-Pilot; FundedNext <$50k MT5 EA, FTMO/FundingPips MT5 EA, Personal FX, Delta India & Binance allow toggling freely).
- **Per-Account Mode Toggle & Manual Co-Pilot Workspace (`lib/copilot_store.js`):** One-click toggle on every account card, Risk-% lot sizing, formatted `[FlowStateFx CO-PILOT]` Telegram trade tickets (0 automated broker API orders), and **"Mark Manually Placed"** tracking that feeds directly into Gate 8 Cross-Account Anti-Hedging.
