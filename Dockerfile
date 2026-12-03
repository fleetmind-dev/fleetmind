# Fleetmind conductor image.
#   docker build -t fleetmind-conductor .
# See docker-compose.yml and docs/INSTALL.md for running it.

# --- build: install with the lockfile, bundle both apps --------------------------------------
FROM node:22-bookworm-slim AS build
WORKDIR /src
# better-sqlite3 has no prebuilt binary for this version: node-gyp compiles it.
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/* \
  && corepack enable
COPY . .
RUN pnpm install --frozen-lockfile && node scripts/bundle.mjs all
# Only what runs, in the repository layout the conductor expects: its bundle, migrations and web files,
# the node agent bundle and install script it serves to new nodes (both found relative to the
# conductor bundle), and the native SQLite module, compiled above for this same base image.
RUN mkdir -p /out/apps/conductor /out/apps/node /out/scripts /out/node_modules \
  && cp -r apps/conductor/dist apps/conductor/migrations apps/conductor/web /out/apps/conductor/ \
  && cp -r apps/node/dist /out/apps/node/ \
  && cp scripts/install-node.sh /out/scripts/ \
  && cp -rL apps/conductor/node_modules/better-sqlite3 /out/node_modules/

# --- runtime ---------------------------------------------------------------------------------
FROM node:22-bookworm-slim
ENV NODE_ENV=production \
  FLEETMIND_CONFIG=/data/config.yaml \
  FLEETMIND_CONDUCTOR_DATA_DIR=/data \
  FLEETMIND_CONDUCTOR_LISTEN=0.0.0.0:8787 \
  FLEETMIND_WEB_BIND=0.0.0.0:8788
COPY --from=build /out /app
# git for the context store's history, its mirror and the git backup target.
RUN apt-get update \
  && apt-get install -y --no-install-recommends git openssh-client ca-certificates \
  && rm -rf /var/lib/apt/lists/*
RUN printf '#!/bin/sh\nexec node /app/apps/conductor/dist/fleetmind.mjs "$@"\n' \
    > /usr/local/bin/fleetmind \
  && chmod 755 /usr/local/bin/fleetmind \
  && mkdir -p /data \
  && chown node:node /data \
  && chmod 700 /data
# The unprivileged user that comes with the Node.js image.
USER node
WORKDIR /data
# Database, vault, vault key file (unless FLEETMIND_VAULT_KEY is set), config, admin socket.
VOLUME /data
EXPOSE 8787 8788
HEALTHCHECK --interval=30s --timeout=5s \
  CMD node -e "fetch('http://127.0.0.1:8787/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
ENTRYPOINT ["fleetmind"]
CMD ["serve"]
