# Hosted Room Planner: one container serves the built web app and the API (PUBLIC_MODE on).
# Build:  docker build -t room-planner .
# Run:    docker run -p 8080:8080 -e ANTHROPIC_API_KEY=sk-ant-... room-planner
# See docs/DEPLOY.md for the settings.

FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production \
    PUBLIC_MODE=1 \
    STATIC_DIR=dist \
    PORT=8080
COPY package.json package-lock.json ./
# tsx runs the TypeScript server directly, so dev dependencies stay installed.
RUN npm ci --no-audit --no-fund && npm cache clean --force
COPY tsconfig.json ./
COPY server ./server
COPY src/shared ./src/shared
COPY src/lib ./src/lib
COPY --from=build /app/dist ./dist
USER node
EXPOSE 8080
CMD ["npx", "tsx", "server/index.ts"]
