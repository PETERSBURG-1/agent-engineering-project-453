PORT ?= 8080
HOST ?= 0.0.0.0
APP_PNPM_STORE ?= $(CURDIR)/var/pnpm-store
export APP_PNPM_STORE

.PHONY: setup start test lint build investigate investigate-once repair-once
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

# One command: read real event -> SDK agent -> GitHub issue (service must be running)
investigate-once:
	node scripts/prepare-input.mjs
	node scripts/investigate.mjs var/run-investigate.json

# Full workflow: read real event -> investigate -> fix + regression test -> PR (service must be running)
repair-once:
	PHASE=repair node scripts/prepare-input.mjs
	node scripts/investigate.mjs var/run-investigate.json
