#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PYTHON_BIN="${PYTHON_BIN:-python3}"

cleanup() {
  echo ""
  echo "[FogRemover] 正在停止开发服务…"
  kill "${BACK_PID:-}" "${FRONT_PID:-}" 2>/dev/null || true
  wait "${BACK_PID:-}" "${FRONT_PID:-}" 2>/dev/null || true
}
trap cleanup INT TERM EXIT

(
  cd "$ROOT_DIR/backend"
  exec "$PYTHON_BIN" -m uvicorn app.main:app --host 127.0.0.1 --port 8787 --reload
) &
BACK_PID=$!

(
  cd "$ROOT_DIR/frontend"
  if [[ ! -d "node_modules" ]]; then
    npm install
  fi
  exec npm run dev -- --host 127.0.0.1 --port 5173
) &
FRONT_PID=$!

echo "[FogRemover] 后端 API: http://127.0.0.1:8787"
echo "[FogRemover] 前端开发服: http://127.0.0.1:5173"
wait
