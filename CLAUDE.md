@.context/INDEX.md

https://github.com/doop-design/doop

# doop

Doop is the open-source alternative to Paper.design: a multiplayer design canvas for humans and AI
agents. Every design lives on a shareable Canvas (`/c/<id>`) holding Frames - artboards that
render real HTML in sandboxed iframes. People edit in the browser; AI agents edit through the
built-in MCP server, streaming designs in live. Everyone sees cursors, presence, frame edits, agent
status, and an activity feed in realtime over one WebSocket room per canvas.

## Tech stack

The stack is in `.context/TECHSTACK.md`, feature behaviour in `.context/reference/`, and where
documentation goes in `.context/INDEX.md`.

## First-time setup after clone

```bash
bun install
bun run dev   # zero-config: embedded Postgres (pglite), server + web concurrently
```

To self-host with Docker and Postgres, run `docker compose up`. The app listens on port 4400.

Node must match `.node-version`; the test suite refuses to start on another major. The app is at
http://localhost:4300 (API on 4400). The preview tools use `dev` in `.claude/launch.json`.
Use distinct ports for another worktree with
`PORT=4401 VITE_PORT=4301 bun run dev`.
Keep a separate data directory for each server. Never start a second server against the same
`data/pg`. For a seeded app with its own ports and data, use `bun run local up` as described
in the `local-app` skill.

Always use the `clean-code:typescript` skill when writing or reviewing TypeScript code in this repo.

Default to no code comments.

## Running tests

Run only the tests your change can affect: `bunx vitest run --changed origin/main` for unit tests, plus the server and
browser files it can't see, found by searching `tests/` for what you changed. Don't run the whole suite, or tests
without your change as a baseline: CI does both. More in [TESTING.md](.context/TESTING.md#which-tests-to-run).

## Optional add-ons

Core must work without the separate `addons/` checkout. Run `bun run setup` in new worktrees
and `bun run teardown` before removing them. When `addons/` exists, read `addons/README.md`
before changing shared interfaces, editing add-ons or deploying the combined app.

## Project layout

```
src/               - React frontend (Vite entry: index.html)
src/components/ui/ - shadcn-generated UI primitives
src/pages/         - route-level pages
src/hooks/         - React hooks
src/lib/           - client-side utilities
src/frame-runtime/ - the script every sandboxed frame iframe runs
server/            - Express backend, WebSocket room, MCP server, better-auth; a folder per area, listed in
                     docs/architecture/README.md
server/db/         - drizzle-orm schema (schema.ts, authSchema.ts) and migrations
shared/            - types/utilities shared between server and client
actors/            - optional Durable Actors runtime for canvases (code and SQLite schema)
workers/           - container images for work run outside the server (gemini/)
desktop/           - Tauri desktop app wrapper
desktop/src-tauri/ - Rust side of the desktop app (system webview: Windows)
desktop/src-tauri-chromium/ - the same Rust sources on Chromium (CEF): the macOS and Linux apps
android/, ios/     - native mobile apps
cli/               - the doop CLI (@doop-design/cli)
vscode-extension/  - Doop for VS Code
chrome-extension/  - Doop Capture, a Chrome extension
claude-extension/, chatgpt-plugin/, cursor-plugin/, .cursor-plugin/ - agent app packages
public/            - static files served as-is, including the embeddable doop-sync.js
docs/              - longer guides
release/           - store listing material (Chrome Web Store)
.context/          - agent context docs, starting at .context/INDEX.md
.storybook/        - Storybook config (stories in src/stories/)
.github/           - CI workflows and shared actions
.husky/            - git hooks (lint-staged, commitlint)
scripts/           - repo maintenance scripts
tests/             - vitest test suite
```
