#!/bin/sh
# Lumen runs as the unprivileged "node" user. The container starts as root only to give /data to that user
# (installs before this change wrote it as root), then drops root for good.
set -e
if [ "$(id -u)" = 0 ]; then
  find /data ! -user node -exec chown node:node {} + 2>/dev/null || true
  exec su-exec node "$@"
fi
exec "$@"
