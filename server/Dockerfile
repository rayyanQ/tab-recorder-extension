FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY api.js worker.js db.js jobs.js google.js queue-client.js env.js ./
EXPOSE 3000
CMD ["node", "api.js"]
