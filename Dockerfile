FROM node:26-alpine
# Alpine publishes security fixes (openssl, zlib, ...) before a new node
# image comes out. Waiting for the image would mean shipping known CVEs, so
# take the fixed packages at build time. That makes builds less repeatable,
# which is why hadolint's DL3017 is switched off for this line.
# hadolint ignore=DL3017
RUN apk upgrade --no-cache
# Install exactly what package-lock.json pins. "npm install" without the
# lockfile resolved fresh versions on every build, so a compromised or
# broken release of any dependency could end up in the image unnoticed.
WORKDIR /app/backend
COPY backend/package.json backend/package-lock.json ./
# --ignore-scripts: no dependency gets to run its own install script. Only two
# have one: ssh2 tries to compile optional native crypto for SSH (Servedash
# talks to Docker over the socket, never SSH, and ssh2 falls back to plain JS
# anyway), and protobufjs prints a version-scheme warning. Neither is needed.
# npm itself is only needed to install. Remove it from the image that runs:
# Servedash never calls it, and its own bundled dependencies (undici, glob,
# ...) are where image scanners found most of the CVEs.
RUN npm ci --omit=dev --ignore-scripts \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx /root/.npm
WORKDIR /app
COPY backend/ ./backend/
COPY frontend/ ./frontend/
EXPOSE 3000
# Also in docker-compose.yml; this one covers plain "docker run". With a
# password set, / redirects to /login, which wget follows and gets a 200.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["sh", "-c", "wget -q --spider \"http://127.0.0.1:${PORT:-3000}/\" || exit 1"]
CMD ["node", "backend/server.js"]
