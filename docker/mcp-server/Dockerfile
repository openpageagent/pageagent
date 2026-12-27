# Build directly from source or an extracted release.
ARG NODE_VERSION=22
ARG BASE_IMAGE=page-agent-base:latest
FROM node:${NODE_VERSION}-bookworm-slim AS mcp
USER root
WORKDIR /build

COPY mcp-server/ ./mcp-server/
RUN if [ -f mcp-server/index.js ]; then \
      npm ci --prefix mcp-server --include=dev --ignore-scripts; \
    fi
# Source resources are selected by Dockerfile.dockerignore; release bundles
# already embed them and only contain the server files and licenses.
COPY . ./
RUN if [ -f mcp-server/index.js ]; then \
      npm --prefix mcp-server run build:single \
      && cp mcp-server/dist/page-agent-mcp-server.cjs mcp-server/page-agent-mcp-server.cjs; \
    fi

FROM ${BASE_IMAGE} AS mcp-server
USER root
ENV NODE_OPTIONS="--max-old-space-size=256"
WORKDIR /app

COPY --from=mcp /usr/local/ /usr/local/
COPY --from=mcp /build/mcp-server/page-agent-mcp-server.cjs /opt/page-agent/page-agent-mcp-server.cjs
COPY LICENSE mcp-server/*_LICENSE /opt/page-agent/

EXPOSE 9999 9998
CMD ["node", "/opt/page-agent/page-agent-mcp-server.cjs", "--host", "0.0.0.0", "--state-dir", "/data/page-agent"]
