FROM node:22-slim
WORKDIR /srv/feed
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY *.mjs ./
ENV PORT=8787 ADSB_DB=/srv/feed/data/adsb.sqlite
VOLUME /srv/feed/data
EXPOSE 8787
# FEED_MODE=server (synthetic, or CSV with GPSJAM_CSV_DIR) or adsb (live ADS-B)
ENV FEED_MODE=server
CMD ["sh", "-c", "exec node --no-warnings ${FEED_MODE}.mjs"]
