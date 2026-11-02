FROM node:20-alpine

WORKDIR /app

# Copy shared package and install dependencies
COPY shared/package*.json ./shared/
RUN cd shared && npm install --omit=dev

# Copy api-gateway package and install dependencies
COPY services/api-gateway/package*.json ./services/api-gateway/
RUN cd services/api-gateway && npm install --omit=dev

# Copy source code
COPY shared ./shared
COPY services/api-gateway ./services/api-gateway

WORKDIR /app/services/api-gateway

ENV NODE_ENV=production
ENV PORT=3000

EXPOSE 3000

HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
  CMD wget --quiet --tries=1 --spider http://localhost:3000/health || exit 1

CMD ["node", "src/index.js"]
