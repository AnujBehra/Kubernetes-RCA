FROM node:20-alpine

WORKDIR /app

# Copy shared package and install dependencies
COPY shared/package*.json ./shared/
RUN cd shared && npm install --omit=dev

# Copy user-service package and install dependencies
COPY services/user-service/package*.json ./services/user-service/
RUN cd services/user-service && npm install --omit=dev

# Copy source code
COPY shared ./shared
COPY services/user-service ./services/user-service

WORKDIR /app/services/user-service

ENV NODE_ENV=production
ENV PORT=3001

EXPOSE 3001

HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD wget --quiet --tries=1 --spider http://localhost:3001/health || exit 1

CMD ["node", "src/index.js"]
