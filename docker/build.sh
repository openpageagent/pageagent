#!/usr/bin/env bash
set -euo pipefail

# Builds images directly from this project's source or extracted release.
# The server image is built separately by docker/mcp-server/build.sh.
LAYER=page-agent
BUILD_DEFINITION_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd -- "$BUILD_DEFINITION_DIR/.." && pwd)"
RUNTIME_IMAGE="${PAGE_AGENT_RUNTIME_IMAGE:-page-agent-runtime:latest}"
APP_IMAGE="${PAGE_AGENT_IMAGE:-page-agent:latest}"
SERVER_IMAGE="${PAGE_AGENT_SERVER_IMAGE:-page-agent-server:latest}"
PLATFORM="${DOCKER_DEFAULT_PLATFORM:-}"
PUSH_IMAGE=""

usage() {
  printf 'Usage: %s [browser-runtime|page-agent|all] [project-dir] [--platform platforms] [--push image:tag] (default: page-agent)\n' "$0" >&2
  printf '       Example: %s --platform linux/amd64,linux/arm64\n' "$0" >&2
  printf '       --push builds and pushes the requested platforms; it does not add platforms.\n' >&2
  printf '       Requires the server image built by docker/mcp-server/build.sh.\n' >&2
}
POSITIONAL_COUNT=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --platform)
      [[ $# -ge 2 && -n "$2" && "$2" != -* ]] || { usage; exit 2; }
      PLATFORM="$2"
      shift
      ;;
    --platform=*)
      PLATFORM="${1#*=}"
      [[ -n "$PLATFORM" ]] || { usage; exit 2; }
      ;;
    --push)
      [[ $# -ge 2 && -n "$2" && "$2" != -* ]] || { usage; exit 2; }
      PUSH_IMAGE="$2"
      shift
      ;;
    --push=*)
      PUSH_IMAGE="${1#*=}"
      [[ -n "$PUSH_IMAGE" ]] || { usage; exit 2; }
      ;;
    -h|--help) usage; exit 0 ;;
    -*) usage; exit 2 ;;
    *)
      case "$POSITIONAL_COUNT" in
        0) LAYER="${1:-page-agent}" ;;
        1) ROOT_DIR="$(cd -- "$1" && pwd)" ;;
        *) usage; exit 2 ;;
      esac
      POSITIONAL_COUNT=$((POSITIONAL_COUNT + 1))
      ;;
  esac
  shift
done
case "$LAYER" in
  all|app) LAYER=page-agent ;;
  browser|runtime) LAYER=browser-runtime ;;
  browser-runtime|page-agent) ;;
  *) usage; exit 2 ;;
esac
if [[ -n "$PUSH_IMAGE" ]]; then
  [[ "$PUSH_IMAGE" != *@* && "${PUSH_IMAGE##*/}" == ?*:?* ]] || {
    printf '%s\n' '--push requires an image name with an explicit tag, e.g. registry.example.com/team/page-agent:1.0.0' >&2
    exit 2
  }
  if [[ "$LAYER" == browser-runtime ]]; then
    RUNTIME_IMAGE="$PUSH_IMAGE"
  else
    APP_IMAGE="$PUSH_IMAGE"
    PUSH_REPOSITORY="${PUSH_IMAGE%:*}"
    PUSH_TAG="${PUSH_IMAGE##*:}"
    # Derive the runtime image name while preserving the registry and tag.
    RUNTIME_IMAGE="${PAGE_AGENT_RUNTIME_IMAGE:-${PUSH_REPOSITORY}-runtime:$PUSH_TAG}"
  fi
fi
command -v docker >/dev/null || { printf 'Docker is required.\n' >&2; exit 1; }
# Docker's predefined proxy arguments apply to RUN instructions without baking
# proxy settings into the image or declaring cache-invalidating ARGs there.
build_image() (
  local build_proxy_pair build_proxy_upper build_proxy_lower build_proxy_value
  local docker_args=(build)
  if [[ -n "$PUSH_IMAGE" ]]; then
    # Registry parents must take precedence over older local tags.
    docker_args=(buildx build --push --pull)
  fi
  if [[ -n "$PLATFORM" ]]; then
    docker_args+=(--platform "$PLATFORM")
  fi
  for build_proxy_pair in HTTP_PROXY:http_proxy HTTPS_PROXY:https_proxy NO_PROXY:no_proxy ALL_PROXY:all_proxy; do
    build_proxy_upper="${build_proxy_pair%%:*}"
    build_proxy_lower="${build_proxy_pair#*:}"
    # Explicit lowercase values, including empty values, override uppercase
    # environment variables and Docker's proxy defaults for the same protocol.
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
if [[ "$LAYER" == page-agent && ! -f "$ROOT_DIR/manifest.json" ]]; then
  printf 'Page Agent build requires manifest.json: %s\n' "$ROOT_DIR" >&2
  exit 1
fi

build_image -f "$BUILD_DEFINITION_DIR/browser-runtime.Dockerfile" --build-arg "MCP_SERVER_IMAGE=$SERVER_IMAGE" \
  -t "$RUNTIME_IMAGE" "$BUILD_DEFINITION_DIR"
[[ "$LAYER" != browser-runtime ]] || exit 0

printf 'Page Agent build context: %s\n' "$ROOT_DIR"
build_image -f "$BUILD_DEFINITION_DIR/Dockerfile" --build-arg "RUNTIME_IMAGE=$RUNTIME_IMAGE" \
  -t "$APP_IMAGE" "$ROOT_DIR"
