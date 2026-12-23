FROM node:24-alpine AS base
WORKDIR /app
# Corepack installs the pnpm version that package.json names.
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
COPY package.json pnpm-lock.yaml ./

FROM base AS build
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN pnpm build

FROM base AS dependencies
RUN pnpm install --frozen-lockfile --prod

FROM node:24-alpine
WORKDIR /app
# Also makes the server listen on all interfaces of the container.
ENV NODE_ENV=production
COPY --from=dependencies /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
USER node
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
	CMD wget -qO /dev/null "http://127.0.0.1:${PORT:-3001}/health" || exit 1
CMD ["node", "dist/src/index.js"]
