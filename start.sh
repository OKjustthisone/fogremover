#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKEND_DIR="$ROOT_DIR/backend"
FRONTEND_DIR="$ROOT_DIR/frontend"
PYTHON_BIN="${PYTHON_BIN:-python3}"

if [[ ! -d "$FRONTEND_DIR/dist" ]]; then
  echo "[FogRemover] frontend/dist 不存在，正在安装依赖并构建前端…"
  (
    cd "$FRONTEND_DIR"
    if [[ ! -d "node_modules" ]]; then
      npm install
    fi
    npm run build
  )
fi

PORT="${PORT:-8787}"
HOST="${HOST:-127.0.0.1}"

if command -v lsof >/dev/null 2>&1; then
  EXISTING_PID="$(lsof -tiTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | head -n 1 || true)"
  if [[ -n "$EXISTING_PID" ]]; then
    echo "[FogRemover] 警告：端口 ${PORT} 已被进程 PID ${EXISTING_PID} 占用。"
    echo "[FogRemover] 请先停止旧进程：kill ${EXISTING_PID}（或在原终端按 Ctrl+C），再重新运行 ./start.sh"
    exit 1
  fi
fi

echo "[FogRemover] 启动本地服务（已启用后端热重载）：http://${HOST}:${PORT}"
echo "[FogRemover] 按 Ctrl+C 停止服务。"

cd "$BACKEND_DIR"
exec "$PYTHON_BIN" -m uvicorn app.main:app --host "$HOST" --port "$PORT" --reload --reload-dir "$BACKEND_DIR/app"
