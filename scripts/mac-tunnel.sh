#!/usr/bin/env bash
# MAC TUNNEL — production'ning tashqi so'rovlari (MIB, sud, hippo, …) SHU MAC internetidan chiqadi.
#
#   server: cabinet-proxy ──▶ 127.0.0.1:3130 ══ssh -R══▶ Mac: proxy.js ──▶ internet
#
# Mac'da ishlatiladi:
#   ./scripts/mac-tunnel.sh start     fonda yoqadi (login'da o'zi ishga tushadi, uzilsa o'zi ulanadi)
#   ./scripts/mac-tunnel.sh stop      o'chiradi va olib tashlaydi
#   ./scripts/mac-tunnel.sh status    server → Mac → internet yo'li ishlayaptimi
#   ./scripts/mac-tunnel.sh logs      jonli log
#   ./scripts/mac-tunnel.sh run       shu oynada ishlatadi (Ctrl+C — to'xtaydi)
#
# Serverda kalit: .env.production → MAC_TUNNEL=true | false. Mac uxlab qolsa tunnel uziladi (zaryadda
# turganda uxlamaydi; qopqog'ini yopmang).
set -euo pipefail

SSH_HOST="${TUNNEL_SSH_HOST:-docsystem-prod}"   # ~/.ssh/config dagi alias
PORT="${TUNNEL_PORT:-3130}"                      # ikkala tomonda ham faqat 127.0.0.1
LABEL="uz.docsystem.mac-tunnel"
HOME_DIR="$HOME/.docsystem-tunnel"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$HOME_DIR/tunnel.log"
SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=3)

say() { printf '%s %s\n' "$(date '+%F %T')" "$*"; }
die() { echo "✗ $*" >&2; exit 1; }

remote_alive() { # server tomondan: 3130 orqali internetga chiqib bo'ladimi (kim ochgan bo'lsa ham)
  ssh "${SSH_OPTS[@]}" "$SSH_HOST" "curl -sk -o /dev/null -m 15 -x http://127.0.0.1:$PORT https://billing.sud.uz/" 2>/dev/null
}

run() {
  local node proxy ssh_pid='' proxy_pid='' wait_s=5 started
  node="${NODE_BIN:-$(command -v node || true)}"
  [ -x "$node" ] || die "node topilmadi"
  proxy="$SELF_DIR/proxy.js"; [ -f "$proxy" ] || proxy="$SELF_DIR/../docker/cabinet-proxy/proxy.js"
  trap 'kill $ssh_pid $proxy_pid 2>/dev/null || true' EXIT
  trap 'exit 0' INT TERM

  # MAC_TUNNEL/UPSTREAM_PROXY muhitdan o'tib qolsa proxy o'ziga o'zi ulanib qolardi — ataylab bo'sh.
  MAC_TUNNEL='' UPSTREAM_PROXY='' ALLOW_ANY=1 BIND=127.0.0.1 PORT="$PORT" "$node" "$proxy" &
  proxy_pid=$!
  sleep 1
  kill -0 "$proxy_pid" 2>/dev/null || die "proxy ishga tushmadi — 127.0.0.1:$PORT band bo'lishi mumkin"
  # Zaryadda turganda Mac o'zi uxlab qolmasin (shu skript tugaguncha).
  command -v caffeinate >/dev/null && caffeinate -s -w $$ &

  while kill -0 "$proxy_pid" 2>/dev/null; do
    say "→ $SSH_HOST ga ulanmoqda…"
    started=$SECONDS
    ssh -N "${SSH_OPTS[@]}" -o ExitOnForwardFailure=yes -R "127.0.0.1:$PORT:127.0.0.1:$PORT" "$SSH_HOST" &
    ssh_pid=$!
    wait "$ssh_pid" || true
    if [ $((SECONDS - started)) -gt 60 ]; then
      wait_s=5
    elif remote_alive; then
      say "! serverda $PORT ni boshqa ISHLAB TURGAN tunnel egallagan — kutiladi"
    else
      # Mac uxlab/tarmoq almashib uzilganda serverda eski, o'lik ssh sessiyasi portni ushlab qoladi.
      # Faqat port javob bermaganda va faqat o'zimizning foydalanuvchi sessiyasi yopiladi.
      ssh "${SSH_OPTS[@]}" "$SSH_HOST" "fuser -k $PORT/tcp" >/dev/null 2>&1 && say "→ serverdagi eski o'lik tunnel yopildi" || true
    fi
    say "✗ uzildi — ${wait_s}s dan keyin qayta ulanadi"
    sleep "$wait_s" & wait $! || true
    wait_s=$((wait_s * 2 > 60 ? 60 : wait_s * 2))
  done
  die "proxy to'xtab qoldi"
}

start() {
  [ "$(uname)" = Darwin ] || die "bu buyruq Mac'da ishlatiladi"
  local node; node="$(command -v node || true)"; [ -x "$node" ] || die "node topilmadi"
  ssh "${SSH_OPTS[@]}" "$SSH_HOST" true || die "ssh $SSH_HOST ishlamadi (parolsiz kalit kerak)"
  # launchd ~/Desktop ichidagi faylni o'qiy olmaydi (macOS himoyasi) — nusxa olinadi.
  mkdir -p "$HOME_DIR" "$(dirname "$PLIST")"
  cp "$SELF_DIR/mac-tunnel.sh" "$HOME_DIR/mac-tunnel.sh"
  cp "$SELF_DIR/../docker/cabinet-proxy/proxy.js" "$HOME_DIR/proxy.js"
  cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array>
    <string>/bin/bash</string><string>$HOME_DIR/mac-tunnel.sh</string><string>run</string>
  </array>
  <key>EnvironmentVariables</key><dict>
    <key>NODE_BIN</key><string>$node</string>
    <key>TUNNEL_SSH_HOST</key><string>$SSH_HOST</string>
    <key>TUNNEL_PORT</key><string>$PORT</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict></plist>
PL
  : > "$LOG"
  launchctl bootout "gui/$UID/$LABEL" 2>/dev/null && sleep 2 || true
  launchctl bootstrap "gui/$UID" "$PLIST"
  echo "✓ yoqildi, tekshirilmoqda…"
  sleep 6
  status
}

stop() {
  launchctl bootout "gui/$UID/$LABEL" 2>/dev/null || true
  rm -f "$PLIST"
  echo "✓ tunnel o'chirildi. Serverda MAC_TUNNEL=true qolsa tashqi so'rovlar xato beradi — false qiling."
}

status() {
  local ok=0 u code
  launchctl print "gui/$UID/$LABEL" >/dev/null 2>&1 && echo "✓ Mac'da fon xizmati yoqilgan" || echo "✗ Mac'da fon xizmati yo'q (start)"
  for u in https://mib.uz/ https://billing.sud.uz/; do
    code="$(ssh "${SSH_OPTS[@]}" "$SSH_HOST" "curl -sk -o /dev/null -m 20 -w '%{http_code}' -x http://127.0.0.1:$PORT $u" 2>/dev/null || true)"
    if [ -n "$code" ] && [ "$code" != 000 ]; then echo "✓ server → Mac → $u (HTTP $code)"; else echo "✗ server → Mac → $u — o'tmadi"; ok=1; fi
  done
  return $ok
}

case "${1:-}" in
  start) start ;;
  stop) stop ;;
  status) status ;;
  logs) tail -n 50 -f "$LOG" ;;
  run) run ;;
  *) sed -n '2,14p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 1 ;;
esac
