ARG RUNTIME_IMAGE=page-agent-runtime:latest
FROM ${RUNTIME_IMAGE} AS page-agent
USER root

COPY . /opt/page-agent/extension/
COPY docker/start.cjs /opt/page-agent/start.cjs
COPY docker/selkies.cjs docker/openbox.xml /opt/page-agent/
RUN mkdir -p /data/page-agent

EXPOSE 10000 9999 9998
CMD ["flock", "--nonblock", "--no-fork", "/data/page-agent/browser.lock", "node", "/opt/page-agent/start.cjs"]
