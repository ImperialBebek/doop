# App shell and frontend

Behaviour notes, read on demand (not auto-imported). Each entry says how the feature works now: when a change
alters it, edit the entry in place rather than appending, and leave dates and PR numbers to git. Index of every
page: [INDEX.md](INDEX.md).

## App shell

- Frame runtime (`src/frame-runtime/`): the script every frame iframe runs (morphing posted HTML in,
  hit testing, text editing, styles, the key relay, prototype triggers), written as TypeScript modules
  and type-checked and linted with the rest of `src/`. `vitePlugin.ts` (registered in `vite.config.ts`,
  so dev, `vite build`, vitest, the fixture build and Storybook all get it) bundles `main.ts` with
  esbuild into one strict IIFE served as `virtual:frame-runtime`, and `FRAME_BOOTSTRAP`
  (`src/lib/frameRuntime.ts`) inlines it in each frame's `srcdoc`: frames stay sandboxed
  (`allow-scripts`, no same origin), so the script is never loaded from Doop's origin. Every frame
  compiles its own copy. A morph leaves alone a `<style>` or `<link>` a design script wrote into the head
  itself (Tailwind's Play CDN, CSS-in-JS): such a script writes it once, so taking it out left the design
  unstyled on the canvas. A save leaves those styles out of the frame's HTML (`serialize.ts`), and a copy that
  arrives in the HTML anyway is taken as the one already there (`morph.ts`, `tests/frameRuntimeScriptStyles.browser.test.ts`). A production build (Vite's `isProduction`: `vite build`, the fixture build,
  `build-storybook`) minifies it, local names included, and fails if a character above U+00FF is left
  in it (V8 would hold the script as a two-byte string and compile it slower); the dev server, vitest
  and Storybook's dev server keep it readable. Every module
  only declares; `main.ts` sets everything up in one order, since listeners on one target run in the
  order they were added. `channel.ts` pins the intrinsics the key relay and the command check rely on
  when it is evaluated, before any design script runs; the runtime's own timers come from
  `timers.ts`. The dev server rebuilds the script when one of its sources changes. Tests:
  `frameRuntimeBuild.fast.test.ts`, `frameRuntimeCss.fast.test.ts` and the `*.browser.test.ts` files that drive
  frames.
- Frame sessions (`src/lib/frameSession.ts`): each mounted frame has one, made by `frame/useFrameSession.ts` and kept
  outside React. Everything the editor says to the frame's runtime goes through it. It holds the private port and posts
  the canvas's document: a stream's chunks at most every 150 ms, each once the last one shows. The session numbers the
  documents it posts, the runtime counts the edits it sends back, and every reply and every edit carries both numbers
  (`DocumentStamp` in `src/frame-runtime/protocol.ts`). So the session knows which document the frame shows and which
  are on their way there, whatever order messages arrive in, and an answer about an older document can be told by
  itself. During a text edit, or when it comes from the frame's own last edit, a document is posted with the number of
  the last edit it holds (`basis`): the runtime refuses one that lacks a later edit (`outdated`), and gets it again with
  that edit in it. A frame read back after a save as the server has written it is no other document, and is not posted.
  A document nobody can type in (one with a script, or one an agent is writing) ends the text edit. `ask` first posts a
  change that is still waiting, in a stream once the last chunk shows. The answer is about the document the canvas has,
  or null: when that has changed meanwhile, or the frame was behind, it asks again. A stream is ahead of every answer,
  so there it is about the document the canvas had when it was asked. A request that changes the document is sent only
  once. A question that a newer one of its kind replaces takes a turn (`session.turn('click')`), so no caller counts its
  requests. `watch` keeps where elements are in `boxes` through every change of the document: the picked ones, those
  with a comment pin, the one whose Layers row is hovered. Only the canvas's own document can say that one of them is
  gone or has moved, so nothing does before the frame shows that one. The runtime tells once of images, fonts and
  stylesheets that load close together, and twice a second while they keep loading (`notifyLoaded` in
  `src/frame-runtime/commands.ts`), since all of these are asked about again each time. Code that only has a frame's id
  asks through `requestFrame` in `src/lib/frameBridge.ts`, which goes to the same session, and a panel that shows what a
  frame says reads it with `useFrameReads` (`src/hooks/use-frame-reads.ts`). Tests: `frameSession.test.ts`, where the
  test plays the runtime.
- Chromium shell (the macOS and Linux apps): `desktop/src-tauri-chromium` builds the same sources (its
  `[[bin]]` and build script point into `desktop/src-tauri`) on Tauri 3.0.0-alpha.7 with
  `tauri-runtime-cef` 3.0.0-alpha.8 (CEF 156, Chromium 156), so frame iframes render out of the
  editor's process. Same name, bundle id and executable as the WebKit app it replaces, so the
  WebKit app updates into it. Linking the CEF runtime makes `build.rs` set `cfg(chromium)`, which
  selects the runtime in `main()`. The profile lives in `design.doop.desktop/cef` under
  Application Support on macOS or the XDG data directory on Linux (`cef-dev` for debug
  builds). Only macOS migrates WebKit cookies and localStorage (`src/webkit_migration.rs`). Menu
  types go through `ShellRuntime`. Run it with `bun run dev:chromium` or `build:chromium` in
  `desktop/` (Tauri 3 CLI, needs cmake + ninja); see `desktop/README.md`.
  On macOS the release build uses its own `doop Safe Storage` keychain item for cookies.
  On Linux `src/pinch.rs` replays touchpad pinches on the page as Ctrl+wheel events, since Chromium
  before 160 ignores them under X11.
- The prototype player requests native full screen in the desktop shell
  (`src/lib/fullScreen.ts`, Tauri's `setFullscreen` and `core:window:allow-set-fullscreen`).
  In browsers and shells without that grant the player requests full screen on the document
  so portalled menus stay visible. The player tracks the system menu and browser exits through
  window resize and `fullscreenchange`. See `fullScreen.test.ts` and `prototype.browser.test.ts`.
- Interface language (`src/lib/i18n/`, no library): English (`en/`, the source catalog, one
  `as const` namespace per area), Brazilian Portuguese (`pt-BR/`), Simplified Chinese (`zh-CN/`)
  and Russian (`ru/`). Translations use `Catalog`, so a missing key fails typecheck.
  Components call `useT()` and `t('namespace.key', vars)`; `{name}`
  placeholders are type-checked. `Intl.PluralRules` selects `one`, `few`, `many` or `other` by
  `{count}`. Missing plural forms use `other`. A key kept
  in a table is a `PlainMessageKey` translated at render. The active language is this browser's pick
  (`doop-locale` in `localStorage`, Settings -> General), else the server's
  `DEFAULT_LOCALE` (`GET /api/locale-config`, asked once before React mounts), else `en`; the list
  lives in `shared/locales.ts`. `tests/i18n.test.ts` checks every catalog against English. Screens
  not yet converted still render English. Integrations can extend the tools catalog in each language.
- Canvas previews (`shared/canvasPreview.ts`): the frame dashboards, ⌘K, Automations and Admin show for a
  canvas is the one picked with "Set as thumbnail" (frame menu, `PUT /api/canvases/:id/thumbnail`, MCP and
  resident `set_canvas_thumbnail`; `canvases.thumbnail_frame_id`), else the first frame of the first page in
  reading order (hidden frames and standalone shapes skipped, demo frames only when nothing else is there).
  Telling a standalone shape apart takes its HTML, so the server works it out (`pickPreviewFrame`, which reads
  only the frames of the first page with a candidate) whenever a canvas is saved or a load reads frames, and
  stores it (`canvases.preview_frame_id`, migration 0061); while one of those frames is out of memory the
  preview stays as it was, except right after the thumbnail changed, when they are read first; a canvas not loaded since previews were
  stored shows its most recently edited frame; one worked out with nothing to show (every frame hidden or a
  standalone shape) is stored as '' and shows no preview. The web app shows no frame count; `/api/canvases` keeps `frameCount` for the shipped iOS and Android apps, MCP `list_canvases` dropped it. Tests: `canvasPreview.fast.test.ts`,
  `canvasThumbnail.server.test.ts`, `canvasThumbnailMcp.test.ts`.
- Home (`src/pages/Home.tsx`, its lists, dialogs and canvas actions in `src/components/home/`,
  `src/components/HomeHero.tsx`): a 12.5px rail (canvases, workspaces,
  explore, resources, agents, an Ask Doop pill bound to ⌘/), Import + New canvas in the top bar, and
  a hero over the brand's gradient wave: the hopping Disc-D, a greeting, a strip of suggestion chips
  (the "on" chip wears the drifting color beam from `src/styles.css`) and a composer. A prompt makes
  a canvas named after it (`src/lib/homePrompt.ts`), queues it as the first card asking for N
  drafts, and opens the canvas; a card that cannot queue rides along as the canvas composer's draft.
  The hero's top-right close button asks to "Hide Prompt Box" before hiding the whole prompt area.
  `src/lib/homePreferences.ts` remembers the choice in this browser under `doop.home.prompt-box-hidden`;
  Settings → General → Show Prompt Box restores it. The preference also updates other open tabs.
  Import makes a canvas and opens it with `?import=1`, which `useCanvasDialogs` turns into the import
  picker. `GET /api/canvases` lists the canvases a person has for good, newest change first, from Postgres
  (`listedCanvasesFor`; how in [access.md](access.md#where-access-is-read)), its name, last change, frame
  count and preview from the server's copy, and adds `people` (owner, then members) for the tiles' avatar stacks
  and the agents and open tasks of each (`agentWorkOf`, agents.md). The other counts and lists of canvases read
  the rows too (`server/canvas/canvasRows.ts`): the Community gallery (`GET /api/community`; its columns, `published_at`,
  `description` and `category`, are written only by a listing change, `PUT`/`DELETE /api/canvases/:id/publish`
  through `persist.writeCanvasListing`, and by closing a workspace's sharing, never by a content save: stored before
  memory changes, refused with a 503 `access_not_saved` when Postgres does not take it, like an access change), Admin's canvas index, stats and per-account counts, a
  workspace's and a folder's canvas count (a folder is deleted only when its rows say it is empty) and the
  first canvas `/api/welcome` lands on; the name, last change, frames, preview and copy count of a canvas the
  server holds come from its copy. A notice for many canvases (a library published, custom agents changed)
  goes to the canvases with a room open.
  The rail is `src/components/AppRail.tsx`, mounted by Home, Automations, Integrations, Community and
  Workspace alike (a page's own group goes in as children; Settings and Admin draw their own rails from
  the same `ui/dash.tsx` parts); it owns
  the ⌘K search palette (`CanvasSearchModal.tsx`), the connect-an-agent modal and the collapsed
  narrow state (remembered in `localStorage` under `doop-rail`). Every full-width rail, Settings and
  Admin included, ends on `RailFooter`: the desktop-app card, Feedback, Upgrade to Pro and the account
  row, face, name and an up/down chevron, all one trigger for the account menu (`AccountMenu named`; the
  narrow rail keeps the face alone).
  Home keeps the selected view in `/?scope=` (`mine`, `shared`, `ws:<id>` or `ws:<id>/<folderId>`, with
  `/` for All canvases). Signing in returns to the Home link. Creating an account there still opens the
  first canvas. A missing folder falls back to its workspace, a missing workspace to All canvases.
  Only `?workspace=new` opens the creation dialog once.
  The workspace in view opens under its row with All canvases, folders and the panes its role allows
  (`workspacePanesFor`). Workspace (`/w/<id>`), Settings and Admin keep the selected section in `?pane=`.
  `useUrlParam` reads these choices on reload, Back and Forward. Picking a different section adds a history
  entry, correcting a stale link replaces it (`tests/dashboardNavigation.browser.test.ts`).
  Home and the rail load the same lists through `src/lib/queries.ts`, which keeps the last answers, so a page change
  does not blink the rail's rows out; the rail fades only when collapsed or expanded. Only a list just read (`justRead`)
  sends a stale link home or closes the desktop tabs of canvases that are gone. A list that fails to load says so with
  Retry. Tests: `tests/homeLists.test.tsx`. Home reads the Workspace page's
  detail ahead while a workspace's canvases are in view (`prefetchQuery`), so its panes draw on
  the first frame instead of a skeleton; the page reads it again on arrival.
- Error boundaries (`src/components/ui/error-boundary.tsx`): a render error unmounts everything up to the nearest
  `ErrorBoundary`, which shows one line in the failed area's place ("This couldn't be shown", Retry) and reports it:
  to the console and to PostHog (`captureCaughtError`, with the component that threw), once per repeated failure.
  React keeps a caught error from `window.onerror`, so the exception autocapture would miss it. Where they sit:
  inside every `Panel` and `PanelTabPanel` (the panel keeps its place, the others and the composer keep running),
  around the canvas page's floating chrome (a panel that fails in its own body), each frame in the Stage's
  `FrameStack` (`FrameFailed` keeps the frame's box; a new version of the frame retries by itself) and the app
  root. Tests: `errorBoundary.test.tsx`.
- Activity feed (`ActivityList` in `src/components/ActivityPanel.tsx`, the Activity tab): each line is written to
  `activity` (`persist.saveActivity`) and sent to the canvas's room (`activity`) when its operation commits; the
  server keeps none in memory and boot reads none. The tab reads the canvas's newest `ACTIVITY_SHOWN` (100) from
  `GET /api/canvases/:id/activity` the first time it is shown after the room joins (`activityRead` in the store; an
  answer from an earlier join, `activityJoin`, is dropped), and joins them with the lines the room sent meanwhile.
  The route loads no frame HTML and waits for the canvas's lines still being written. The room's `init` carries an
  empty `activity`, for a browser from before. Home's feed (`GET /api/home/activity`) is one query over the
  canvases the person can see, each one's newest few first (`persist.readRecentActivity`), named as their rows name
  them (`canvasNamesFor`, which reads no frames); both read through the `(canvas_id, at)` index. Tests: `activityOnDemand.server.test.ts`.
