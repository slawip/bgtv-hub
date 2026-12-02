FROM node:24-alpine

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY index.js scraper.js iptv-bridge.js monitor.js dashboard.html ./
COPY scripts ./scripts
COPY public ./public

# Download channel logos at build time so the container is self-contained.
# If the source is unreachable, the build still succeeds and remote logos are used.
RUN node scripts/download-images.js || echo "Logo download failed; remote logos will be used."

# Run as the unprivileged "node" user; it needs to write the catalogue cache in /app.
RUN chown node:node /app
USER node

EXPOSE 7000 7001

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -q --spider "http://127.0.0.1:${PORT:-7000}/manifest.json" || exit 1

CMD ["node", "index.js"]
