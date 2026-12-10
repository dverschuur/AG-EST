FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY api ./api
COPY contracts ./contracts
COPY core ./core
COPY db ./db
COPY mocks ./mocks
RUN npm run build && npm prune --omit=dev --no-audit

FROM ghcr.io/n8n-io/n8n:2.49.9
WORKDIR /app
ENV PORT=10000 \
    N8N_PORT=5678 \
    N8N_LISTEN_ADDRESS=127.0.0.1 \
    N8N_DISABLE_UI=true \
    N8N_TEMPLATES_ENABLED=false \
    N8N_RUNNERS_MODE=external \
    NODES_INCLUDE='["n8n-nodes-base.webhook","n8n-nodes-base.httpRequest","n8n-nodes-base.respondToWebhook"]' \
    N8N_DIAGNOSTICS_ENABLED=false \
    N8N_VERSION_NOTIFICATIONS_ENABLED=false \
    N8N_COMMUNITY_PACKAGES_ENABLED=false \
    EXECUTIONS_DATA_SAVE_ON_SUCCESS=none \
    EXECUTIONS_DATA_SAVE_ON_ERROR=none \
    EXECUTIONS_DATA_SAVE_ON_PROGRESS=false \
    GENERIC_TIMEZONE=America/Caracas \
    TZ=America/Caracas
COPY --from=build /app/dist ./dist
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/package.json ./
COPY prompts ./prompts
COPY n8n ./n8n
EXPOSE 10000
ENTRYPOINT ["tini", "-g", "--"]
CMD ["/bin/sh", "/app/n8n/start.sh"]
