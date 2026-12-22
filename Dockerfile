FROM node:26-alpine

RUN apk add --no-cache git make bash coreutils
RUN corepack enable && corepack prepare pnpm@12.11.2 --activate

WORKDIR /app

COPY vendor/incident-lab/package.json vendor/incident-lab/pnpm-lock.yaml /tmp/incident-lab/
RUN mkdir -p /opt/incident-pnpm-store \
  && cd /tmp/incident-lab \
  && pnpm install --frozen-lockfile --ignore-scripts --store-dir /opt/incident-pnpm-store

ENV APP_PNPM_STORE=/opt/incident-pnpm-store

COPY package.json pnpm-lock.yaml* ./
RUN pnpm install --frozen-lockfile=false

COPY . .
RUN pnpm build

EXPOSE 8080
CMD ["make", "start"]
