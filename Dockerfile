# Use a Node.js base image
FROM node:22-slim

# Install dependencies for Puppeteer/Chromium
RUN apt-get update && apt-get install -y \
    wget \
    gnupg \
    ca-certificates \
    procps \
    libnss3 \
    libatk1.0-0 \
    libatk-bridge2.0-0 \
    libcups2 \
    libdrm2 \
    libxcomposite1 \
    libxdamage1 \
    libxext6 \
    libxfixes3 \
    libxrandr2 \
    libgbm1 \
    libasound2 \
    libpangocairo-1.0-0 \
    libpango-1.0-0 \
    --no-install-recommends \
    && rm -rf /var/lib/apt/lists/*

# Set working directory
WORKDIR /app

# Copy package files
COPY package*.json ./

# Install dependencies
# We also install puppeteer explicitly to ensure it's available for the screenshot function
RUN npm install && npm install puppeteer

# Copy application files
COPY . .

# Expose the port (matches Number(process.env.PORT || 8787))
EXPOSE 8787

# Command to run the application
CMD ["node", "server.mjs"]
