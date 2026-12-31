FROM node:22.19.0-bookworm-slim

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

COPY --chown=node:node index.js ./
COPY --chown=node:node middleware ./middleware
COPY --chown=node:node models ./models
COPY --chown=node:node routes ./routes
COPY --chown=node:node utils ./utils
COPY --chown=node:node test ./test
COPY --chown=node:node data ./data
COPY --chown=node:node seedBoundaries.js ./

USER node
EXPOSE 5000
CMD ["node", "index.js"]
