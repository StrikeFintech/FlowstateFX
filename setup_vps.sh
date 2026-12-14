#!/usr/bin/env bash
# FlowStateFx v1.0.1 — Standalone Ubuntu 24.04 VPS Setup & Upgrade Runner
set -euo pipefail
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$APP_DIR"
DOMAIN=""; APP_PORT="4500"; NO_CADDY=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --domain) DOMAIN="${2:-}"; shift 2 ;;
    --port) APP_PORT="${2:-4500}"; shift 2 ;;
    --no-caddy) NO_CADDY=1; shift ;;
    *) shift ;;
  esac
done
SUDO=""; [[ "${EUID:-$(id -u)}" -ne 0 ]] && command -v sudo >/dev/null 2>&1 && SUDO="sudo"
log() { echo "[FlowStateFx v1.0.1] $*"; }
ok()  { echo "  [OK] $*"; }

if [[ ! -f /swapfile ]] && [[ -n "$SUDO" || "${EUID:-0}" -eq 0 ]]; then
  log "Provisioning 4GB /swapfile..."
  $SUDO fallocate -l 4G /swapfile || $SUDO dd if=/dev/zero of=/swapfile bs=1M count=4096
  $SUDO chmod 600 /swapfile && $SUDO mkswap /swapfile && ($SUDO swapon /swapfile || true)
  grep -q '/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' | $SUDO tee -a /etc/fstab >/dev/null
  ok "4GB swap ready"
fi

if ! command -v node >/dev/null 2>&1; then
  log "Installing Node.js 22 LTS..."
  curl -fsSL https://deb.nodesource.com/setup_22.x | $SUDO -E bash -
  $SUDO apt-get install -y nodejs unzip
fi
command -v pm2 >/dev/null 2>&1 || $SUDO npm install -g pm2

mkdir -p "$APP_DIR/data" "$APP_DIR/logs"
chmod 700 "$APP_DIR/data"

if [[ ! -f "$APP_DIR/.env" ]]; then
  SESSION_SEC="$(node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))')"
  VAULT_SEC="$(node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))')"
  INTERNAL_SEC="$(node -e 'console.log(require("crypto").randomBytes(24).toString("hex"))')"
  cat > "$APP_DIR/.env" <<EOF
NODE_ENV=production
PORT=$APP_PORT
FSFX_SESSION_SECRET=$SESSION_SEC
FSFX_VAULT_KEY=$VAULT_SEC
FSFX_INTERNAL_SECRET=$INTERNAL_SEC
FSFX_ADMIN_USER=admin
FSFX_ADMIN_PASSWORD=ChangeMe!FlowStateFx2026
FSFX_DISABLE_TOTP=false
FSFX_TELEGRAM_BOT_TOKEN=
FSFX_TELEGRAM_CHAT_ID=
EOF
  chmod 600 "$APP_DIR/.env"
  ok "Created chmod 600 .env"
fi

npm install --omit=dev
find "$APP_DIR" -maxdepth 3 -name "*.js" ! -path "*/node_modules/*" -print0 | xargs -0 -n1 node --check
ok "All JS files passed node --check"
node --test "$APP_DIR/tests/flowstatefx.test.js"
ok "All 11 FlowStateFx v1.0.1 unit & compliance tests passed"

if [[ "$NO_CADDY" -eq 0 && -n "$DOMAIN" ]]; then
  if ! command -v caddy >/dev/null 2>&1; then
    $SUDO apt-get update -y && $SUDO apt-get install -y debian-keyring debian-archive-keyring apt-transport-https curl
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | $SUDO gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | $SUDO tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
    $SUDO apt-get update -y && $SUDO apt-get install -y caddy
  fi
  printf '# Managed by FlowStateFx setup_vps.sh\n%s {\n\tencode zstd gzip\n\treverse_proxy 127.0.0.1:%s\n}\n' "$DOMAIN" "$APP_PORT" | $SUDO tee /etc/caddy/Caddyfile >/dev/null
  $SUDO systemctl enable caddy || true
  $SUDO systemctl reload caddy || $SUDO systemctl restart caddy
  ok "Caddy HTTPS live for https://$DOMAIN -> 127.0.0.1:$APP_PORT"
fi

set -a; source "$APP_DIR/.env"; set +a
pm2 startOrReload "$APP_DIR/deploy/ecosystem.config.cjs" --update-env
pm2 save
ok "FlowStateFx v1.0.1 running on 127.0.0.1:$APP_PORT"
