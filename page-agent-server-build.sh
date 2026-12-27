#!/usr/bin/env bash
set -euo pipefail

APP="page-agent-server"
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DIST_DIR="$ROOT_DIR/dist"
ZIP_OUT=""

fail() {
  echo "错误：$*" >&2
  exit 1
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --zip|-o)
      [[ $# -ge 2 ]] || fail "$1 需要指定路径"
      ZIP_OUT="$2"
      shift 2
      ;;
    -h|--help)
      cat <<'EOF'
用法：
  ./page-agent-server-build.sh [--zip PATH]

输出：
  dist/page-agent-server-<version>/
  dist/page-agent-server-<version>.zip  （包含：page-agent-server/）

包含 MCP Server、Windows 和 macOS 桌面依赖、ACP 桥接、许可证及 docker/mcp-server/ 部署文件。
EOF
      exit 0
      ;;
    *) fail "未知参数：$1" ;;
  esac
done

for command in node npm rsync zip; do
  command -v "$command" >/dev/null 2>&1 || fail "缺少必要命令：$command"
done

cd "$ROOT_DIR"
VERSION="$(node -p "require('./mcp-server/package.json').version")"
[[ -n "$VERSION" ]] || fail "mcp-server/package.json 中的版本号为空"
STAGING_DIR="$DIST_DIR/$APP"
BUILD_DIR="$DIST_DIR/$APP-$VERSION"
if [[ -z "$ZIP_OUT" ]]; then
  ZIP_OUT="$DIST_DIR/$APP-$VERSION.zip"
elif [[ "$ZIP_OUT" != /* ]]; then
  ZIP_OUT="$ROOT_DIR/$ZIP_OUT"
fi

echo "==> 构建 MCP 服务器及 ACP 桥接"
[[ -x "$ROOT_DIR/mcp-server/node_modules/.bin/esbuild" ]] || fail "缺少 MCP 构建依赖，请运行 npm --prefix mcp-server ci --include=optional --ignore-scripts"
npm --prefix mcp-server run build:single
for bundle in page-agent-mcp-server.cjs page-agent-acp-bridge.cjs; do
  [[ -f "$ROOT_DIR/mcp-server/dist/$bundle" ]] || fail "未生成服务端文件：$bundle"
done

echo "==> 准备服务端发布目录"
rm -rf "$STAGING_DIR" "$BUILD_DIR"
rm -f "$ZIP_OUT"
mkdir -p "$STAGING_DIR/mcp-server/node_modules" "$STAGING_DIR/docker/mcp-server" "$(dirname "$ZIP_OUT")"
cp "$ROOT_DIR/mcp-server/dist/page-agent-mcp-server.cjs" "$STAGING_DIR/mcp-server/"
cp "$ROOT_DIR/mcp-server/dist/page-agent-acp-bridge.cjs" "$STAGING_DIR/mcp-server/"
rsync -a --files-from="$ROOT_DIR/mcp-server/dist/desktop-files.txt" \
  "$ROOT_DIR/mcp-server/dist/node_modules/" "$STAGING_DIR/mcp-server/node_modules/"
cp "$ROOT_DIR/mcp-server/"*_LICENSE "$STAGING_DIR/mcp-server/"
cp "$ROOT_DIR/LICENSE" "$ROOT_DIR/THIRD_PARTY_NOTICES.md" "$STAGING_DIR/"
chmod 755 "$STAGING_DIR/mcp-server/"*.cjs
rsync -a "$ROOT_DIR/docker/mcp-server/" "$STAGING_DIR/docker/mcp-server/" \
  --include ".env.example" \
  --exclude ".env" \
  --exclude ".env.*" \
  --exclude ".DS_Store"

echo "==> 创建服务端 ZIP"
(
  cd "$DIST_DIR"
  zip -qr "$ZIP_OUT" "$APP"
)
mv "$STAGING_DIR" "$BUILD_DIR"
[[ -f "$ZIP_OUT" ]] || fail "未在预期路径生成 ZIP：$ZIP_OUT"
zip -T "$ZIP_OUT" >/dev/null

echo "发布目录：$BUILD_DIR"
echo "ZIP：$ZIP_OUT"
echo "启动：在发布目录执行 node mcp-server/page-agent-mcp-server.cjs"
