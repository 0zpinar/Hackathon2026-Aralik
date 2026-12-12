#!/usr/bin/env bash
# 5x ArduPilot SITL (arducopter) örneğini ayrı dizinlerde TCP 5760..5800 portlarında başlatır.
set -euo pipefail

BIN="${ARDUPILOT_BIN:-$HOME/ardupilot/build/sitl/bin/arducopter}"
PARM="${ARDUPILOT_PARM:-$HOME/ardupilot/Tools/autotest/default_params/copter.parm}"
HOME_LAT="${SITL_HOME_LAT:-36.1985}"
HOME_LON="${SITL_HOME_LON:-36.1525}"
RUN_DIR="$(cd "$(dirname "$0")/.." && pwd)/sitl_runs"

if [[ ! -x "$BIN" ]]; then
  echo "HATA: ArduCopter SITL bulunamadı: $BIN"
  echo "ARDUPILOT_BIN ortam değişkeniyle yolu belirtebilirsiniz."
  exit 1
fi

mkdir -p "$RUN_DIR"

# Sürü simülasyonu için hızlı arm + çevik GUIDED uçuş parametre katmanı
SWARM_PARM="$RUN_DIR/swarm.parm"
cat > "$SWARM_PARM" <<'EOF'
ARMING_CHECK 0
FS_GCS_ENABLE 0
WPNAV_SPEED 1500
WPNAV_SPEED_UP 500
WPNAV_SPEED_DN 350
RTL_ALT 3000
EOF

PIDS=()
cleanup() {
  echo "SITL örnekleri kapatılıyor..."
  for pid in "${PIDS[@]:-}"; do kill "$pid" 2>/dev/null || true; done
}
trap cleanup EXIT INT TERM

for i in 0 1 2 3 4; do
  d="$RUN_DIR/u$((i+1))"
  mkdir -p "$d"
  # Her İHA'yı 35 m aralıkla güney başlangıç hattına yerleştir (-70, -35, 0, +35, +70 m; y ≈ -95 m)
  lon=$(python3 -c "print(f'{$HOME_LON + ($i - 2) * 0.000389:.7f}')")
  lat=$(python3 -c "print(f'{$HOME_LAT - 0.000853:.7f}')")
  echo "İHA-$((i+1)) başlatılıyor → TCP $((5760 + 10*i)) ($lat, $lon)"
  (
    cd "$d"
    "$BIN" -w --model + --speedup 1 --defaults "$PARM,$SWARM_PARM" --home "${lat},${lon},90,0" -I"$i" >"sitl.log" 2>&1
  ) &
  PIDS+=($!)
done

echo "5× ArduPilot SITL çalışıyor (TCP 5760, 5770, 5780, 5790, 5800). Durdurmak için Ctrl+C."
wait
