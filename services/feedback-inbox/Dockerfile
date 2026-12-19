FROM node:26-alpine
WORKDIR /app
COPY server.mjs ./server.mjs
ENV NODE_ENV=production
EXPOSE 8080
CMD ["node", "server.mjs"]
