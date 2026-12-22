PORT ?= 8080
HOST ?= 0.0.0.0
APP_PNPM_STORE ?= $(CURDIR)/var/pnpm-store
export APP_PNPM_STORE

.PHONY: setup start test lint build investigate
setup:
	pnpm install --frozen-lockfile=false
	pnpm build

build:
	pnpm build

start:
	node --env-file-if-exists=.env dist/server.js

test:
	pnpm build
	node --test test/*.test.mjs

lint:
	pnpm typecheck

investigate:
	node scripts/investigate.mjs $(INPUT)
