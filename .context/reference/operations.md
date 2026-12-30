# Operations, rendering and local development

Behaviour notes, read on demand (not auto-imported). Each entry says how the feature works now: when a change
alters it, edit the entry in place rather than appending, and leave dates and PR numbers to git. Index of every
page: [INDEX.md](INDEX.md).

## Operations

- Server-side renderer (`server/render/renderBrowser.ts`, used by `server/render/screenshot.ts`): every headless
  Chromium page (frame images, MCP screenshots, the resident's checks, PDF
  exports, website imports) goes through one gate of `RENDER_CONCURRENCY` pages (default 4;
  background thumbnails get at most 2, a waiting agent goes before a waiting thumbnail), a bounded
  queue that refuses with `RendererBusyError` (HTTP 503 + Retry-After) and a lease that closes a
  page held past 120s. Behind the gate is a pool of browsers: up to `RENDER_MAX_BROWSERS` live
  ones, each holding at most `RENDER_PAGES_PER_BROWSER` pages at a time. A page goes to a live
  browser with room (a connected one before one still launching, the least loaded, the oldest on a
  tie, so a quiet server keeps to one browser and the rest idle out), and a browser is launched
  only when every live one is full. Left at 0 the two settings choose: a local Chromium is one
  browser holding every page (each launch is some 350 MB), a remote one is a browser per page, up
  to `RENDER_CONCURRENCY` of them, because one remote session captures its pages one after
  another and a stall on it fails every page it holds. The gate admits no more pages than the
  pool holds (browsers x pages each). Remote launches are paced at 3 per 1.25s (Cloudflare starts
  3 browsers a second for an account); a later one waits its turn.
  Every safeguard is per browser, and killing one leaves the others serving: a browser that
  cannot open a page within 15s is killed with its process group and the open retried once on
  another browser; a render that fails like a browser failure runs a health probe outside the gate
  and is retried once if the probe kills the browser; a browser is recycled after 500 pages or an
  hour (it drains its open pages first and no longer counts toward the pool), and a local one is
  closed after `RENDER_IDLE_CLOSE_MS` (2 min) with no page open, freeing its memory (0 keeps it;
  the next render launches it again). DevTools commands time out at 60s, not 180s.
  Screenshots are capped at 50M device px (`server/lib/renderLimits.ts`; MCP says when it cropped).
  With `RENDER_QUICK_SCREENSHOTS` and Cloudflare Browser Run as the remote browser
  (`REMOTE_BROWSER_ISOLATED` set), a whole-frame render (`renderFrame`: `/i/`, the screenshot tool,
  thumbnails, exports that compare images) is one request to Cloudflare's screenshot endpoint
  instead of a page on a session (`server/render/quickScreenshot.ts`): a session bills while it is open,
  idle or not, and the endpoint bills the browser time of each request. The document carries a
  script that marks `<html>` once it has loaded and its fonts have settled, and the endpoint waits
  for that mark. Layer exports, inspection, fitting, component previews, PDF export and imports
  run code in the page and stay on sessions; so does a document with its own
  Content-Security-Policy, and any render past 16 requests in flight. A request that fails is
  logged (`[renderer] screenshot endpoint failed`) and rendered on a session, so the switch
  changes cost and speed, not what is rendered. `/healthz/renderer` adds `quick`: `served`,
  `failed`, `inFlight` and `browserMs` (the browser time billed since boot). Tests:
  `quickScreenshot.fast.test.ts`, `quickScreenshotRender.test.ts`.
  Agent frame screenshots and their preview cards finish running, finite animations on the document
  timeline (CSS, transitions and Web Animations) before capture. The endpoint marker and the session
  after its final resize both use `finishAnimationsInPage`. Only finishing an animation waits for
  another paint, up to six passes for chained reveals. Loops, paused animations, script timers and
  scroll animations stay as authored. Tests: `screenshotAnimations.chrome.test.ts`.
  Every render waits for its fonts before capturing (`settleFonts` in `server/render/renderFonts.ts`,
  for `/i/`, MCP screenshots, inspection and PDF export): `load` does not cover a face from a
  linked stylesheet (a frame's Google Fonts link), which layout requests only after it, so the
  page is laid out to start those loads and `document.fonts.ready` is awaited, at most 5s, before
  the capture proceeds with whatever loaded. Tests: `screenshotFonts.chrome.test.ts`.
  `GET /healthz/renderer` reports the counters (`kills`, `lastOpenedAt`, `failedOpensInARow`,
  queue depth) for an uptime check, with the pool: `browsers` (live), `draining`, `pagesOpen` on
  all of them, `pagesServed` by the live ones, and the newest live browser's `generation` and the
  oldest's `ageMs`. Tests: `renderBrowser.fast.test.ts`.
  `REMOTE_BROWSER_URL` (+ `REMOTE_BROWSER_TOKEN`, sent as a Bearer header) swaps the local launch
  for `puppeteer.connect` to a remote Chrome over CDP: Cloudflare Browser Run
  (`wss://api.cloudflare.com/client/v4/accounts/<id>/browser-run/devtools/browser`), browserless
  or a renderer service; everything past the connect is unchanged, so switching provider is an env
  change. Each remote browser is closed 5s after its last page (`idleCloseMs`; providers bill
  open sessions), and one whose close stalls is disconnected, having no process to kill. Assets load
  from `BETTER_AUTH_URL`, which the remote browser must reach. `REMOTE_BROWSER_ISOLATED` declares the
  browser cannot reach our private network (a hosted provider): it then fetches public URLs itself
  instead of through `guardPublicPageRequests`' DNS-pinned proxy; never set it for a self-hosted
  renderer.
- The optional independent monitor (`scripts/monitor-doop.ts`) runs outside the application. No server startup
  or deployment starts it. Use Node 26 and an authenticated Railway CLI (tested with 5.31.0) on a separate
  host with read access to both log streams. Set `DOOP_MONITOR_ORIGIN` to the HTTPS service origin,
  `DOOP_MONITOR_PROJECT` to the project ID, `DOOP_MONITOR_ENVIRONMENT` to the environment and
  `DOOP_MONITOR_SERVICE` to the service. Keep CLI credentials and webhook URLs in that host's secret store.
  - `node scripts/monitor-doop.ts` checks once without sending. A failed probe, incomplete log read or incident
    in the last three minutes returns a nonzero exit code. Add `--watch` for a continuous dry run.
    Notifications require both `--watch --notify` and `DOOP_MONITOR_WEBHOOK` pointing to an HTTPS endpoint
    accepting Slack's `{"text":"..."}` payload. Messages contain summaries only. Delivery retries every 20 seconds
    with a bounded in-memory queue. Supervise the process and watch stderr for delivery failures.
  - A probe of `/healthz` every 10 seconds has a three-second timeout. Three misses open an incident and two
    successes close it. Independently, every 20 seconds the monitor reads three minutes of Railway HTTP logs
    for ten distinct API or MCP 5xx responses in any rolling minute, and deployment logs for unexpected
    `[exit] server` lines or a fatal watchdog stall. Ordinary deploy stops are ignored. Each source reports
    separately and clears after two minutes with no new event. Three failed or capped log reads alert as well.
  - Railway's deployment log command follows the latest deployment. A missing exit line, a switch of deployments
    or an interruption longer than the lookback can hide an exit. The external probe and HTTP log check continue
    independently. Restarting the monitor forgets prior alerts and can repeat events in the lookback.
- Stall watchdog (`server/ops/stallWatchdog.ts`, watcher thread `server/ops/stallWatcher.mjs`): every
  operation (`server/canvas/workBudget.ts` opens one per HTTP request, MCP or resident tool call and queued
  frame) is written into a `SharedArrayBuffer` when it begins and cleared when it ends, and the main
  thread stamps a heartbeat there every 500 ms. A `worker_threads` watcher logs one `[stall]` line
  naming the operations in flight once the heartbeat is older than `STALL_LOG_MS` (5 s), and past
  `STALL_EXIT_MS` (60 s in production, off elsewhere) logs them again and sends the process
  `SIGKILL`, since a blocked one cannot exit by
  itself (`process.exit` in a worker ends only the worker). It writes with `fs.writeSync(2)`: a
  worker's console goes through the blocked main thread. Debounced frame writes cannot be flushed
  in that exit. With `STALL_STACK` (on by default) the watcher also asks the main thread for its JavaScript stack
  through `node:inspector` (`connectToMainThread`, `Debugger.pause`, resumed at once, the debugger off again
  after) and logs `[stall] main thread stack, 52 ms after it was asked for, innermost first: parse (server/x.ts:12) < …`:
  the operations in flight say who was waiting, the stack what the thread was running. A thread in native code or
  a collection answers only when it is back in JavaScript, and the line says so; a lost resume would leave the
  thread stopped until `STALL_EXIT_MS` ends it. A garbage collection that paused the process for
  `GC_PAUSE_LOG_MS` (1 s; 0 never) is logged when it ends, `[gc] a major collection paused the process for 3,210 ms`
  (`server/ops/gcPauses.ts`). `[slow-op]` lines file any operation over `SLOW_OP_LOG_MS` (2 s) with the worst
  event-loop delay (`monitorEventLoopDelay`) while it ran; event streams are left out. A room `join` and
  `page:load` are named in both too (`room join`, with the frame count when the whole canvas is sent), though their
  parsing stays unscoped work. Tests:
  `stallWatchdog.test.ts`.
- Memory log line (`server/ops/memoryLog.ts`): every `MEMORY_LOG_MS` (5 min in production, off
  elsewhere; 0 switches it off) the server reports these counters.
  - Memory: V8 heap used and resident set size as `process.memoryUsage()` reads them (between
    collections, so the heap swings by a few hundred MB), the canvases in the store, those with any
    page of frame HTML loaded, and the pages loaded (`store.stats()`, the same counts
    `/healthz/store` answers). Read it beside the platform's memory graph: a climb with flat counts
    is memory the store does not account for.
  - Load, since the line before: how full the one process is, which the platform's CPU graph cannot
    say (it adds GC and worker threads to the main thread). `busy` is the event loop's utilisation
    (`performance.eventLoopUtilization`); near 100% in busy hours, the process is full. The delays
    are how late a timer due every 20 ms fired (`monitorEventLoopDelay`), so an idle loop reads
    about 20 ms; a block counts once however long it lasts, so a rare long one shows in `max` and
    not in `p99`. `db pool` is the `pg` pool's connections open and idle when the line is written,
    and the most queries waiting for one at any once-a-second look since the last line, with the
    share of samples with waiting queries. Left out on PGlite, which has no pool.
    `sockets` is the room WebSockets open.
- Room message limit (`limitMessages` in `server/realtime/delivery.ts`): a client that cannot take a message of any
  size sends `maxEventBytes` with `join`, and a message whose JSON is over that many UTF-8 bytes closes its socket
  with 1009 instead of being sent, the first `init` included. A malformed limit closes with 1008; without one
  nothing is limited. The server says it knows the limit in the upgrade header `Doop-Room-Limits: 1` and, for a
  proxy that drops headers, by answering `room:limits` before the join. `node android/scripts/check-room.mjs
  <origin>` checks a server for it (without an origin it asks doop.design). Tests: `roomCompression.server.test.ts`.
- Heap jumps (`server/ops/heapJumps.ts`, read on the stall watchdog's 500 ms heartbeat): the server
  keeps the lowest heap of the last minute, and once the heap is `HEAP_JUMP_LOG_MB` (1024 in
  production, off elsewhere; 0 switches it off) above it logs the increase, elapsed time and affected memory spaces,
  naming the operations in flight as the `[stall]` line does. Large objects are a few huge strings or
  arrays, old space many small objects, external Buffers outside the heap. Once the heap is back under
  half the threshold above that low, one more line gives the peak and how long since the rise began;
  if it stays above that for a whole minute, a `stayed up` line says so instead, and the next jump is
  measured from the new level.
  A reading copies V8's counters (a few microseconds); no heap snapshot is taken. Tests:
  `heapJumps.fast.test.ts`, `stallWatchdog.test.ts`.
- Shutdown (`shutDown` in `server/shutdown.ts`, `persist.flush`): on SIGTERM (or SIGINT, or the test
  harness's `shutdown` message) the server stops taking work: the HTTP server stops listening, a
  request on a connection kept alive gets 503 with `Connection: close`, and every room socket is
  closed with 1012 (restart), so browsers reconnect to the server taking over. The editor spreads
  the first retry over 600–1,200 ms and doubles that range up to 10–20 seconds until the room
  sends `init`. A new visit starts fresh (`src/lib/ws.ts`, `tests/pageWaits.test.ts`). The requests
  already running are let finish (all but a GET event stream, which lasts as long as its
  reader); one whose client went away is counted until its handler answers (a minute at most),
  and the writes callers await (`awaited` in `server/db/writes/lifecycle.ts`: an operation's commit, a canvas or
  page copy) are waited for in any case. Meanwhile it
  writes everything it has waiting: a component write, or an operation nobody waits for, that is waiting out a
  retry gets its next try at once, every dirty frame is written (a failed one included), and `settleWrites` waits
  for the rest (debounced frames, versions, components and the background `swallow` writes), again while one leaves
  another behind. The whole flush runs once more after the requests finish.
  The process exits once that is done, or after `SHUTDOWN_LIMIT_MS` (15 s), with one line that
  says what was waiting and what is still not stored (a write that failed its last try, a dirty
  frame above all), or that the limit ran out with N requests open, named by method and the route
  they matched (`/api/…/:token`, never the path sent, which can carry a token). The platform must wait longer
  than the limit before it kills the old process. In `docker-compose.yml`, Docker's `stop_grace_period` is
  20 s. Tests: `persistShutdown.test.ts`, and every server test that restarts on its data.
- Database pool (`server/db/index.ts`): with `DATABASE_URL` set the server keeps up to
  `DATABASE_POOL_MAX` connections (default 30) to Postgres; PGlite is one connection in the process
  and has no pool. A read runs on any free connection. Everything that writes is in a transaction, which holds one until
  it ends; one is put around a single statement (`server/db/guardedPool.ts`). When multiple processes connect, count
  every pool toward the database's `max_connections`. Allow room for other clients.
  No query waits for ever, since the commits on a canvas wait for each other
  ([canvas-writes.md](canvas-writes.md)): 10 s for a connection, 10 s for a lock (`lock_timeout`), 20 s for a
  statement (`statement_timeout`), 22 s for the next one of a transaction (`idle_in_transaction_session_timeout`), and
  after 25 s without an answer (`query_timeout`) the connection is given up and thrown away. Postgres gives up first, and
  a `commit` is sent only when all before it was answered, so what the server has given up on never lands later. The
  limits on Postgres's side are set in each transaction, which also holds behind PgBouncer; a read has only the 25 s.
  Migrations run on a connection of their own without any. Tests: `dbPoolErrors.test.ts`.
- Rate limits (`server/http/rateLimit.ts`): every per-account or per-IP budget (MCP uploads, searches,
  image generation and imports, PDF exports, `/i/` renders, custom-provider probes, product and
  agent feedback, ingest, the import routes, CLI device sign-ins) is a `rateLimiter({ limit, windowMs })`: a sliding
  window in this process's memory, where a refused take uses nothing and keys whose window has
  passed are swept, so the map follows recent callers. `retryAfter` says when a slot frees (the
  upload refusal's "Retry in Ns"). Tests: `rateLimit.fast.test.ts`, `rateLimitWiring.test.ts`.
- PGlite upgrade (`server/db/pgliteUpgrade.ts`): a directory PGlite 0.5 wrote is PostgreSQL 18, which 0.6
  (PostgreSQL 19) cannot open, so
  `initDb` upgrades it first (`server/db/pgliteUpgrade.ts`): the 0.5 engine
  (`@electric-sql/pglite-pg18`, an alias loaded only then) reads it, pg_dump
  (`@electric-sql/pglite-tools`) carries the schema and COPY the rows, in pieces, into
  `data/pg.upgrade-tmp`; row counts are compared; then renames put it at `data/pg` and keep the old
  one as `data/pg.pg18-backup`. The old directory is only renamed, so a start that dies begins
  again from it, or, once it is moved aside, puts the finished `data/pg.upgraded` in place.
  The next PGlite with a new PostgreSQL major needs the same step: `CURRENT_PG_VERSION` there is
  checked against the engine. Tests: `pgliteUpgrade.server.test.ts`.
- Postgres migrations and restarts (`initDb` in `server/db/index.ts`): the new process applies every
  pending migration at boot in one transaction. `CREATE INDEX CONCURRENTLY` cannot run in that
  transaction. Check how long an index build will block writes to a large table. When Postgres
  restarts or the network drops, the pool's idle connections fail and the pool emits an `error` for
  each; the server reports it (`db.pool`) and carries on, since the pool opens a new connection for
  the next query. Queries in flight during the restart fail. Tests: `dbPoolErrors.test.ts`,
  `canvasListIndexes.test.ts` (the canvas lists find their rows by index).
- Local apps (`bun run local`, `scripts/local/index.ts`): a
  running copy of a checkout to try a change in, signed in and seeded, several at once. `up [name]` starts it at
  `http://<name>.doop.localhost:<port>` (the name defaults to the branch; web ports from 4301, the API 100 above),
  `sign-in` opens a new link, `status` lists the apps, `down [name] [--all] [--delete]` stops them.
  - Names, not ports, keep apps apart: Chrome resolves every `*.localhost` name to this machine and keeps cookies
    per host, while `localhost:4301` and `localhost:4302` would share one sign-in.
  - Each app's database, uploads and logs are in `~/.doop-local/<name>/`, the server's working directory, never
    the checkout's `data/`. `down` keeps them for the next `up`; `--fresh` starts over and seeds again.
  - Dev mode runs the checkout's server under `--watch` and its Vite, as `bun run dev`; `--prod` builds the web
    app and serves it from the server with `NODE_ENV=production`, for performance work. Both build the downloads
    first, as `bun run dev` does, listen on 127.0.0.1 only (every account has a known password), and blank the
    analytics, actor, mail and bucket settings a checkout's `.env` may hold. `down` and a restart wait for the
    processes to exit: on Unix the server gets SIGTERM and stores its last writes; Windows has no such signal, so
    the tree ends at once, as a server edit under `bun run dev` ends it. On Windows each process runs in a hidden
    console of its own, so an app opens no terminal window and outlives the terminal it was started from (`start`
    in `scripts/local/index.ts`).
  - Accounts (`--user`, repeatable; default `dev@doop.test`) share the password `password12345`, made over REST
    and past the onboarding questionnaire unless `--onboarding`. A seed (`--seed`: `small`, the default, `none`,
    or a file) runs once on a new database with the first account's signed-in API; `scripts/local/seeds/small.ts`
    is the example to copy.
  - The sign-in link (`/local/sign-in?token=…&to=…`, `src/lib/localSignIn.ts`): the script signs in with the
    password and mints a one-time token (the desktop hand-off's: single use, two minutes), and the page redeems
    it before the app renders. Only a dev server and a build made with `VITE_LOCAL_SIGN_IN=true` (what `--prod`
    builds) carry the page; any other production build leaves the module out. It acts only on a loopback host;
    elsewhere the path is an ordinary unknown page. Tests: `localSignIn.fast.test.ts`.
- Bench (`bun run bench`, `scripts/bench/`): how long people and agents wait on the server, and the
  memory it holds, on a sample database. A PR that can touch a hot path (opening,
  editing, agent tools, lists) or a cold one (boot, a first open) pastes two tables in its
  description, main's and its branch's, run back to back on the same machine. It seeds a throwaway
  PGlite database (never `data/pg`), boots the real server on a copy of it on free ports
  (`tests/harness.ts` `boot`), runs fixed scenarios, prints one Markdown table and exits; it is not
  part of `bun run test` or CI. A default run takes about three and a half minutes (two of them the
  component rows), and about a minute and a half more the first time, to build the seed.
  - `--scale` (or `BENCH_SCALE`, default 0.1) sets the size of the sample data.
    Other options include `--boots` (default 3) and `--fresh` (rebuild the seed). The seed is cached in the temp
    directory per scale and schema (`doop-bench-seed-*`); bump `SEED_VERSION` when its shape
    changes.
  - The seed: a server on an empty database, where the bench account and an agent key build a
    model canvas over MCP (40 tokens, 20 components of about 6 KB, 60 frames at typical HTML
    sizes that use them); then SQL fans it out into probe canvases (exact copies, opened by the
    scenarios), five large canvases (18,011 frames at scale 1, 100 to a page) and the background
    canvases, whose counts of frames, components, revisions (20 for one component in twenty),
    tokens, guidelines, activity, tasks, comments and decisions follow sample distributions.
    A second account and its agent key build the component-heavy canvas over MCP
    (`scripts/bench/component-canvas.ts`, shared with the canvas benchmark): an `Icon`
    sprite (one `<svg>` of 105 glyphs, about 85 KB,
    whose CSS shows only the glyph its `name` enum prop picks, so every copy carries all 105), a
    `Button`, and a `Card` that nests both; one page holds a frame with 84 Icons (about 8 MB with
    its copies written out) and 20 screens of cards, buttons and icons. SQL copies it 25 times, one
    copy for each round that opens or changes one; its own account keeps the bench account's lists
    as they were.
  - The rows: each is a median and p95 over its rounds, after unrecorded warm-up rounds, with the
    server's CPU time per round beside it, and the share of the row's time the server's event loop
    was busy and its worst delay (`eventLoopUtilization`, and `monitorEventLoopDelay` sampling every
    10 ms, so an idle loop reads 10-16 ms), all read by a probe preloaded into the server
    (`scripts/bench/memory-probe.ts`), which also reads heap and RSS after a full GC. "boot to
    ready" runs from spawn until `/healthz` answers, which is after the hydrate. "cold open" is a
    probe canvas opened for the first time since boot as the editor opens it (the room's `init`
    and the fonts request; closing the room afterwards is not timed, though its server CPU counts);
    "cold open, large" the same for a large canvas; "warm open" the probe
    canvases again, their pages still loaded. "edit reaches a second client" runs from one tab's
    `PATCH /api/frames/:id` until another tab's room hears `frame:updated`. The agent rows are
    MCP calls with an agent key: `get_canvas`, `create_frame` (an empty frame), and
    `append_frame_html` (one chunk of an eight-chunk stream into such a frame; its CPU is the
    stream's over its eight calls). "home list" is `/api/canvases` and `/api/workspaces` as Home loads
    them, for an account with about 240 canvases. "component revisions (first read)" is
    `GET /api/canvases/:id/components/:componentId/revisions` on probe canvases whose revisions
    nothing has read yet. "home activity" is Home's feed (`GET /api/home/activity`), and "activity
    tab" is `GET /api/canvases/:id/activity` on the probe canvases (140 lines each), as the Activity
    tab reads it when shown.
  - The component rows ("components: …", last in the table) run on the component-heavy canvas, five
    rounds each after one warm-up (the two reads, which change nothing, run 30 and 10 on one copy
    held open). A round that opens or changes a copy gets a fresh one, opened by a person in an
    untimed setup where it needs the page's frames in memory and deleted after;
    it is measured alone, from after its setup (writes settled, garbage collected) to before the
    delete. "cold open" is the copy opened as the editor opens it. "agent update_component Icon,
    until settled" measures a change to Icon's markup until the server's component
    work queue (`server/canvas/frames/propagation.ts`) is empty, which the probe's `/idle` reports, so the
    background re-rendering of every frame using Icon is in the row. "agent burst" is an
    `edit_frame_html` to each of the 20 screens, sent at once. "agent get_frame" reads the 84-icon
    frame short and with `expand_components`. "browser save" is `PATCH /api/frames/:id` with that
    frame's whole document as the browser holds it (copies written out) and a text changed inside
    one copy. "heap one open canvas adds" is the heap with a copy open less the heap before.
  - Reading it: on a quiet machine, run after run, memory repeats exactly, boot's CPU to within
    about 8%, the cold opens to within about 10% and the rows of about 10 ms (edit, agent, home) to
    within 10-20%, a millisecond or two. Beside other work (a test suite running) the
    wall clock can move two- or threefold while the server CPU column moves about 10-20%: run main
    and the branch back to back, and read that column first when the machine was busy.
- Canvas bench (`bun run bench:canvas`, `scripts/bench-canvas/`): how the canvas feels in the browser, the
  working tree against a git ref (`--base`, default `origin/main`), in a real Chrome window. The plan it serves
  is [../plans/canvas-performance.md](../plans/canvas-performance.md). Not part of `bun run test` or CI.
  - Modes: full (the default: every canvas, three rounds, about 20 minutes) for a change that is ready, and
    `--quick` (the first canvas, three rounds, about 4 minutes) while working on one. `--canvas`, `--gestures` and
    `--rounds` narrow either. Rounds alternate the two builds (base, branch, then branch, base), so a busy machine
    slows both alike.
  - The builds: the ref is checked out once per commit into the temp directory (`doop-bench-canvas/builds/`,
    borrowing the working tree's `node_modules`, with a warning when its lockfile differs) and built with
    `vite build`; the working tree is built on every run. Each build's own server runs with
    `NODE_ENV=production` on a copy of the seed, on a free port.
  - The browser: Chrome headed at 1600 x 1000 (`CHROME_PATH` when not found), frames out of process as Chrome,
    Edge and the desktop apps run them (puppeteer's defaults put them in process), every host but the loopback
    unreachable, and a fresh browser context per run. Input is real input events at 60 Hz (ctrl+wheel to zoom,
    wheel to pan, a press-move-release drag, ⇧1, PgDn and PgUp). The bench has no Safari path: a change to what
    the browser does is also looked at by hand in Safari on a Mac, once per change, doing what the component
    views do (open the 84-icon frame and the first screen, edit a Card copy's title) with Web Inspector's Timelines
    recording, against main.
  - The benchmark includes `synthetic-60` and `synthetic-400`, landing pages, cards and phone screens on one
    page (`synthetic.ts`, photos generated into the temp directory). To add a local sample, set `DOOP_AGENT_KEY`
    to an agent key for your instance and run `node scripts/bench-canvas/capture.ts --canvas=<id> --base=<origin>`.
    The script reads the canvas and downloads its assets into the ignored `fixtures/doop-site/` directory.
    Use the same sample throughout a comparison. The asset
    server on port 4499 (`BENCH_ASSET_PORT`) serves both. The component-heavy canvas the server bench also
    measures (`scripts/bench/component-canvas.ts`: an `Icon` sprite of 105 glyphs, a `Button`, a `Card` nesting
    both; one page with a frame of 84 Icons, about 8 MB with its copies written out, and 20 screens of about 1 MB,
    the mains on a page of their own) is built by an agent key over MCP and opened two ways, each its own table:
    `components-icons` on the 84-icon frame and `components-page` on the first screen. The page's frames all load
    whichever one it opens on; it is not opened fit to the screen, where its screens' fine text is too small for
    the blank frame check to tell from a blank frame. The seed
    is built once through the working tree's server, as a person (and for the component canvas, an agent) would
    make the canvases, and rebuilt when the fixtures, generators or schema change.
  - A run: open the canvas on its first frame, drag a frame by its title and back, zoom out to 10%, pan, zoom in
    to 100%, pan, pan fast three screens out and back (at 100%, then at 25%), ⇧1, five seconds idle, then the next
    page and back on a canvas with pages. The component canvas's views play none of these but the idle; on
    `components-page` the run first zooms to 100% about the first Card copy's title (unmeasured), then
    double-clicks it, types over it and presses Escape, which ends the edit and sends its one save. A probe in the
    editor's page (never in a frame) samples every animation frame and where the world is on screen, from two
    empty markers it places in `.world`, so it reads any camera however it is built. A run stops when anything
    covers the middle of the canvas.
  - The rows: per gesture, fps while the input runs, the worst frame, how long the camera kept moving after the
    last input, and blank frames on screen (frame-seconds); for the open, every frame document in
    (`doop:frame-updated`; all of the page's frames, on screen or not), the screen complete, the longest task and
    Chrome's memory once settled; for the edit in a copy, from the Escape until the answer to its
    `PATCH /api/frames/:id` is in (the run fails when that answer lacks the typed text); Chrome's CPU while idle
    (all its processes) and its memory at the end. Memory is the operating system's count for all of Chrome's
    processes (private bytes on Windows), since a frame's document lives in its own process, out of the page's
    reach (`performance.measureUserAgentSpecificMemory` needs a cross-origin isolated page, and the
    DevTools heap metrics see one process). Blank frames come from the screen recorded during the run (not while idle): each
    frame is rendered alone once as a reference (cached; in a Chrome that keeps sandboxed iframes in their
    parent's process, since Chrome 158 dies of one written into a blank tab otherwise; one that brings Chrome down
    anyway gets none and is not judged),
    and a frame on screen counts as blank when half the cells where its reference has texture are flat. Raw results, with every run's camera log, are saved in
    `doop-bench-canvas/results/`.
  - Reading it: each cell is the median of the rounds with their range. A branch row is marked better or worse
    when every branch run is outside the range the base showed against itself (the two ranges do not meet) and
    the medians differ by at least a floor (a frame at 60 Hz, two for the camera stopping, 3 fps, 0.2
    frame-seconds, 10% of a core, 50 MB) and 10% of the base's median. Fewer than three runs a side give no
    verdict (two against two miss each other by chance one time in three), and neither does a row where a run
    measured nothing (a load timed out, the screen never completed); its cell counts that run as failed.
    Run of a build against itself, a full run's medians move by up to a third between builds on the noisiest rows
    (camera stopping after a pan, blank frames after ⇧1, the open on 60 frames), and about 3 rows in 90 are marked
    by chance: re-run a marked row's canvas and gesture (`--canvas`, `--gestures`) before trusting it.
