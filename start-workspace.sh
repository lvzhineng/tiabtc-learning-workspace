#!/bin/bash
# 观烛复盘 macOS 启动脚本（Windows 请使用 start-workspace.cmd）
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
WEB_DIR="$ROOT_DIR/web"
RUN_DIR="$ROOT_DIR/.run"
VENV_DIR="$ROOT_DIR/.venv"
VENV_PYTHON="$VENV_DIR/bin/python"
SERVER_PATH="$ROOT_DIR/study_server.py"
VITE_BIN="$WEB_DIR/node_modules/vite/bin/vite.js"

API_PORT="${TIA_API_PORT:-8765}"
WEB_PORT="${TIA_WEB_PORT:-3000}"
BACKEND_URL="http://127.0.0.1:${API_PORT}/api/health"
FRONTEND_BASE_URL="http://127.0.0.1:${WEB_PORT}/"
FRONTEND_ENTRY_NEEDLE='src="/src/main.tsx'

PAGE="learning"
OPEN_BROWSER=1
RESTART_BACKEND=0
BACKEND_PID=""
FRONTEND_PID=""

usage() {
    cat <<'EOF'
用法: ./start-workspace.sh [选项]

选项:
  --page <名称>     启动后打开指定工作台
                    learning（默认）/ review / cfd / bitlang / positions / dashboard
  --no-browser      启动后不自动打开浏览器
  --restart-backend 先重启本项目的旧数据服务（需确认其属于当前项目）
  -h, --help        显示本帮助

示例:
  ./start-workspace.sh --page dashboard
  ./start-workspace.sh --page bitlang --no-browser
EOF
}

fail() {
    echo "启动失败：$*" >&2
    exit 1
}

while [ "$#" -gt 0 ]; do
    case "$1" in
        --page)
            [ "$#" -ge 2 ] || fail "--page 需要一个参数"
            PAGE="$2"
            shift 2
            ;;
        --page=*)
            PAGE="${1#*=}"
            shift
            ;;
        --no-browser)
            OPEN_BROWSER=0
            shift
            ;;
        --restart-backend)
            RESTART_BACKEND=1
            shift
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        *)
            fail "未知参数：$1（使用 --help 查看用法）"
            ;;
    esac
done

case "$PAGE" in
    learning) FRONTEND_URL="$FRONTEND_BASE_URL" ;;
    review) FRONTEND_URL="${FRONTEND_BASE_URL}?tab=review" ;;
    cfd) FRONTEND_URL="${FRONTEND_BASE_URL}?tab=cfd" ;;
    bitlang) FRONTEND_URL="${FRONTEND_BASE_URL}?tab=bitlang" ;;
    positions) FRONTEND_URL="${FRONTEND_BASE_URL}?tab=positions" ;;
    dashboard) FRONTEND_URL="${FRONTEND_BASE_URL}?tab=positions&view=dashboard" ;;
    *) fail "--page 支持 learning、review、cfd、bitlang、positions、dashboard" ;;
esac

if [ "$(uname -s)" != "Darwin" ]; then
    fail "此脚本用于 macOS；Windows 请运行 start-workspace.cmd。"
fi

command -v python3 >/dev/null 2>&1 || fail "未找到 python3。请先安装 Python 3.10+（例如 brew install python）。"
command -v node >/dev/null 2>&1 || fail "未找到 node。请先安装 Node.js 20 LTS（例如 brew install node，或从 nodejs.org 安装）。"
command -v npm >/dev/null 2>&1 || fail "未找到 npm。请先安装 Node.js 20 LTS。"
command -v curl >/dev/null 2>&1 || fail "未找到 curl。"

python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)' ||
    fail "Python 版本过低，需要 Python 3.10 或更高版本。"
NODE_MAJOR="$(node -p 'Number(process.versions.node.split(".")[0])')"
case "$NODE_MAJOR" in
    ''|*[!0-9]*) fail "无法识别 Node.js 版本，请安装 Node.js 20 LTS。" ;;
esac
[ "$NODE_MAJOR" -ge 18 ] || fail "Node.js 版本过低（当前 $(node -v)），请安装 Node.js 20 LTS。"

API_VERSION="$(sed -n 's/^[[:space:]]*API_VERSION[[:space:]]*=[[:space:]]*\([0-9][0-9]*\)[[:space:]]*$/\1/p' "$SERVER_PATH" | head -n 1)"
[ -n "$API_VERSION" ] || fail "无法从 study_server.py 读取 API_VERSION"
EXPECTED_BACKEND_NEEDLE="\"version\": ${API_VERSION},"

endpoint_matches() {
    local body
    body="$(curl -fsS --max-time 2 "$1" 2>/dev/null)" || return 1
    case "$body" in
        *"$2"*) return 0 ;;
        *) return 1 ;;
    esac
}

wait_for_endpoint() {
    local url="$1"
    local needle="$2"
    local seconds="${3:-60}"
    local deadline=$((SECONDS + seconds))
    while [ "$SECONDS" -lt "$deadline" ]; do
        if endpoint_matches "$url" "$needle"; then
            return 0
        fi
        sleep 0.3
    done
    return 1
}

listening_pids() {
    if command -v lsof >/dev/null 2>&1; then
        lsof -nP -iTCP:"$1" -sTCP:LISTEN -t 2>/dev/null || true
    fi
}

stop_process() {
    local pid="$1"
    local attempt=1
    [ -n "$pid" ] || return 0
    kill -0 "$pid" 2>/dev/null || return 0
    pkill -TERM -P "$pid" 2>/dev/null || true
    kill -TERM "$pid" 2>/dev/null || true
    while [ "$attempt" -le 25 ]; do
        kill -0 "$pid" 2>/dev/null || return 0
        sleep 0.2
        attempt=$((attempt + 1))
    done
    pkill -KILL -P "$pid" 2>/dev/null || true
    kill -KILL "$pid" 2>/dev/null || true
}

cleanup() {
    trap - EXIT INT TERM
    stop_process "$FRONTEND_PID"
    stop_process "$BACKEND_PID"
}

trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

restart_owned_backend() {
    local pids
    local pid
    local cmd
    local cwd
    local owned
    local attempt=1
    pids="$(listening_pids "$API_PORT")"
    [ -n "$pids" ] || return 0
    for pid in $pids; do
        cmd="$(ps -p "$pid" -o command= 2>/dev/null || true)"
        cwd="$(lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -n 1 || true)"
        owned=0
        case "$cmd" in
            *"$SERVER_PATH"*) owned=1 ;;
            *study_server.py*)
                if [ "$cwd" = "$ROOT_DIR" ]; then
                    owned=1
                fi
                ;;
        esac
        if [ "$owned" -ne 1 ]; then
            fail "${API_PORT} 端口不属于当前项目（PID $pid），未停止该进程。"
        fi
        echo "正在重启本项目的数据服务 (PID $pid)..."
        kill "$pid" 2>/dev/null || true
    done
    while [ "$attempt" -le 50 ]; do
        [ -z "$(listening_pids "$API_PORT")" ] && return 0
        sleep 0.2
        attempt=$((attempt + 1))
    done
    fail "${API_PORT} 端口未在预期时间内释放，请手动停止旧的数据服务后重试。"
}

mkdir -p "$RUN_DIR"

echo "正在检查后端 Python 环境..."
if [ ! -x "$VENV_PYTHON" ]; then
    echo "正在创建 Python 虚拟环境（.venv）..."
    python3 -m venv "$VENV_DIR" ||
        fail "创建虚拟环境失败。请确认已安装 Xcode Command Line Tools（xcode-select --install）后重试。"
fi
"$VENV_PYTHON" -m pip --version >/dev/null 2>&1 ||
    fail "现有 .venv 无法使用，请删除项目根目录的 .venv 后重新运行。"
if ! "$VENV_PYTHON" -c 'import ccxt, cryptography, requests, tzdata; assert tuple(map(int, ccxt.__version__.split(".")[:3])) >= (4, 5, 56)' >/dev/null 2>&1; then
    echo "正在安装或更新后端 Python 依赖..."
    "$VENV_PYTHON" -m pip install -r "$ROOT_DIR/requirements.txt" ||
        fail "后端 Python 依赖安装失败。"
fi

if [ ! -f "$WEB_DIR/node_modules/@tradecanvas/chart/package.json" ] ||
    [ ! -f "$WEB_DIR/node_modules/@tradecanvas/core/package.json" ] ||
    [ ! -f "$VITE_BIN" ]; then
    echo "首次运行，正在安装前端依赖..."
    (cd "$WEB_DIR" && npm install) || fail "前端依赖安装失败。"
fi

if [ "$RESTART_BACKEND" -eq 1 ]; then
    restart_owned_backend
fi

if endpoint_matches "$BACKEND_URL" "$EXPECTED_BACKEND_NEEDLE"; then
    echo "后端已经运行，直接复用 ${API_PORT} 端口。"
else
    pids="$(listening_pids "$API_PORT")"
    if [ -n "$pids" ]; then
        fail "${API_PORT} 端口已被其他程序占用（PID: $(echo "$pids" | tr '\n' ' ')），请先关闭后重试。"
    fi
    echo "正在启动数据服务..."
    (cd "$ROOT_DIR" && exec "$VENV_PYTHON" "$SERVER_PATH") >"$RUN_DIR/backend.out.log" 2>"$RUN_DIR/backend.err.log" &
    BACKEND_PID=$!
    if ! wait_for_endpoint "$BACKEND_URL" "$EXPECTED_BACKEND_NEEDLE" 60; then
        tail -n 20 "$RUN_DIR/backend.err.log" >&2 2>/dev/null || true
        fail "数据服务启动超时，请查看 .run/backend.err.log"
    fi
    if ! kill -0 "$BACKEND_PID" 2>/dev/null; then
        tail -n 20 "$RUN_DIR/backend.err.log" >&2 2>/dev/null || true
        fail "数据服务意外退出，请查看 .run/backend.err.log"
    fi
    echo "数据服务已就绪 (PID $BACKEND_PID)。"
fi

if endpoint_matches "$FRONTEND_BASE_URL" "$FRONTEND_ENTRY_NEEDLE"; then
    echo "前端已经运行，直接复用 ${WEB_PORT} 端口。"
else
    pids="$(listening_pids "$WEB_PORT")"
    if [ -n "$pids" ]; then
        fail "${WEB_PORT} 端口已被其他程序占用（PID: $(echo "$pids" | tr '\n' ' ')），请先关闭后重试。"
    fi
    echo "正在启动复盘界面..."
    (cd "$WEB_DIR" && exec node "$VITE_BIN" --host 127.0.0.1 --port "$WEB_PORT" --strictPort) >"$RUN_DIR/frontend.out.log" 2>"$RUN_DIR/frontend.err.log" &
    FRONTEND_PID=$!
    if ! wait_for_endpoint "$FRONTEND_BASE_URL" "$FRONTEND_ENTRY_NEEDLE" 30; then
        tail -n 20 "$RUN_DIR/frontend.err.log" >&2 2>/dev/null || true
        fail "前端服务启动超时，请查看 .run/frontend.err.log"
    fi
    if ! kill -0 "$FRONTEND_PID" 2>/dev/null; then
        tail -n 20 "$RUN_DIR/frontend.err.log" >&2 2>/dev/null || true
        fail "前端服务意外退出，请查看 .run/frontend.err.log"
    fi
fi

echo ""
echo "工作台已经启动：$FRONTEND_URL"
if [ "$OPEN_BROWSER" -eq 1 ]; then
    open "$FRONTEND_URL" >/dev/null 2>&1 || echo "请手动打开：$FRONTEND_URL"
fi

if [ -z "$BACKEND_PID" ] && [ -z "$FRONTEND_PID" ]; then
    echo "两个服务均已运行，脚本退出。"
    exit 0
fi

echo "关闭本窗口或按 Ctrl+C，将停止本次启动的服务。"
while true; do
    if [ -n "$BACKEND_PID" ] && ! kill -0 "$BACKEND_PID" 2>/dev/null; then
        tail -n 20 "$RUN_DIR/backend.err.log" >&2 2>/dev/null || true
        fail "数据服务意外退出，请查看 .run/backend.err.log"
    fi
    if [ -n "$FRONTEND_PID" ] && ! kill -0 "$FRONTEND_PID" 2>/dev/null; then
        tail -n 20 "$RUN_DIR/frontend.err.log" >&2 2>/dev/null || true
        fail "前端服务意外退出，请查看 .run/frontend.err.log"
    fi
    sleep 1
done
