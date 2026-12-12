#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
PORT="${PORT:-8002}"
SIM="${SIM:-internal}"
echo "Konuşan İHA 2.0 başlatılıyor → http://127.0.0.1:${PORT} (SIM=${SIM})"
exec env SIM="$SIM" .venv/bin/python -m uvicorn app:app --app-dir server --port "$PORT"
