# Stage 1: Build & Production Dependencies
FROM node:20-alpine AS base

WORKDIR /app

# Install system dependencies if required
RUN apk add --no-cache libc6-compat

# Copy package files
COPY package*.json ./

# Install only production dependencies
RUN npm ci --only=production && npm cache clean --force

# Copy application source code
COPY . .

# Set environment
ENV NODE_ENV=production
ENV PORT=3000

# Expose backend port
EXPOSE 3000

# Run without root privileges
USER node

# Health check using the newly enhanced endpoint
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://localhost:3000/api/health || exit 1

# Start server
CMD ["node", "server.js"]
