# GPS jamming MCP app: printed Go CLI (data + analytics) + mcp-use server (views, events, skills).
FROM golang:1.26 AS cli
WORKDIR /src/cli
COPY cli/ .
RUN CGO_ENABLED=0 go build -trimpath -o /out/gpsjam-pp-cli ./cmd/gpsjam-pp-cli \
 && CGO_ENABLED=0 go build -trimpath -o /out/gpsjam-pp-mcp ./cmd/gpsjam-pp-mcp

FROM node:22-slim AS app
WORKDIR /src/app
COPY app/package.json app/package-lock.json ./
RUN npm ci
COPY app/ .
RUN npm run build

FROM node:22-slim
WORKDIR /srv/app
COPY --from=app /src/app /srv/app
COPY --from=cli /out/ /usr/local/bin/
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    GPSJAM_CLI=/usr/local/bin/gpsjam-pp-cli \
    GPSJAM_HOME=/data
VOLUME /data
EXPOSE 3000
CMD ["npm", "start"]
