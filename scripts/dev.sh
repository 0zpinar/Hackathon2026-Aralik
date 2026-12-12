#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
PORT="${PORT:-8002}"
SIM="${SIM:-auto}"
if [[ -x ".venv/bin/python" ]]; then
  PY=".venv/bin/python"
elif [[ -f ".venv/Scripts/python.exe" ]]; then
  PY=".venv/Scripts/python.exe"
else
  PY="python"
fi
echo "Konuşan İHA 2.0 başlatılıyor (SIM=${SIM})"
echo "  • Canlı 3B Demo : http://127.0.0.1:${PORT}/"
echo "  • SITL İzleyici : http://127.0.0.1:${PORT}/sitl"
echo "  • Sunum         : http://127.0.0.1:${PORT}/sunum"
PYTHONUTF8=1 SIM="$SIM" exec "$PY" -m uvicorn app:app --app-dir server --port "$PORT"
