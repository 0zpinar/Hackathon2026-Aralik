#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
PORT="${PORT:-8002}"
SIM="${SIM:-auto}"
echo "Konuşan İHA 2.0 başlatılıyor (SIM=${SIM})"
echo "  • Canlı 3B Demo : http://127.0.0.1:${PORT}/"
echo "  • SITL İzleyici : http://127.0.0.1:${PORT}/sitl"
echo "  • Sunum         : http://127.0.0.1:${PORT}/sunum"
exec env SIM="$SIM" .venv/bin/python -m uvicorn app:app --app-dir server --port "$PORT"
