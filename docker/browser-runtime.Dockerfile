ARG MCP_SERVER_IMAGE=page-agent-server:latest
FROM ${MCP_SERVER_IMAGE} AS browser-runtime
USER root

ARG PLAYWRIGHT_VERSION=1.64.1
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/browsers

# Ubuntu's chromium-browser package is a Snap launcher. Use the Chromium build
# distributed by Playwright, including the full browser needed for extensions.
RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
       libasound2 libatk-bridge2.0-0 libatk1.0-0 libatspi2.0-0 libcairo2 libcups2 libdbus-1-3 \
       libdrm2 libgbm1 libglib2.0-0 libnspr4 libnss3 libpango-1.0-0 libwayland-client0 libx11-6 \
       libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 \
       libxrandr2 libxtst6 libgtk-3-0 fonts-liberation fonts-noto-cjk fonts-noto-color-emoji util-linux \
    && rm -rf /var/lib/apt/lists/* \
    && npm install --prefix /opt/browser --omit=dev --ignore-scripts "playwright@${PLAYWRIGHT_VERSION}" \
    && node /opt/browser/node_modules/playwright/cli.js install chromium --no-shell

RUN apt-get update --error-on=any \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
       xvfb openbox x11-utils scrot python3-venv libpulse0 libopus0 libva2 libva-drm2 libva-x11-2 libxkbfile1 \
    && rm -rf /var/lib/apt/lists/*
RUN python3 -m venv /opt/selkies \
    && /opt/selkies/bin/pip install --no-cache-dir --no-compile --only-binary=:all: pip==25.3
RUN curl -fL --retry 3 --retry-all-errors https://github.com/selkies-project/selkies/releases/download/2.1.0/selkies-2.1.0-py3-none-any.whl -o /tmp/selkies-2.1.0-py3-none-any.whl \
    && printf '%s  /tmp/selkies-2.1.0-py3-none-any.whl\n' 8bde6207ca921cb2f38c3204fafe18d40b5578165894818ae1ca9e46fca7b966 | sha256sum -c - \
    && /opt/selkies/bin/pip install --no-cache-dir --no-compile --only-binary=:all: /tmp/selkies-2.1.0-py3-none-any.whl \
    && rm /tmp/selkies-2.1.0-py3-none-any.whl

# Selkies 2.1.0 must resume a paused capture when another controller joins.
COPY selkies-2.1.0.patch /tmp/selkies-2.1.0.patch
RUN cd /opt/selkies/lib/python*/site-packages \
    && git apply /tmp/selkies-2.1.0.patch \
    && rm /tmp/selkies-2.1.0.patch
