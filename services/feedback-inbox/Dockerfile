FROM node:26.10.0-alpine@sha256:0b36e8c136b94cd4fcf02188228e76c31ad5872eef3fec8cbd2eee500cfd9e80
WORKDIR /app
COPY server.mjs ./server.mjs
RUN addgroup -S inbox && adduser -S inbox -G inbox
USER inbox
ENV NODE_ENV=production
EXPOSE 8080
CMD ["node", "server.mjs"]
