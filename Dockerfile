FROM node:24-bookworm-slim AS base
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-fund --no-audit \
    && npm cache clean --force \
    && mkdir -p /var/lib/aps-copilot \
    && chown node:node /var/lib/aps-copilot
COPY src/ src/
COPY examples/schedule.json examples/
ENV NODE_ENV=production APS_HOST=0.0.0.0 PORT=3088 \
    APS_CONFIG=/var/lib/aps-copilot/sites.json APS_DATA_DIR=/var/lib/aps-copilot

FROM base AS ocean-demo
RUN apt-get update && apt-get install -y --no-install-recommends openssl && apt-get clean
COPY ocean/ ocean/
ENV OCEAN_DEMO_HOST=0.0.0.0 OCEAN_DEMO_DIR=/var/lib/aps-copilot
USER node
EXPOSE 3090
HEALTHCHECK --interval=30s --timeout=5s --start-period=8s --retries=3 \
    CMD ["node","-e","fetch('http://127.0.0.1:3090/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "--max-old-space-size=640", "ocean/demo.js"]

FROM base AS copilot
USER node
EXPOSE 3088
HEALTHCHECK --interval=30s --timeout=5s --start-period=8s --retries=3 \
    CMD ["node","-e","fetch('http://127.0.0.1:3088/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "--max-old-space-size=2048", "src/server.js"]
