FROM node:22-bookworm-slim AS viewer
WORKDIR /viewer
COPY viewer/package.json viewer/package-lock.json ./
RUN npm ci
COPY viewer/viewer.js ./
RUN npm run build

# Playwright's image already carries Chromium's system dependencies.
FROM mcr.microsoft.com/playwright/python:v1.63.0-noble

RUN apt-get update && apt-get install -y --no-install-recommends x11vnc xvfb procps && rm -rf /var/lib/apt/lists/*
RUN useradd --create-home --user-group browser

COPY --from=ghcr.io/astral-sh/uv:0.8 /uv /usr/local/bin/uv
WORKDIR /app
COPY pyproject.toml uv.lock .python-version ./
RUN uv sync --frozen --no-dev && uv run playwright install chromium
COPY *.py start.sh browser.sh ./
RUN chmod 755 /app/browser.sh
# Playwright's Chromium reads managed policy from this directory on Linux.
# chrome://, file://, devtools:// and view-source: are blocked, and DevTools is off.
COPY chromium-policy.json /etc/chromium/policies/managed/changuito.json
COPY chromium-policy.json /etc/opt/chrome/policies/managed/changuito.json
COPY viewer/index.html ./viewer/index.html
COPY --from=viewer /viewer/dist ./viewer/dist

ENV PORT=8080
ENV MANUAL_CHROMIUM_WRAPPER=/app/browser.sh
# Replace any base entrypoint that also starts Xvfb. This script is the one start.
ENTRYPOINT ["sh", "/app/start.sh"]
