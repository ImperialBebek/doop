# TECHSTACK - doop

What the app is built with where `package.json` doesn't say it, and the server rules that bite. Versions are not
repeated here: they are in `package.json`, `.node-version`, `.chrome-version` and the `Cargo.toml` files. Where
everything else goes: [INDEX.md](INDEX.md#where-new-documentation-goes).

## Stack

- **Languages**: strict TypeScript everywhere, Rust for the desktop shells. Two TypeScript compilers are installed,
  the native one for `bun run typecheck` and TypeScript 6 for tools that need its JavaScript API ([CODESTYLE.md](CODESTYLE.md#typescript)).
- **Runtime**: Node runs the server's TypeScript itself by stripping types (`node server/index.ts`), with no build step
  or loader. Bun is the package manager and script runner, never the server runtime.
- **Server**: Express 5 (`server/`). A rejected async handler reaches the error handlers, and route paths use
  path-to-regexp 8 syntax: a named wildcard, `/{*splat}`; no `?`, `(` or regex in a path string. `ws` carries one
  realtime room per canvas.
- **Frontend**: React 19 as a Vite SPA (`src/`, entry `index.html`), Zustand for the open canvas, TanStack Query for what
  other screens load (`src/lib/queries.ts`), Tailwind CSS 4, Radix primitives through shadcn.
  Tokens, type and components: [DESIGN.md](DESIGN.md).
- **Frame runtime** (`src/frame-runtime/`): the script every sandboxed frame iframe runs, bundled by esbuild into one
  IIFE and inlined in the frame's `srcdoc` ([reference/app-shell.md](reference/app-shell.md)).
- **Data**: drizzle-orm over Postgres. The schema is in `server/db/schema.ts` and `server/db/authSchema.ts`;
  `npx drizzle-kit generate` writes a migration and `server/db/index.ts` applies it at boot, never drizzle-kit itself.
  `bun run dev` runs on embedded Postgres (pglite, in `./data/pg`), which is a newer major than the PostgreSQL 16 of
  the Docker image, so nothing may rely on what only the newer one does.
- **Canvas actors** (optional): `durable-actors`, one SQLite-backed actor per opted-in canvas (`actors/`, generated
  client in `generated/actors/`; [reference/canvas-actors.md](reference/canvas-actors.md)).
- **Agents**: `@anthropic-ai/sdk` runs the built-in Doop Agent, `@modelcontextprotocol/sdk` the MCP server
  ([reference/agents.md](reference/agents.md)). `zod` shapes requests, tools and config, one copy shared with the MCP
  SDK.
- **Rendering**: `puppeteer-core` drives headless Chromium, local or remote over CDP, for frame images, screenshots,
  exports and website imports (`server/render/renderBrowser.ts`; [reference/operations.md](reference/operations.md)).
- **HTML and CSS parsing** (`shared/`): `parse5`, which writes `<` and `>` in attribute values escaped, so text kept from
  before is compared through `shared/attrAngles.ts`; `postcss` for component CSS (`shared/componentCss.ts`).
- **Accounts**: `better-auth`. `better-call` stays pinned to the exact version `better-auth` requires, since
  `server/accounts/routes/editorConnect.ts` signs session cookies with it that Better Auth reads. Secrets come from the
  environment (`.env.example`), never committed; credentials kept for users are sealed at rest
  (`server/ops/secretBox.ts`; [reference/accounts-and-billing.md](reference/accounts-and-billing.md)).
- **Email**: nodemailer over SMTP (`server/ops/mailer.ts`, `SMTP_*` and `EMAIL_FROM`).
- **Desktop**: Tauri, on the system webview for Windows (`desktop/src-tauri`) and on Chromium for macOS and Linux
  (`desktop/src-tauri-chromium`; [reference/app-shell.md](reference/app-shell.md)).
- **Checks**: oxlint and oxfmt ([CODESTYLE.md](CODESTYLE.md)), knip, Vitest ([TESTING.md](TESTING.md)) and
  `bun run doc-lint` for these docs. CI runs all of them (`.github/workflows/ci.yml`).

## Server rules that bite

One line each; the reference page has the detail.

- New server code loads nothing per canvas at boot and keeps no process-wide copy of database data: Postgres (or a
  canvas's actor) holds the truth, memory only open canvases, lists go through SQL, caches are bounded in bytes.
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
