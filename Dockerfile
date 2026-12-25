FROM apify/actor-node-playwright-chrome:22-1.66.1

COPY --chown=myuser:myuser package*.json ./

RUN npm --quiet set progress=false \
    && npm ci --omit=dev --omit=optional \
    && echo "Installed NPM packages:" \
    && (npm list --omit=dev --all || true) \
    && rm -rf ~/.npm

COPY --chown=myuser:myuser . ./

CMD npm start --silent
