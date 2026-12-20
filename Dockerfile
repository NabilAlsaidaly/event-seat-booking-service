FROM node:24-bookworm-slim
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY package*.json ./
RUN npm ci --no-fund --no-audit
COPY . .
RUN npm run build && npm run web:build
USER node
CMD ["node", "dist/api.js"]
