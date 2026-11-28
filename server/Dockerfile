FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
RUN apk add --no-cache ffmpeg
COPY api.js worker.js db.js jobs.js google.js queue-client.js env.js drive-media.js assemblyai.js transcribe.js google-doc.js mail.js ./
EXPOSE 3000
CMD ["node", "api.js"]
