FROM node:22-alpine

WORKDIR /app

# Copy dependency definitions
COPY package*.json ./

# Install production dependencies
RUN npm ci --only=production

# Copy application source
COPY server/ ./server/
COPY web/ ./web/

# Expose server port
EXPOSE 8035

ENV NODE_ENV=production
ENV PORT=8035

# Start server
CMD ["node", "server/server.js"]
