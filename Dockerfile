# ---- build the web app ----
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci
COPY web web
RUN npm run build -w web

# ---- runtime: Node (runs TypeScript natively) + ffmpeg for iPhone-compatible remuxing ----
FROM node:24-alpine
RUN apk add --no-cache ffmpeg tzdata
WORKDIR /app
ENV NODE_ENV=production \
    DATA_DIR=/data \
    PORT=8787
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci --omit=dev -w server && npm cache clean --force
COPY server/src server/src
COPY --from=build /app/web/dist web/dist
VOLUME /data
EXPOSE 8787
CMD ["node", "--disable-warning=ExperimentalWarning", "server/src/index.ts"]
