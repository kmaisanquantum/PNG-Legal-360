# syntax=docker/dockerfile:1

FROM node:22-bookworm-slim AS build
WORKDIR /app
ENV NODE_ENV=development PRISMA_HIDE_UPDATE_MESSAGE=1
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY prisma ./prisma
COPY src ./src
COPY tsconfig.json tsconfig.build.json ./
# prisma generate needs a datasource URL but not a live database.
ENV DATABASE_URL="postgresql://build:build@localhost:5432/build"
RUN npx --no-install prisma generate && npx --no-install tsc -p tsconfig.build.json

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production PRISMA_HIDE_UPDATE_MESSAGE=1 PORT=3000 \
    PGDATA=/var/lib/postgresql/data/pg
RUN apt-get update \
 && apt-get install -y --no-install-recommends postgresql curl ca-certificates openssl gosu \
 && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY prisma ./prisma
COPY public ./public
COPY scripts ./scripts
COPY --from=build /app/dist ./dist
# Needed only for `prisma generate`; cleared so a missing DATABASE_URL fails loudly at boot.
ENV DATABASE_URL="postgresql://build:build@localhost:5432/build"
RUN npx --no-install prisma generate \
 && chmod +x scripts/*.sh \
 && chown -R node:node /app \
 && mkdir -p /var/lib/postgresql/data/pg \
 && chown -R node:node /var/lib/postgresql
ENV DATABASE_URL=""
# The image starts as root only so the entrypoint can make a pre-existing
# root-owned data volume writable, then immediately drops to node via gosu.
# PostgreSQL and the API always run as node; nothing long-running runs as root.
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=180s --retries=6 \
  CMD gosu node curl -fsS "http://127.0.0.1:${PORT:-3000}/api/health" >/dev/null || exit 1
CMD ["./scripts/entrypoint.sh"]
