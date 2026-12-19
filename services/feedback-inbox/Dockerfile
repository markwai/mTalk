FROM node:26.1.0-alpine3.21
WORKDIR /app
COPY server.mjs ./server.mjs
RUN addgroup -S inbox && adduser -S inbox -G inbox
USER inbox
ENV NODE_ENV=production
EXPOSE 8080
CMD ["node", "server.mjs"]
