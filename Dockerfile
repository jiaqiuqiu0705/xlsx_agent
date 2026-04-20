FROM node:20-bookworm-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY pi-mono/package.json pi-mono/package-lock.json ./pi-mono/
RUN npm ci --prefix ./pi-mono

COPY tsconfig.json ./
COPY src ./src
COPY web ./web
COPY pi-mono ./pi-mono

RUN npm run build

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3000
ENV KB_DIR=/data/kb

EXPOSE 3000

CMD ["node", "dist/web-server.js"]
