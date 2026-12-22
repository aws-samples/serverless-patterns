FROM node:24-slim

ENV NODE_ENV=production
WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev && npm cache clean --force

COPY index.ts ./

USER node
CMD ["node", "index.ts"]
