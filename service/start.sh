#!/usr/bin/env bash
#
# 数字员工调度服务 — 一键启动脚本
# 功能：加载环境变量 → 清理 dist → 编译 → 启动
#
# 用法:
#   ./start.sh          # 正常启动（编译后 node dist/index.js）
#   ./start.sh dev      # 开发模式（tsx 直接跑源码，无需编译）
#   ./start.sh check    # 仅编译检查（tsc --noEmit），不启动

set -euo pipefail
cd "$(dirname "$0")"

# ── 颜色 ──
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
NC='\033[0m'

log_info()  { echo -e "${GREEN}[INFO]${NC} $*"; }
log_warn()  { echo -e "${YELLOW}[WARN]${NC} $*"; }
log_error() { echo -e "${RED}[ERROR]${NC} $*"; }
log_step()  { echo -e "${CYAN}==>${NC} $*"; }

# ── 1. 加载环境变量 ──
log_step "加载 .env 环境变量"
if [[ ! -f .env ]]; then
    log_error ".env 文件不存在！请参考 .env.example 创建"
    exit 1
fi

# 兼容 export 和非 export 两种格式
# 注意：必须用进程替换 < <(...) 而非管道，否则 while 在子 shell 中 export 不到父 shell
while IFS='=' read -r key value; do
    # 跳过空行和注释
    [[ -z "$key" || "$key" =~ ^# ]] && continue
    # 去掉行首 export
    key="${key#export }"
    # 去掉值两端的引号
    value="${value#\"}"
    value="${value%\"}"
    value="${value#\'}"
    value="${value%\'}"
    export "$key=$value"
done < <(grep -v '^\s*#' .env | grep -v '^\s*$')

log_info "REDIS_HOST=${REDIS_HOST:-} REDIS_PORT=${REDIS_PORT:-}"
log_info "TASK_PLATFORM_BASE_URL=${TASK_PLATFORM_BASE_URL:-}"
log_info "PANEL_PORT=${PANEL_PORT:-} BUSINESS_ID=${BUSINESS_ID:-}"

# ── 2. 检查 Redis 连通性 ──
log_step "检查 Redis 连通性"
if command -v redis-cli &>/dev/null; then
    if redis-cli -h "${REDIS_HOST:-127.0.0.1}" -p "${REDIS_PORT:-6379}" \
        -a "${REDIS_PASSWORD:-}" --no-auth-warning ping 2>/dev/null | grep -q PONG; then
        log_info "Redis 连接正常"
    else
        log_warn "Redis 未响应 PING，服务可能启动失败"
    fi
else
    # 没有 redis-cli，用 node 检测
    if node -e "
        const net = require('net');
        const s = net.createConnection(${REDIS_PORT:-6379}, '${REDIS_HOST:-127.0.0.1}');
        s.on('connect', () => { process.exit(0); });
        s.on('error', () => { process.exit(1); });
        setTimeout(() => process.exit(1), 2000);
    " 2>/dev/null; then
        log_info "Redis 端口可达（无 redis-cli，跳过 PING 验证）"
    else
        log_warn "Redis 端口不可达，服务可能启动失败"
    fi
fi

# ── 3. 确保必要目录存在 ──
mkdir -p "${LOG_DIR:-./logs}"

MODE="${1:-prod}"

# ── check 模式：仅类型检查 ──
if [[ "$MODE" == "check" ]]; then
    log_step "类型检查 (tsc --noEmit)"
    npx tsc --noEmit
    log_info "类型检查通过 ✓"
    exit 0
fi

# ── dev 模式：tsx 直接跑源码 ──
if [[ "$MODE" == "dev" ]]; then
    log_step "开发模式启动 (tsx src/index.ts)"
    echo ""
    echo "============================================================"
    echo "  数字员工调度服务 [DEV MODE]"
    echo "============================================================"
    echo ""
    exec npx tsx src/index.ts
fi

# ── prod 模式：清理 → 编译 → 启动 ──

# 4. 清理 dist
log_step "清理 dist/"
rm -rf dist
log_info "dist/ 已清理"

# 5. 编译
log_step "编译 TypeScript (tsc)"
npx tsc
log_info "编译完成 ✓"

# 6. 检查编译产物
if [[ ! -f dist/index.js ]]; then
    log_error "编译失败：dist/index.js 不存在"
    exit 1
fi

# 7. 启动
echo ""
echo "============================================================"
echo "  数字员工调度服务 v0.1.0"
echo "============================================================"
echo ""

exec node dist/index.js
