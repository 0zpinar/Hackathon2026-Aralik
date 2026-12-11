#!/usr/bin/env bash
# Konuşan İHA — 5 ArduCopter SITL örneğini ayrı çalışma klasörlerinde başlatır.
# Kullanım:
#   scripts/sitl.sh                 # 5 SITL örneği açar (TCP 5760..5800)
#   SIM=sitl SITL_ATTACH=1 .venv/bin/uvicorn app:app --app-dir server --port 8000
set -euo pipefail
cd "$(dirname "$0")/.."

ARDUCOPTER="${SITL_BIN:-$HOME/ardupilot/build/sitl/bin/arducopter}"
DEFAULTS="${SITL_DEFAULTS:-$HOME/ardupilot/Tools/autotest/default_params/copter.parm}"
SPEEDUP="${SITL_SPEEDUP:-1}"
N_DRONES="${SITL_N:-5}"

if [ ! -x "$ARDUCOPTER" ]; then
  echo "Hata: ArduCopter SITL ikilisi bulunamadı: $ARDUCOPTER" >&2
  echo "SITL_BIN ortam değişkeniyle yolu belirtebilirsiniz." >&2
  exit 1
fi

PIDS=()
cleanup() {
  echo ""
  echo "SITL süreçleri kapatılıyor..."
  for pid in "${PIDS[@]:-}"; do
    kill "$pid" 2>/dev/null || true
  done
}
trap cleanup EXIT INT TERM

# Orijin: Antakya (36.1985, 36.1525), YKİ (-30, -30), İHA i konumu (-30 + 8*i, -30)
LAT0=36.1985
LON0=36.1525

for ((i = 0; i < N_DRONES; i++)); do
  WDIR="data/sitl/iha_${i}"
  mkdir -p "$WDIR"
  HOME_COORD=$(python3 -c "
import math
lat0, lon0 = ${LAT0}, ${LON0}
x, y = -30.0 + 8.0 * ${i}, -30.0
lat = lat0 + y / 111320.0
lon = lon0 + x / (111320.0 * math.cos(math.radians(lat0)))
print(f'{lat:.7f},{lon:.7f},90,0')
")
  PORT=$((5760 + 10 * i))
  echo "İHA-$((i + 1)) başlatılıyor → TCP 127.0.0.1:${PORT} (home=${HOME_COORD}, klasör=${WDIR})"
  (
    cd "$WDIR"
    if [ -f "$DEFAULTS" ]; then
      exec "$ARDUCOPTER" -w --model + --speedup "$SPEEDUP" --defaults "$DEFAULTS" --home "$HOME_COORD" "-I${i}" >sitl.log 2>&1
    else
      exec "$ARDUCOPTER" -w --model + --speedup "$SPEEDUP" --home "$HOME_COORD" "-I${i}" >sitl.log 2>&1
    fi
  ) &
  PIDS+=($!)
done

echo ""
echo "${N_DRONES} ArduCopter SITL örneği çalışıyor (GPS/EKF ısınması ~90 sn)."
echo "Sunucuyu bağlamak için başka bir uçbirimde:"
echo "  SIM=sitl SITL_ATTACH=1 .venv/bin/uvicorn app:app --app-dir server --port 8000"
wait
