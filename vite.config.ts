import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { fileURLToPath } from 'node:url'
import { frameRuntime } from './src/frame-runtime/vitePlugin.ts'
import { fontPreload } from './scripts/vite/font-preload.ts'

/* Dev ports. The defaults are the only ones anyone normally needs; the env
   overrides exist so a second worktree can run its own pair without fighting
   the first for :4300/:4400. PORT is the same variable the server reads, so
   the proxy always points at whichever backend this `npm run dev` started. */
const apiPort = Number(process.env.PORT || 4400)
const webPort = Number(process.env.VITE_PORT || 4300)
const api = `http://localhost:${apiPort}`

/* Test files are sorted into projects by name, and each project starts only what its files need:
   a run of unit files starts no server template and no Chromium. A file that starts a server is
   named *.server.test.ts, one that drives Chromium *.browser.test.ts (a browser file may start a
   server too); tests/harness.ts and tests/browser.ts refuse a file in the wrong project.
   Every other file is a unit file, run isolated (project unit): a fresh module graph per file, and
   where a new file starts. Two names opt out of that:
   - *.fast.test.ts (unit-fast) runs without isolation: a worker imports the modules once and runs
     file after file on them. Such a file runs in Node and mocks, stubs and fakes nothing (vi.mock
     binds a mock into modules a later file would import as they are); lint holds it to that
     (scripts/lint-fast-tests.mjs).
   - *.chrome.test.ts (chrome-unit) starts Chromium through the server's renderer
     (server/render/screenshot.ts), in the test's own process. Their own project, so a run (or a CI shard)
     of the other unit projects needs no browser installed. */
const notTests = ['**/node_modules/**', '**/.claude/**']
const serverTests = '{tests,addons/tests}/**/*.server.test.{ts,tsx}'
const browserTests = '{tests,addons/tests}/**/*.browser.test.{ts,tsx}'
const fastTests = '{tests,addons/tests}/**/*.fast.test.{ts,tsx}'
const chromeUnitTests = '{tests,addons/tests}/**/*.chrome.test.{ts,tsx}'
const clipboardTests = [
  'tests/canvasClipboard.browser.test.ts',
  'tests/elementContextMenu.browser.test.ts',
  'tests/pageCanvas.browser.test.ts',
]
/* On CI a browser test that fails is run once more: most red CI runs were a browser test timing out
   on a loaded runner, and a rerun of the shard passed. A test that passed only on its retry is listed
   under "Flaky Tests" in the job's summary (vitest's GitHub reporter), so a flake that is a real bug
   stays in view. Locally a failure fails at once. */
const browserRetry = process.env.CI ? 1 : 0

export default defineConfig({
  plugins: [react(), tailwindcss(), frameRuntime(), fontPreload()],
  test: {
    /* agent worktrees live under .claude/ inside the repo; their copies of the
       suite must not run as ours */
    exclude: notTests,
    setupFiles: ['tests/setup.ts'],
    /* runs on every invocation; the projects below carry the setup that costs */
    globalSetup: ['tests/globalSetup.ts'],
    /* an expect.poll in a browser test reads the page through several round
       trips (a frame's iframe, then its document); on a loaded runner one read
       alone has outlasted vitest's 1s default, and the poll failed without
       ever seeing an answer. 15s, the bound of every other page wait. */
    expect: { poll: { timeout: 15_000 } },
    /* vitest runs a project's globalSetup only when one of its files is selected; the template
       and Chromium are started once per run whichever projects ask (runSetup() in
       tests/globalSetup.server.ts) */
    projects: [
      {
        test: {
          name: 'browser',
          include: [browserTests],
          exclude: [...notTests, ...clipboardTests],
          globalSetup: ['tests/globalSetup.browser.ts'],
          retry: browserRetry,
        },
      },
      // Browser contexts share the system clipboard, so these files must run one at a time.
      {
        test: {
          name: 'clipboard',
          include: clipboardTests,
          fileParallelism: false,
          globalSetup: ['tests/globalSetup.browser.ts'],
          retry: browserRetry,
        },
      },
      { test: { name: 'server', include: [serverTests], globalSetup: ['tests/globalSetup.server.ts'] } },
      { test: { name: 'unit', exclude: [...notTests, serverTests, browserTests, fastTests, chromeUnitTests] } },
      { test: { name: 'unit-fast', include: [fastTests], isolate: false } },
      { test: { name: 'chrome-unit', include: [chromeUnitTests], globalSetup: ['tests/globalSetup.chrome.ts'] } },
    ],
    /* seven files drive a real Chromium; closing one under a full parallel
       run can outlast the 10s default */
    hookTimeout: 30_000,
    /* a timeout is there to catch a test that hangs, not one that ran on a
       busy machine: vitest's 5s default is sized for unit tests, and here
       tests boot servers, migrate databases and drive Chromium on shared CI
       cores, where a 300ms test can take 5s. Slow tests still show in the
       report (slowTestThreshold) without failing the run. */
    testTimeout: 30_000,
    slowTestThreshold: 2_000,
  },
  /* Error tracking resolves minified stack frames through the .map next to
     each bundle. The source is public (AGPL), so the maps are too; browsers
     only fetch them when devtools open. Gzipping every chunk only to print its size is skipped. */
  build: { sourcemap: true, reportCompressedSize: false },
  /* mupdf finds its .wasm next to its own module through `import.meta.url`;
     pre-bundling would move the module and lose the file */
  optimizeDeps: { exclude: ['mupdf'] },
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    port: webPort,
    /* cargo's build output is huge and, on Windows, its binaries stay locked
       while the shell runs (EBUSY); nothing under it is ever served by vite */
    watch: {
      ignored: ['**/desktop/src-tauri/target/**'],
    },
    /* the doop-sync snippet posts to /ingest from foreign origins; vite
       answers CORS preflights itself before the proxy, so its default
       same-origin policy would block what the express server (prod) allows */
    cors: true,
    proxy: {
      /* changeOrigin stays OFF so the backend sees the web origin's Host and
         better-auth builds OAuth discovery/authorize URLs on that origin —
         the one that serves the login page and that MCP clients connect to */
      '/api': { target: api },
      '/mcp': { target: api },
      '/local-agent': { target: api },
      /* frame images only — a bare '/i' prefix would swallow /integrations */
      '/i/': { target: api },
      '/a/': { target: api },
      '/u/': { target: api },
      '/ingest': { target: api },
      /* the editor extension's server routes; /editor/connect is the app's page */
      '/editor/exchange': { target: api },
      '/editor/embed': { target: api },
      '/editor/whoami': { target: api },
      '/editor/sign-out': { target: api },
      /* the doop CLI's sign-in exchange and device polls; /cli/connect and /cli/device are the app's pages */
      '/cli/exchange': { target: api },
      '/cli/sign-out': { target: api },
      '/cli/device/code': { target: api },
      '/cli/device/token': { target: api },
      '/relay': { target: api },
      '/blog': { target: api },
      '/robots.txt': { target: api },
      '/sitemap.xml': { target: api },
      '/.well-known': { target: api },
      '/ws': { target: `ws://localhost:${apiPort}`, ws: true },
    },
  },
})
