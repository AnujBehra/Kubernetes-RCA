FROM node:20-alpine

WORKDIR /app

# Copy shared package and install dependencies
COPY shared/package*.json ./shared/
RUN cd shared && npm install --omit=dev

# Copy order-service package and install dependencies
COPY services/order-service/package*.json ./services/order-service/
RUN cd services/order-service && npm install --omit=dev

# Copy source code
COPY shared ./shared
COPY services/order-service ./services/order-service

WORKDIR /app/services/order-service

ENV NODE_ENV=production
ENV PORT=3002

EXPOSE 3002

HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD wget --quiet --tries=1 --spider http://localhost:3002/health || exit 1

CMD ["node", "src/index.js"]
