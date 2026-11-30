FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json tsconfig.build.json ./
COPY packages/schema/package.json packages/schema/tsconfig.json packages/schema/
COPY packages/search/package.json packages/search/tsconfig.json packages/search/
COPY packages/service/package.json packages/service/tsconfig.json packages/service/
RUN npm ci

COPY packages/schema/src packages/schema/src
COPY packages/search/src packages/search/src
COPY packages/service/src packages/service/src
RUN npm run build

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=8787

COPY --from=builder /app/package.json /app/package-lock.json ./
COPY --from=builder /app/packages/schema/package.json packages/schema/package.json
COPY --from=builder /app/packages/schema/dist packages/schema/dist
COPY --from=builder /app/packages/search/package.json packages/search/package.json
COPY --from=builder /app/packages/search/dist packages/search/dist
COPY --from=builder /app/packages/service/package.json packages/service/package.json
COPY --from=builder /app/packages/service/dist packages/service/dist
RUN npm ci --omit=dev

USER node
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=3s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8787) + '/v1/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "packages/service/dist/bin.js"]
