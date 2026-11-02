FROM node:20-alpine

WORKDIR /app

# Copy shared package and install dependencies
COPY shared/package*.json ./shared/
RUN cd shared && npm install --omit=dev

# Copy payment-service package and install dependencies
COPY services/payment-service/package*.json ./services/payment-service/
RUN cd services/payment-service && npm install --omit=dev

# Copy source code
COPY shared ./shared
COPY services/payment-service ./services/payment-service

WORKDIR /app/services/payment-service

ENV NODE_ENV=production
ENV PORT=3004

EXPOSE 3004

HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD wget --quiet --tries=1 --spider http://localhost:3004/health || exit 1

CMD ["node", "src/index.js"]
