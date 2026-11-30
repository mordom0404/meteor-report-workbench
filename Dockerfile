FROM node:24-bookworm-slim

ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund

COPY server.js config.json ./
COPY lib ./lib
COPY public ./public
COPY contract ./contract

RUN mkdir -p /data && chown -R node:node /app /data

USER node
ENV MMA_TEST_DATA_DIR=/data
ENV MMA_TEST_HOST=0.0.0.0
ENV PORT=8787

EXPOSE 8787
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8787/v1/health').then(function(r){process.exit(r.ok?0:1)}).catch(function(){process.exit(1)})"

CMD ["node", "--disable-warning=ExperimentalWarning", "server.js"]
