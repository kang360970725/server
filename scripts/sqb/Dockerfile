FROM node:22-bookworm-slim
ENV NODE_ENV=production TZ=Asia/Shanghai PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
WORKDIR /worker
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npx playwright install --with-deps chromium --only-shell && rm -rf /var/lib/apt/lists/*
COPY auth.cjs browser.cjs worker.cjs ./
USER node
EXPOSE 8080
CMD ["node","worker.cjs"]
