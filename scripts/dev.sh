#!/usr/bin/env bash
# Konuşan İHA — her şeyi tek komutla kur ve başlat.
set -euo pipefail
cd "$(dirname "$0")/.."
[ -d .venv ] || uv venv -p 3.12 .venv
uv pip install -p .venv -q maturin fastapi "uvicorn[standard]" httpx langgraph pytest
VIRTUAL_ENV=$PWD/.venv .venv/bin/maturin develop --release -m core/Cargo.toml
ollama list | grep -q qwen3:4b || ollama pull qwen3:4b
(cd web && npm install --silent && npx vite build)
exec .venv/bin/uvicorn app:app --app-dir server --port 8000
