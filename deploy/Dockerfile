FROM node:24-bookworm-slim

# Install Python 3, venv, and ffmpeg (for standalone JPEG snapshots + optional go2rtc RTSP publishing)
RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 \
      python3-venv \
      ffmpeg \
      ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json pyproject.toml requirements.txt ./
RUN python3 -m venv /app/.venv \
    && /app/.venv/bin/pip install --no-cache-dir --upgrade pip \
    && /app/.venv/bin/pip install --no-cache-dir -r requirements.txt

COPY src ./src

# Run as unprivileged user
RUN useradd --system --no-create-home --uid 10001 viewer \
    && chown -R viewer:viewer /app
USER viewer

ENV NODE_ENV=production \
    BIND_HOST=0.0.0.0 \
    PORT=8865 \
    PYTHON_BIN=/app/.venv/bin/python \
    FFMPEG_BIN=/usr/bin/ffmpeg

EXPOSE 8865

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8865)+'/api/status').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"

CMD ["node", "src/server.mjs"]
