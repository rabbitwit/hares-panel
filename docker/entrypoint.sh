#!/bin/sh
# Hares-Panel Docker entrypoint: prepare persistent data, generate a first-run
# admin password, then hand PID 1 over to the Node server.
set -eu

DATA_DIR="${HARES_DATA_DIR:-/data}"
APP_PORT="${APP_PORT:-18000}"
export DATA_DIR APP_PORT

# Older images ran as root and left root-owned files in bind-mounted data
# directories. Running as root here lets us hand /data back to the unprivileged
# `hares` user before dropping privileges; otherwise cat/state writes fail with
# EACCES and the container restarts in a loop.
if [ "$(id -u)" -eq 0 ]; then
  mkdir -p "$DATA_DIR/assets"
  chown -R hares:hares "$DATA_DIR" 2>/dev/null || \
    echo "[hares-panel] 警告：无法将 $DATA_DIR 所有者调整为 hares，请检查挂载目录权限" >&2
fi

mkdir -p "$DATA_DIR/assets"

# Generate an admin password on first boot instead of shipping a default one.
#
# base64url without padding. The first and last characters are forced to be
# alphanumeric so the password never looks like a CLI flag (a leading "-" is
# easy to drop when copying from logs) and never ends with punctuation.
generate_password() {
  while :; do
    candidate="$(head -c 24 /dev/urandom | base64 | tr -d '\n=' | tr '+/' '-_')"
    case "$candidate" in
      [A-Za-z0-9]*[A-Za-z0-9]) printf '%s\n' "$candidate"; return 0 ;;
    esac
  done
}

if [ -z "${ADMIN_PASSWORD:-}" ]; then
  if [ -s "$DATA_DIR/admin-password" ]; then
    ADMIN_PASSWORD="$(cat "$DATA_DIR/admin-password")"
    echo "[hares-panel] 使用已保存的管理员密码：$DATA_DIR/admin-password"
    echo "[hares-panel] 忘记密码可执行：docker exec <容器名> cat $DATA_DIR/admin-password"
  else
    ADMIN_PASSWORD="$(generate_password)"
    printf '%s\n' "$ADMIN_PASSWORD" > "$DATA_DIR/admin-password"
    chmod 600 "$DATA_DIR/admin-password" 2>/dev/null || true
    if [ "$(id -u)" -eq 0 ]; then
      chown hares:hares "$DATA_DIR/admin-password" 2>/dev/null || true
    fi
    echo "============================================================"
    echo " Hares-Panel 首次启动，已自动生成管理员密码（复制下面这一行，不要带空格）："
    echo "$ADMIN_PASSWORD"
    echo " 密码同时保存在容器内 $DATA_DIR/admin-password"
    echo " 也可以通过设置 ADMIN_PASSWORD 环境变量覆盖。"
    echo "============================================================"
  fi
  export ADMIN_PASSWORD
fi

echo "[hares-panel] 启动 Node HTTP 服务（容器端口 $APP_PORT）"
if [ "$(id -u)" -eq 0 ]; then
  exec su-exec hares node /app/server/index.mjs
fi
exec node /app/server/index.mjs
