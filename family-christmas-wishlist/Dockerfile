# Family Christmas Wishlist - one small container.
# Mount a persistent disk or volume at /data so wishes survive restarts and redeploys.
FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server.js ./
COPY lib ./lib
COPY public ./public
ENV NODE_ENV=production \
    PORT=3000 \
    DATA_DIR=/data
# Runs as the default (root) user on purpose: several hosts mount volumes owned by
# root, and a non-root user could not write the wishlist to them.
EXPOSE 3000
CMD ["node", "server.js"]
