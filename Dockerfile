# ---- build the web app ----
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci
COPY web web
RUN npm run build -w web

# ---- whisper.cpp + English model for live captions ----
FROM alpine:3.22 AS whisper
RUN apk add --no-cache build-base cmake git curl
ARG WHISPER_VERSION=v1.7.6
RUN git clone --depth 1 --branch ${WHISPER_VERSION} https://github.com/ggml-org/whisper.cpp /src \
 && cmake -S /src -B /build -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF -DGGML_OPENMP=OFF -DWHISPER_BUILD_TESTS=OFF \
 && cmake --build /build -j --target whisper-cli \
 && cp /build/bin/whisper-cli /usr/local/bin/whisper-cli
RUN curl -fsSL -o /ggml-base.en.bin https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin

# ---- runtime: Node (runs TypeScript natively) + ffmpeg for iPhone-compatible remuxing ----
FROM node:24-alpine
RUN apk add --no-cache ffmpeg tzdata su-exec
COPY --from=whisper /usr/local/bin/whisper-cli /usr/local/bin/whisper-cli
COPY --from=whisper /ggml-base.en.bin /opt/whisper/ggml-base.en.bin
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
COPY --chmod=755 docker-entrypoint.sh /usr/local/bin/lumen-entrypoint.sh
RUN mkdir -p /data && chown node:node /data
VOLUME /data
EXPOSE 8787
# Starts as root just to fix /data ownership, then runs the app as "node" (see docker-entrypoint.sh).
ENTRYPOINT ["/usr/local/bin/lumen-entrypoint.sh"]
CMD ["node", "--disable-warning=ExperimentalWarning", "server/src/index.ts"]
