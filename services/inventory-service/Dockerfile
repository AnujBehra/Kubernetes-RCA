FROM node:20-alpine

WORKDIR /app

# Copy shared package and install dependencies
COPY shared/package*.json ./shared/
RUN cd shared && npm install --omit=dev

# Copy inventory-service package and install dependencies
COPY services/inventory-service/package*.json ./services/inventory-service/
RUN cd services/inventory-service && npm install --omit=dev

# Copy source code
COPY shared ./shared
COPY services/inventory-service ./services/inventory-service

WORKDIR /app/services/inventory-service

ENV NODE_ENV=production
ENV PORT=3003

EXPOSE 3003

HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD wget --quiet --tries=1 --spider http://localhost:3003/health || exit 1

CMD ["node", "src/index.js"]
