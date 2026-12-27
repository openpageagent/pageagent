#!/usr/bin/env bash
set -euo pipefail

LAYER=mcp-server
BUILD_DEFINITION_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd -- "$BUILD_DEFINITION_DIR/../.." && pwd)"
BASE_IMAGE_OVERRIDE="${PAGE_AGENT_BASE_IMAGE:-}"
BASE_IMAGE="${BASE_IMAGE_OVERRIDE:-page-agent-base:latest}"
SERVER_IMAGE="${PAGE_AGENT_SERVER_IMAGE:-page-agent-server:latest}"
PLATFORM="${DOCKER_DEFAULT_PLATFORM:-}"
PUSH_IMAGE=""

usage() {
  printf 'Usage: %s [base|mcp-server] [project-dir] [--platform platforms] [--base-image image] [--push image:tag] (default: mcp-server)\n' "$0" >&2
  printf '       Example: %s --platform linux/amd64 --push registry.example.com/team/page-agent-server:latest\n' "$0" >&2
  printf '       Default platform: DOCKER_DEFAULT_PLATFORM or the current Docker platform.\n' >&2
  printf '       Without --push, images are loaded locally; no registry publication is performed.\n' >&2
  printf '       Multiple platforms are comma-separated; local builds need a containerd image store.\n' >&2
  printf '       --platform, --push and --base-image also accept --option=value; --amd64 means --platform linux/amd64.\n' >&2
  printf '       --base-image overrides the intermediate image name (also accepts PAGE_AGENT_BASE_IMAGE).\n' >&2
  printf '       --push builds and pushes the requested platforms; it does not add platforms.\n' >&2
}
POSITIONAL_COUNT=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --amd64) PLATFORM=linux/amd64 ;;
    --platform)
      [[ $# -ge 2 && -n "$2" && "$2" != -* ]] || { usage; exit 2; }
      PLATFORM="$2"
      shift
      ;;
    --platform=*)
      PLATFORM="${1#*=}"
      [[ -n "$PLATFORM" && "$PLATFORM" != -* ]] || { usage; exit 2; }
      ;;
    --base-image)
      [[ $# -ge 2 && -n "$2" && "$2" != -* ]] || { usage; exit 2; }
      BASE_IMAGE_OVERRIDE="$2"
      BASE_IMAGE="$2"
      shift
      ;;
    --base-image=*)
      BASE_IMAGE_OVERRIDE="${1#*=}"
      [[ -n "$BASE_IMAGE_OVERRIDE" && "$BASE_IMAGE_OVERRIDE" != -* ]] || { usage; exit 2; }
      BASE_IMAGE="$BASE_IMAGE_OVERRIDE"
      ;;
    --push)
      [[ $# -ge 2 && -n "$2" && "$2" != -* ]] || { usage; exit 2; }
      PUSH_IMAGE="$2"
      shift
      ;;
    --push=*)
      PUSH_IMAGE="${1#*=}"
      [[ -n "$PUSH_IMAGE" && "$PUSH_IMAGE" != -* ]] || { usage; exit 2; }
      ;;
    -h|--help) usage; exit 0 ;;
    -*) usage; exit 2 ;;
    *)
      case "$POSITIONAL_COUNT" in
        0) LAYER="${1:-mcp-server}" ;;
        1) ROOT_DIR="$(cd -- "$1" && pwd)" ;;
        *) usage; exit 2 ;;
      esac
      POSITIONAL_COUNT=$((POSITIONAL_COUNT + 1))
      ;;
  esac
  shift
done
case "$LAYER" in
  server|all) LAYER=mcp-server ;;
  base|mcp-server) ;;
  *) usage; exit 2 ;;
esac
if [[ "$POSITIONAL_COUNT" -eq 2 ]]; then
  [[ "$LAYER" != base ]] || { usage; exit 2; }
fi
if [[ -n "$PUSH_IMAGE" ]]; then
  [[ "$PUSH_IMAGE" != -* && "$PUSH_IMAGE" != *@* && "$PUSH_IMAGE" != *[[:space:]]* &&
    ${PUSH_IMAGE##*/} =~ ^[^:]+:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$ ]] || {
    printf '%s\n' '--push requires an image name with an explicit tag, e.g. registry.example.com/team/page-agent-server:1.0.0' >&2
    exit 2
  }
  if [[ "$LAYER" == base ]]; then
    BASE_IMAGE="$PUSH_IMAGE"
  else
    SERVER_IMAGE="$PUSH_IMAGE"
    PUSH_REPOSITORY="${PUSH_IMAGE%:*}"
    PUSH_TAG="${PUSH_IMAGE##*:}"
    # Replace the image name's trailing -server, preserving registry and tag.
    BASE_IMAGE="${BASE_IMAGE_OVERRIDE:-${PUSH_REPOSITORY%-server}-base:$PUSH_TAG}"
  fi
fi
command -v docker >/dev/null || { printf 'Docker is required.\n' >&2; exit 1; }
docker buildx version >/dev/null || { printf 'Docker Buildx is required.\n' >&2; exit 1; }

build_image() (
  local build_proxy_pair build_proxy_upper build_proxy_lower build_proxy_value
  local docker_args=(build --load)
  if [[ -n "$PUSH_IMAGE" ]]; then
    # Each following build resolves its parent from the registry, including
    # when a different version of that tag already exists in the local store.
    docker_args=(buildx build --push --pull)
  fi
  if [[ -n "$PLATFORM" ]]; then
    docker_args+=(--platform "$PLATFORM")
  fi
  for build_proxy_pair in HTTP_PROXY:http_proxy HTTPS_PROXY:https_proxy NO_PROXY:no_proxy ALL_PROXY:all_proxy; do
    build_proxy_upper="${build_proxy_pair%%:*}"
    build_proxy_lower="${build_proxy_pair#*:}"
    if [[ "${!build_proxy_lower+x}" == x ]]; then
      build_proxy_value="${!build_proxy_lower}"
    elif [[ "${!build_proxy_upper+x}" == x ]]; then
      build_proxy_value="${!build_proxy_upper}"
    else
      continue
    fi
    export "$build_proxy_upper=$build_proxy_value" "$build_proxy_lower=$build_proxy_value"
    docker_args+=(--build-arg "$build_proxy_upper" --build-arg "$build_proxy_lower")
  done
  docker "${docker_args[@]}" "$@"
)

if [[ "$LAYER" != base ]]; then
  [[ -f "$ROOT_DIR/mcp-server/index.js" || -f "$ROOT_DIR/mcp-server/page-agent-mcp-server.cjs" ]] || {
    printf 'Project root must contain MCP server source or bundle: %s\n' "$ROOT_DIR" >&2
    exit 1
  }
fi
build_image -f "$BUILD_DEFINITION_DIR/base.Dockerfile" -t "$BASE_IMAGE" "$BUILD_DEFINITION_DIR"
[[ "$LAYER" != base ]] || exit 0

printf 'MCP Server build context: %s\n' "$ROOT_DIR"
build_image -f "$BUILD_DEFINITION_DIR/Dockerfile" --build-arg "BASE_IMAGE=$BASE_IMAGE" \
  -t "$SERVER_IMAGE" "$ROOT_DIR"
