# A tag da imagem deve ser igual à versão do pacote "playwright" (package.json): a imagem já traz
# os navegadores dessa versão, então não é preciso rodar "playwright install".
FROM mcr.microsoft.com/playwright:v1.65.2-jammy

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .
RUN npx prisma generate && npm run build

# Bot runs as non-root
RUN adduser --disabled-password --gecos "" botuser
USER botuser

CMD ["node", "dist/runBot.js"]
