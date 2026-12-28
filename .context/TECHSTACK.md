# TECHSTACK - doop

The stack only: languages, frameworks, libraries and tools, with their versions and where they are wired in. Where
everything else goes: [INDEX.md](INDEX.md#where-new-documentation-goes).

## 1. Language and Runtime

- TypeScript 7.0 (strict mode) checks the project. Bun installs the native compiler as `@typescript/native`
  and TypeScript 6 as `typescript` for tools that need the JavaScript compiler API, including Storybook.
  See [CODESTYLE.md](CODESTYLE.md#typescript) for compiler settings.
- Node.js 26 LTS - runtime, pinned in `.node-version` (and `engines`, the Dockerfiles and CI).
  Node runs the server's TypeScript itself by stripping types, with no
  build step or loader: `node --watch server/index.ts` in dev, `NODE_ENV=production node
  server/index.ts` in prod. `@types/node` 26.6.12 supplies the Node type declarations.
- Rust (stable) - `desktop/src-tauri`, the Tauri desktop shell.

## 2. Core Frameworks and Libraries

- Express 5.3 - HTTP server framework in `server/`: a rejected async handler reaches the error handlers, and route
  paths use path-to-regexp 8 syntax (a named wildcard, `/{*splat}`; no `?`, `(` or regex in a path string).
- React 19.3.1 - UI framework in `src/`, a Vite SPA with its entry at `index.html`.
- `@fontsource-variable/inter` 5.3.2 - self-hosted UI font, with the package's Unicode ranges copied into `src/fonts.css`.
- react-colorful 5.9 - the shared color spectrum in `src/components/ui/property-field.tsx`.
- Zustand 5.1 - client-side state management.
- Radix UI primitives (`@radix-ui/react-*`, ^1.x-2.x) + shadcn 4.24.1 - accessible UI primitives
  generated into `src/components/ui`; `cmdk` 1.x behind the ⌘K palette.
- `@anthropic-ai/sdk` 1.19.0 and `@modelcontextprotocol/sdk` 1.32.2 - power the built-in Doop
  Agent and the MCP server that lets external agents (e.g. Claude Code) design on a canvas.
- `mcp-remote` 0.18.3 - MCP proxy bundled in the Claude extension by `scripts/build-claude-extension.mjs`.
- `stripe` 23.3.0 - workspace subscriptions, checkout and webhooks in `server/workspaces/billing.ts`.
- `ws` 8.23.2 - WebSocket server for realtime multiplayer (cursors, presence, frame edits,
  activity feed) over one room per canvas.
- `parse5` 8.1 - the HTML parser behind the component engine and element-id stamping (`shared/`); it writes `<` and
  `>` in attribute values escaped, so text kept from 8.0 is compared through `shared/attrAngles.ts`
  ([reference/frame-storage.md](reference/frame-storage.md)).
- `zod` 4.x - request, tool and config shapes; one copy shared with the MCP SDK ([reference/agents.md](reference/agents.md), Shared tool shapes).
- `postcss` 8 + `postcss-safe-parser` + `postcss-selector-parser` - read a component's CSS (`shared/componentCss.ts`;
  [reference/components-and-tokens.md](reference/components-and-tokens.md)).
- `puppeteer-core` 26.2.0 - drives the server-side headless Chromium (frame images, screenshots, exports, website
  imports), local or remote over CDP (`server/render/renderBrowser.ts`; [reference/operations.md](reference/operations.md)).
- `pdf-lib` 1.17.1 - joins the per-frame pages of the vector PDF export (`server/render/pdfExport.ts`).
- Ghostscript 10.05+ - CMYK PDF/X export (see [import-export](reference/import-export.md)).
- `mupdf` 1.x (WebAssembly, AGPL) - reads PDFs in the browser for PDF import (`src/lib/pdfImport.ts`), a lazy chunk.
- `posthog-js` 1.x - product analytics in the browser; the server captures through `server/ops/analytics.ts`.
- `@glassray/signals` 0.3.x - where agent work goes wrong (`server/agents/glassray.ts`; off unless `GLASSRAY_API_KEY`).

## 3. Data and Persistence

- PostgreSQL 16 (`postgres:16-alpine` in `docker-compose.yml`) - primary database.
- drizzle-orm 0.45.4 + drizzle-kit - schema in `server/db/schema.ts` and
  `server/db/auth-schema.ts`; migrations generated via `npx drizzle-kit generate` into
  `server/db/migrations`, applied at boot by `server/db/index.ts` (never by drizzle-kit itself).
- `@electric-sql/pglite` 0.6.3 (PostgreSQL 19) - embedded Postgres for `bun run dev`, kept in `./data/pg`.
  The Docker image uses PostgreSQL 16, so nothing may rely on what only 19 does.
- `@electric-sql/pglite-tools` 0.5.3 and `@electric-sql/pglite-pg18` (PGlite 0.5.17) upgrade PostgreSQL 18
  directories on first start ([reference/operations.md](reference/operations.md)).
- `pg` 8.23.1 - Postgres driver for the real-database path.
- `@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner` 3.x - the asset bucket and the signed links `/a/` redirects to
  (`server/assets/storage.ts`).
- `durable-actors` 0.26.2 - a durable SQLite-backed actor per opted-in canvas (`actors/actor.ts`,
  actor schema in `actors/actor-db/`, generated client in `generated/actors/`; [reference/canvas-actors.md](reference/canvas-actors.md)).

## 4. Server rules that bite

One line each; the reference page has the detail.

- New server code loads nothing per canvas at boot and keeps no process-wide copy of database data: Postgres (or a
  canvas's actor) holds the truth, memory only open canvases, lists go through SQL, caches are bounded in bytes. The
  older code is being moved over.
- Every write runs inside an operation, one transaction over the in-memory state (`server/db/writes/journal.ts`): its rows go to
  Postgres with the commit (`storeRow`) before anyone is answered, anything else that leaves the process waits for that
  (`afterCommit`), and a store write outside one throws in the test harness (`requireBoundary`).
  [reference/canvas-writes.md](reference/canvas-writes.md)
- A canvas's frames, components and tokens are written through `runCanvasWrite(canvasId, command)`
  (`server/canvas/canvasWrites.ts`), never by calling the store directly. [reference/canvas-writes.md](reference/canvas-writes.md)
- Frame HTML loads per page: reading an unloaded frame's `html` throws `FrameHtmlNotLoadedError`, so entry points
  load and hold what they read (`store.loadPages`, `store.hold`). [reference/frame-storage.md](reference/frame-storage.md)
- A canvas is reached from an entry point with `await store.open(id)` (a frame: `store.openFrame`); an idle canvas
  leaves memory and `getCanvas` of one not loaded throws `CanvasNotLoadedError`.
  [reference/frame-storage.md](reference/frame-storage.md)
- Stored frame HTML is the frame's source: component instances rest as `<doop-use>` references and component CSS
  and the token block are composed in on the way out (`composeFrameHtml`).
  [reference/frame-storage.md](reference/frame-storage.md)
- A tag goes into a frame's head or body through `placeInHead` / `bodySlots` (`shared/htmlSlots.ts`), never a search
  for `<head`, which also finds `<header>` and comments. [reference/frame-storage.md](reference/frame-storage.md)
- Browser saves and imports move new base64 images and fonts to asset URLs (`server/canvas/frames/frameAssets.ts`).
  What can't move stays in a person's own save and is refused from anyone else (`shared/inlineData.ts`).
  [reference/frame-storage.md](reference/frame-storage.md)
- A canvas with `frame_store = 'actor'` keeps its frames in its actor, which writes it from its birth. Server code
  does not check which kind it has: load and save through `server/canvas/canvasBackend.ts`, write through `runCanvasWrite`.
  [reference/canvas-actors.md](reference/canvas-actors.md), [reference/actor-writes.md](reference/actor-writes.md)
- UI strings go through `useT()` with English in `src/lib/i18n/en/` and typed `pt-BR`, `zh-CN` and `ru` catalogs.
  See [reference/app-shell.md](reference/app-shell.md).

## 5. Email

- nodemailer 10.6.7 over SMTP (`server/ops/mailer.ts`, `SMTP_*` and `EMAIL_FROM`) sends verification,
  password resets, comment digests and workspace invitations.

## 6. Security and Secrets

- `better-auth` and `@better-auth/oauth-provider` 1.7.30 - MCP OAuth, email/password, generic OIDC/SSO, and Google / Microsoft /
  GitHub / Apple sign-in (social providers, `GOOGLE_*` / `MICROSOFT_*` / `GITHUB_*` / `APPLE_*` client pairs; the iOS app
  signs in with Apple natively against `APPLE_APP_BUNDLE_IDENTIFIER`). Configuration and secrets
  (`BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, provider client IDs/secrets) come from the
  environment (`.env`, documented in `.env.example`); never committed.
- `better-call` 1.4.6 - pin to the exact version required by `better-auth` so `server/accounts/routes/editorConnect.ts` signs
  editor session cookies with the same library Better Auth uses to read them.
- `jose` 6.3.1 - verifies Apple identity tokens and email-change links (`server/accounts/auth.ts`, `server/accounts/emailChange.ts`).
- Credentials kept for users are sealed at rest with AES-256-GCM (`server/ops/secretBox.ts`, `SECRETS_ENCRYPTION_KEYS`);
  access, sign-in policy and MCP OAuth are in [reference/accounts-and-billing.md](reference/accounts-and-billing.md).

## 7. Build and Dependency Management

- Bun 1.4.5 - package manager and script runner (not the server runtime), pinned via `packageManager`; lockfile
  `bun.lock`, installed with `bun install --frozen-lockfile` in CI. `bun check` is the type checker.
- Vite 8.4.3 (Rolldown-based) - frontend build tool (`vite build`), with `@vitejs/plugin-react` 6.
- esbuild 0.28 - bundles the frame runtime into one IIFE (`src/frame-runtime/vitePlugin.ts`, registered in
  `vite.config.ts`).

## 8. Testing Stack

- Vitest 5 - `bun run test` (`vitest run`). Tests live in `tests/`, sorted into projects by name: a file that
  starts a server is `*.server.test.ts`, one that drives Chromium `*.browser.test.ts`, one that launches its own
  Chromium `*.chrome.test.ts`, one that runs without isolation `*.fast.test.ts`, the rest are `unit`. How the
  projects, the browser fixtures and the canvas page fixture work: [TESTING.md](TESTING.md).
- Chrome for Testing, the build named in `.chrome-version` - the browser CI runs the browser tests on.
  `bun run test:linux [vitest args]` runs the suite in a two-CPU Linux container (needs Docker).
- `bun run test:actors` - the tests that need the local actor runtime, found by their gate ([TESTING.md](TESTING.md)).

## 9. CI/CD and Delivery

- GitHub Actions:
  - `.github/workflows/ci.yml` runs on PRs and pushes to `main`. It runs `typecheck`, `lint` (oxlint,
    `format:check`, `doc-lint` and `knip`), `build`, four test shards and a separate actor job.
    The `commit-message` job checks the PR title. A new push cancels superseded PR runs.
  - `.github/dependabot.yml` - weekly updates for Bun, Cargo, Swift, Gradle and GitHub Actions,
    with minor and patch releases grouped by ecosystem.
  - `.github/workflows/cla.yml` - CLA check (this is an AGPL-3.0 project with CLA-based
    contribution).
  - `.github/workflows/publish-cli.yml` - publishes the doop CLI to npm as `@doop-design/cli` on a `cli-v*` tag
    ([RELEASE.md](RELEASE.md#doop-cli-npm)).
  - `.github/workflows/desktop.yml` / `desktop-release.yml` - Tauri desktop app CI and installer
    release (tag `desktop-v*`, universal macOS DMG, Windows NSIS, Linux AppImage/.deb/.rpm,
    optional Apple signing/notarization).

## 10. Infrastructure and Deployment

- Docker - `Dockerfile` + `docker-compose.yml`; `docker compose up` runs the app container
  (port 4400) and a `postgres:16-alpine` db container for self-hosting.

## 11. Frontend Stack

- Tailwind CSS 4.3.5 (`@tailwindcss/vite` 4.3.5) + `tw-animate-css` 1.4.0 - styling; tokens in DESIGN.md.
- Tauri 2.11 (`tauri` crate, `desktop/src-tauri`) with `@tauri-apps/cli` 2.13.0 - desktop app wrapper around the
  web build.
- Tauri 3.0.0-alpha.7 + `tauri-runtime-cef` 3.0.0-alpha.8 (CEF 156) - Chromium shell for macOS and Linux
  (`desktop/src-tauri-chromium`; [reference/app-shell.md](reference/app-shell.md)).
- Frame runtime (`src/frame-runtime/`) - the TypeScript script every sandboxed frame iframe runs, bundled into one
  IIFE and inlined in each frame's `srcdoc` ([reference/app-shell.md](reference/app-shell.md)).
- Storybook 11.0.5 - the component catalogue (DESIGN.md), with React Vite, Docs and Accessibility at the same version.

## 12. Developer Experience Tooling

- oxlint 1.98.0 + oxlint-tsgolint (the only linter, with `oxlint-plugin-eslint` 1.98.0 for `no-restricted-syntax`
  and three local JS plugins, `scripts/lint-isolated-functions.mjs`, `scripts/lint-import-boundaries.mjs` and
  `scripts/lint-fast-tests.mjs`), oxfmt 0.82, Husky 9.1.7 + lint-staged 17.7.0, commitlint 21.3.0
  (`@commitlint/config-conventional`) - lint, format, pre-commit and commit rules in [CODESTYLE.md](CODESTYLE.md).
- `bun run doc-lint` (`scripts/doc-lint.mjs`) - checks `CLAUDE.md`, the required context files and links in the
  indexes. Each folder index must list every page in its folder.
- knip 6.56.0 (`bun run knip`, `knip.jsonc`) - fails on an unused file, export or dependency
  ([CODESTYLE.md](CODESTYLE.md#dead-code-knip)).
- `bun run agent-eval` (`scripts/agent-eval/index.ts`) scores component edits on synthetic canvases.
  It creates a temporary local app for each run and runs signed-in agent CLIs, which may incur charges.
  Press Ctrl+C to stop the agents and remove the temporary app. Completed runs keep their transcripts.
  Use `--tasks`, `--agents` and `--repeat` to narrow a run. Keep the transcripts under `~/.doop-agent-eval/`
  local. The `agentEvalChecks` tests verify scoring on fixtures without contacting model providers.
