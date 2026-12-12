FROM node:20-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg git ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

ENV FFMPEG_BIN=/usr/bin/ffmpeg
ENV FFMPEG_PATH=/usr/bin/ffmpeg

COPY package*.json ./
COPY scripts ./scripts
RUN git config --global url."https://github.com/".insteadOf "ssh://git@github.com/" \
    && git config --global url."https://github.com/".insteadOf "git@github.com:" \
    && npm install --omit=dev \
    && npm cache clean --force

COPY core ./core
COPY public ./public
COPY server.js index.js ./

RUN mkdir -p /data/sesi_login /app/sesi_login \
    && chmod -R 777 /data /app

ENV NODE_ENV=production
ENV NODE_OPTIONS="--max-old-space-size=384"
ENV PORT=7860
ENV HOST=0.0.0.0

EXPOSE 7860

CMD ["node", "--no-warnings", "server.js"]
