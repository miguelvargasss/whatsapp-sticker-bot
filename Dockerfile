FROM node:24-bookworm-slim

ENV NODE_ENV=production
WORKDIR /app

# Debian's FFmpeg includes the WebP and Opus encoders used by the bot.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/* \
    && ffmpeg -hide_banner -encoders 2>/dev/null | grep -Eq '^[[:space:]]*V[A-Z.]{5}[[:space:]]+libwebp[[:space:]]' \
    && ffmpeg -hide_banner -encoders 2>/dev/null | grep -Eq '^[[:space:]]*A[A-Z.]{5}[[:space:]]+libopus[[:space:]]'

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY src/ ./src/
RUN mkdir -p /app/auth_info /app/data && chown -R node:node /app

USER node
CMD ["node", "src/index.js"]
