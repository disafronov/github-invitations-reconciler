# A plain Node service: no dependencies are installed at build time, the
# native fetch is the only HTTP client.
FROM node:26.15-alpine3.25

LABEL org.opencontainers.image.title="github-invitations-reconciler" \
      org.opencontainers.image.description="Accepts trusted GitHub repository invitations" \
      org.opencontainers.image.source="https://github.com/disafronov/github-invitations-reconciler" \
      org.opencontainers.image.licenses="Apache-2.0"

WORKDIR /app

COPY package.json ./
COPY src ./src

USER node

ENTRYPOINT ["node", "src/index.js"]
