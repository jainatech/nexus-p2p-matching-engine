FROM node:20-alpine

# Set working directory
WORKDIR /app

# Copy package files and install dependencies
COPY package*.json ./
RUN npm ci --only=production

# Copy application source
COPY src/ ./src/

# Expose peer ports
EXPOSE 1337 1338

# Default entry point
ENTRYPOINT ["node", "src/index.js"]
