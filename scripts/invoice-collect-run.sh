#!/usr/bin/env bash
# ============================================================
# Invoice ma'lumotlarini prodda yig'ish va macga yuborish.
#
# PRODDA ISHLATISH:
#   ssh docsystem-prod
#   cd ~/docsystem
#   bash scripts/invoice-collect-run.sh
#
# MACDAN (fon rejimida prodda ishlatish + yuborish):
#   ssh docsystem-prod 'cd ~/docsystem && bash scripts/invoice-collect-run.sh' &
#   # yoki macda:
#   bash scripts/invoice-collect-run.sh --from-mac
#
# --from-mac rejimida: script prodda fonda ishlatiladi, keyin zip macga scp qilinadi.
# ============================================================

set -euo pipefail

PROD_HOST="docsystem-prod"
PROD_DIR="~/docsystem"
OUT_SUBDIR="exports/invoice-collect"
LOG="${PROD_DIR}/${OUT_SUBDIR}/run.log"
DATE=$(date +%Y-%m-%d)
ZIP_NAME="invoices_${DATE}.zip"
MAC_DEST="${HOME}/Desktop/invoice-collect-${DATE}"

FROM_MAC=false
[[ "${1:-}" == "--from-mac" ]] && FROM_MAC=true

# ── Mac rejimida: prodda fonda ishlatadi, tayyor bo'lgach yuklab oladi ──────
if $FROM_MAC; then
  echo "==> Prodda invoice-data-collect.ts ishlatilmoqda (fonda)..."
  ssh "$PROD_HOST" "
    cd $PROD_DIR
    mkdir -p $OUT_SUBDIR
    nohup docker compose exec -T web npx tsx scripts/invoice-data-collect.ts \
      >> $LOG 2>&1 &
    echo \"PID: \$!\"
  "
  echo ""
  echo "Script prodda fonda ishga tushdi. Progressni kuzatish uchun:"
  echo "  ssh $PROD_HOST 'tail -f $LOG'"
  echo ""
  echo "Tugagach (run.log'da '=== TAYYOR ===' ko'ringach) ZIP'ni olish uchun:"
  echo "  bash ${0} --fetch"
  exit 0
fi

# ── Zip tayyor bo'lgach macga yuklash ───────────────────────────────────────
if [[ "${1:-}" == "--fetch" ]]; then
  echo "==> Proddan ZIP yuklanmoqda..."
  mkdir -p "$MAC_DEST"
  scp "${PROD_HOST}:${PROD_DIR}/${OUT_SUBDIR}/${ZIP_NAME}" "${MAC_DEST}/"
  cd "$MAC_DEST"
  unzip -q "${ZIP_NAME}" -d .
  echo "✓ ${MAC_DEST}/ ga yuklandi va ochildi."
  ls -lh "${MAC_DEST}/"
  open "$MAC_DEST"
  exit 0
fi

# ── Prodda TO'G'RIDAN ISHLATISH (ssh orqali yoki serverda) ──────────────────
echo "==> invoice-data-collect.ts boshlanmoqda..."
mkdir -p "$OUT_SUBDIR"

# Docker container ichida yoki to'g'ridan?
if command -v docker &>/dev/null && docker compose ps web --quiet 2>/dev/null | grep -q .; then
  echo "   Docker container 'web' orqali..."
  docker compose exec -T web npx tsx scripts/invoice-data-collect.ts
else
  echo "   To'g'ridan (docker yo'q yoki web container ishlamaydi)..."
  npx tsx scripts/invoice-data-collect.ts
fi

echo ""
echo "=== TAYYOR ==="
echo "Fayllar: $OUT_SUBDIR/"
ls -lh "${OUT_SUBDIR}/"*.{xlsx,zip} 2>/dev/null || true

echo ""
echo "ZIP'ni macga yuborish uchun MACDA ishlating:"
echo "  scp ${PROD_HOST}:${PROD_DIR}/${OUT_SUBDIR}/${ZIP_NAME} ~/Desktop/"
