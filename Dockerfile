FROM node:22-slim

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm ci --omit=dev --no-audit --no-fund || npm install --omit=dev --no-audit --no-fund

COPY server ./server
COPY public ./public

ENV NODE_ENV=production
ENV PORT=5090
ENV DATA_DIR=/var/data

RUN mkdir -p /var/data

EXPOSE 5090

CMD ["node", "server/index.js"]
