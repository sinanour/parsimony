# Parsimony in one container: the API also serves the web app. Use it behind a TLS-terminating proxy
# (Fly.io, Caddy, a NAS's reverse proxy, ...). Build from the repository root:
#   docker build -f deployment/dockerfiles/Dockerfile -t parsimony .
# Run:
#   docker run -p 3001:3001 -v parsimony-data:/data parsimony
# (The two-container nginx setup used by the deploy CLI is Dockerfile.backend + Dockerfile.frontend.)

FROM node:24-alpine AS web
WORKDIR /app
COPY package.json package-lock.json ./
COPY backend-api/package.json backend-api/package.json
COPY web-frontend/package.json web-frontend/package.json
RUN npm ci --workspace web-frontend --include-workspace-root=false
COPY shared shared
COPY web-frontend web-frontend
RUN npm run build --workspace web-frontend && find web-frontend/dist -name '*.map' -delete

FROM node:24-alpine
# tini forwards signals to node as PID 1; su-exec drops root after fixing /data ownership.
RUN apk add --no-cache tini su-exec \
 && addgroup -S -g 1001 parsimony \
 && adduser -S -D -H -u 1001 -G parsimony parsimony

WORKDIR /app
COPY package.json package-lock.json ./
COPY backend-api/package.json backend-api/package.json
COPY web-frontend/package.json web-frontend/package.json
RUN npm ci --omit=dev --workspace backend-api --include-workspace-root=false && npm cache clean --force

COPY shared shared
COPY backend-api/package.json backend-api/tsconfig.json backend-api/
COPY backend-api/src backend-api/src
COPY --from=web /app/web-frontend/dist web-frontend/dist
COPY deployment/dockerfiles/backend-entrypoint.sh /usr/local/bin/backend-entrypoint.sh
RUN chmod 0755 /usr/local/bin/backend-entrypoint.sh && mkdir -p /data && chown parsimony:parsimony /data

# TRUST_PROXY stays false: set it to true only behind a proxy that overwrites X-Real-IP (see README).
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3001 \
    DATA_DIR=/data \
    WEB_DIST=/app/web-frontend/dist

VOLUME /data
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT}/api/health" || exit 1
ENTRYPOINT ["/sbin/tini", "--", "/usr/local/bin/backend-entrypoint.sh"]
CMD ["node", "--disable-warning=ExperimentalWarning", "--import", "tsx", "backend-api/src/index.ts"]
