# TESTING - doop

How the test suite is laid out and run: projects, the browser fixtures, the CI browser and the Linux container. Read on
demand (not auto-imported): open it before writing or debugging a server or browser test. The tools and versions are in
`package.json`.

## Which tests to run

- `bunx vitest run --changed origin/main` runs the tests that import what you changed, directly or through other files.
- It misses most server and browser tests: they start the server or load the built app, which Vitest does not see as an
  import (a change to `server/workspaces/folders.ts` does not pick `folders.server.test.ts`). Search `tests/` for the module, route
  or component you changed and run those files too.
- Run `bun install` first in a new checkout. It generates `server/optionalEnv.ts`, and without that file `--changed`
  selects most of the suite.
- The whole suite (`bun run test`) can take over 20 minutes on a machine that is doing other work. Leave it to CI.
- If a test hits a time limit, run its file once more on its own before looking for a bug: other work on the machine
  may have slowed it down.
- Say in the PR which tests you ran and which you left to CI.

## How the suite is laid out

- Vitest 5 - unit/integration tests across `server/` and `src/`; run via `bun run test`
  (`vitest run`). Tests live in `tests/`, sorted into projects by name (`vite.config.ts`): a file
  that starts a server is `*.server.test.ts`, one that drives Chromium `*.browser.test.ts`, one that
  launches its own Chromium through the server's renderer `*.chrome.test.ts` (project `chrome-unit`),
  one that runs without isolation `*.fast.test.ts` (project `unit-fast`, `isolate: false`: a worker
  imports the modules once and runs file after file on them), and the rest are `unit`, isolated, where
  a new file starts. A fast file runs in Node and mocks, stubs and fakes nothing; lint holds it to that
  (`fast-tests/no-isolated-apis`, [LINT.md](LINT.md#js-plugins)), and dropping `.fast` from its name
  moves it back to `unit`. A run starts only what its selected files' projects need (the migrated
  database template, `tests/globalSetup.server.ts`; Chromium, `tests/globalSetup.browser.ts`), and
  `startServer` / `pagePerTest` refuse a file in the wrong project.
- The database template and the built fixtures are kept between local runs (`keptBuild()` in
  `tests/globalSetup.server.ts`): a `doop-test-cache-*` temp folder named by a hash of what the build
  reads, reused by the next run whose sources hash the same. A run works on its own copy, so a sweep
  by another run cannot take it away mid-run. The servers' compile cache is kept beside the template,
  under its key, and used in place (`keptCompileCache()`): a run that reuses the template boots warm,
  and its servers have nothing to write as they exit.
- A server test file that needs only a default-env server borrows one with `sharedServer()`
  (`tests/harness.ts`) instead of booting its own with `startServer()`: the run keeps a pool of them
  in vitest's main process (`servePool` in `tests/globalSetup.server.ts`), lends each to one file at a
  time and stops them at the run's end. A shared server is not reset between files, so a file that
  borrows one makes its own accounts under addresses no other file uses, asserts nothing about the
  server as a whole and never reboots it. A file that fails on a shared server and passes with
  `DOOP_TEST_OWN_SERVER=1` (a server of its own) was broken by a file before it; the run's end names
  those files.
- A test of what is stored does not restart the server, which takes seconds: `server.sql()` asks the database while the
  server runs (after `server.settleWrites()`), and `server.dropIdle(canvasId)` drops a canvas from memory, so the next
  request reads it from storage. Restart only when the restart is what the test is about, such as sockets on the
  actor runtime, which outlive the server that let them in.
- A test that runs without a database mocks `server/db/persist.ts` with the shared stand-in
  (`tests/support/persistStandIn.ts`), never with a stub of its own:
  `vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())`.
  It takes every write and holds nothing to read, except activity lines and frame versions, which it lists back. A
  test about one call replaces that one (`persistStandIn({ saveTask: … })`) or watches it with `vi.spyOn`. The stand-in
  is typed as the module: a function added to `persist.ts` fails the type check until it is there too.
- Browser tests drive one shared Chromium and one fixture server (`tests/browser.ts`), which
  `tests/globalSetup.browser.ts` starts before any worker runs. The server hands out a production build:
  `tests/fixtures.vite.config.ts` is the app's own build with every `tests/fixtures/*.html` as an
  entry beside `index.html`, built as its own `vite build` process with `NODE_ENV=production` (and
  kept between local runs, above) and served from a temp directory by `vite preview`; there is no dev
  server and no live-reload client. A file calls `pagePerTest()` for a page per test in its own
  context (focus emulated, 30s navigation bound) and `fixtureUrl()` for its page. A fixture
  exposes what a test needs on `window`; a test cannot import `/src/...` from the page. A test of
  what the canvas page itself does mounts the real `CanvasPage` with no backend
  (`tests/canvasPageFixture.ts`: the room's socket stubbed, the session and API answered by the
  test). Only a test about what the server does starts one, and serves the same build in front of
  it with `serveBuilt(proxy)`: `pageControls.browser.test.ts`, whose subject is the room's broadcasts
  racing the HTTP responses and undo against the stored pages.
- CI runs the browser tests on the Chrome for Testing build named in `.chrome-version`, installed
  by `.github/actions/chrome` in every job that runs one and passed as `CHROME_PATH`, so a runner image update cannot change the
  browser without a commit. `bun run test:linux [vitest args]` (`scripts/test-linux.sh`,
  `tests/linux.Dockerfile`, needs Docker) runs the suite in a two-CPU Linux container, for a
  test that fails on CI and passes on a Mac, and for the clipboard tests a Mac skips; on Apple
  Silicon the container uses Debian's Chromium, since Chrome for Testing has no Linux arm64 build.
- A test that needs the local actor runtime skips itself on `process.env.DURABLE_ACTORS_CONTROL_PLANE_URL`, so the
  ordinary run needs none. `bun run test:actors` starts a runtime and runs every test file that names a
  `DURABLE_ACTORS_*` setting (`scripts/actor-tests.ts`); CI's `test-actors` job is that command, its browser tests on
  a runner of their own. So the gate itself puts a file in the job, in any project, for the whole file or one test of
  it, with no name or list to keep up. Write it in the test file: a gate in a helper under `tests/` is refused, by the
  command and by `tests/actorTests.fast.test.ts`.
  Such a file runs in the ordinary shards too, with what it does not gate. Name files to run only those, or `tests/`
  for the whole suite with a runtime.
- A run sweeps what killed runs left (`tests/leftovers.ts`): `doop-test-*` folders unused for three hours, old
  PGlite dumps and, if it starts servers or Chromium, orphaned Chromiums and unused puppeteer profiles.
  `bun run test:clean` sweeps all.

## Agent evals

- `bun run agent-eval` (`scripts/agent-eval/index.ts`) scores component edits on synthetic canvases. It creates a
  temporary local app for each run and runs signed-in agent CLIs, which may incur charges. Press Ctrl+C to stop the
  agents and remove the temporary app; completed runs keep their transcripts, under `~/.doop-agent-eval/`, which stay
  local. Use `--tasks`, `--agents` and `--repeat` to narrow a run. The `agentEvalChecks` tests verify scoring on fixtures
  without contacting model providers.
