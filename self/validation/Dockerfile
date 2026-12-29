FROM node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
 && git init --bare --object-format=sha256 /tmp/probe && rm -rf /tmp/probe /var/lib/apt/lists/*
WORKDIR /opt/self
COPY --chmod=644 package.json package-lock.json ./
RUN --mount=type=bind,from=npmcache,target=/npm-cache npm ci --offline --cache=/npm-cache --ignore-scripts --no-audit --no-fund
COPY self/validation/check self/validation/format /usr/local/bin/
RUN chmod 755 /usr/local/bin/check /usr/local/bin/format
COPY --chmod=755 self/validation/docker /opt/mock/docker
