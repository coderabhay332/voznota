FROM mcr.microsoft.com/playwright:v1.40.0-jammy

WORKDIR /app

# Install dependencies
COPY package.json package-lock.json ./
RUN npm ci

# Install Chromium with required flags support
RUN npx playwright install chromium --with-deps

COPY . .
RUN npx prisma generate && npm run build

# Bot runs as non-root
RUN adduser --disabled-password --gecos "" botuser
USER botuser

CMD ["node", "dist/runBot.js"]
