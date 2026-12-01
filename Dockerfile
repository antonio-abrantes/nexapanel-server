FROM node:24.20.0-slim AS web-build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --include=dev --no-audit --no-fund
COPY contracts/ ./contracts/
COPY src/ ./src/
COPY web/ ./web/
RUN npm run contract:verify && npm run web:build

FROM node:24.20.0-slim
WORKDIR /app
ENV NODE_ENV=production NEXAPANEL_DATA_DIR=/app/.data NEXAPANEL_PORT=8787
COPY --from=web-build /app/package.json ./
COPY --from=web-build /app/contracts/ ./contracts/
COPY --from=web-build /app/src/ ./src/
COPY --from=web-build /app/web/dist/ ./web/dist/
COPY docker/healthcheck.mjs ./docker/
RUN install -d -m 0700 -o node -g node /app/.data
USER node
VOLUME ["/app/.data"]
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s \
    CMD ["node", "docker/healthcheck.mjs"]
CMD ["node", "src/main.ts"]
