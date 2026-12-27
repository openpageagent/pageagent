#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

for arg in "$@"; do
  case "$arg" in
    -h|--help)
      cat <<'EOF'
用法：
  ./page-agent-build.sh [--no-minify] [--zip PATH]

分别生成扩展包和服务端包：
  dist/page-agent-extension-<version>.zip
  dist/page-agent-server-<version>.zip

--no-minify 和 --zip 仅作用于扩展包。
独立打包：./page-agent-extension-build.sh 或 ./page-agent-server-build.sh。
EOF
      exit 0
      ;;
  esac
done

"$ROOT_DIR/page-agent-extension-build.sh" "$@"
"$ROOT_DIR/page-agent-server-build.sh"
