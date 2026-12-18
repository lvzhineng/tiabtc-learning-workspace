#!/bin/bash
# macOS 双击启动入口；实际逻辑位于 start-workspace.sh。
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
exec bash "$SCRIPT_DIR/start-workspace.sh" --restart-backend "$@"
