# Fonts, images and hosted assets

Behaviour notes, read on demand (not auto-imported). Each entry says how the feature works now: when a change
alters it, edit the entry in place rather than appending, and leave dates and PR numbers to git. Index of every
page: [INDEX.md](INDEX.md).

## Fonts

- Custom fonts (`shared/fonts.ts`, `server/assets/fonts.ts`, `server/assets/fontLibrary.ts`, `server/assets/fontFile.ts`): font libraries, one
  per workspace (used on its canvases) and one per person (used on their personal canvases),
  managed in Settings → Fonts and Workspace → Fonts (`FontLibrary.tsx`, strings in the `fonts`
  catalog) over `/api/fonts`
  (`?workspace=` for a workspace's, members only); `GET /api/canvases/:id/fonts` is a canvas's.
  Uploads are TTF/OTF/WOFF/WOFF2 up to 10 MB, one face per file; `fontFile.ts` reads format,
  family (name id 16, else 1), weight (a variable font's `wght` range) and style from the bytes.
  It skips blank names and the placeholder `false` (case-insensitive) before ranking languages.
  A file without a usable family is refused. MCP `upload_font` checks library access and plan limits
  before issuing a local ticket. At the family limit, pass an existing `family` to add or replace a face.
  Omitting it returns the available names. The server checks the family from the file again before saving.
  It uses zlib for WOFF and brotli for WOFF2, with no font library dependency. Decompression is
  bounded before it starts (1 MB per metadata table, 48 MB for a WOFF2 stream). Bytes are an ordinary `/a/`
  asset, so removing a font never breaks a frame that loads it; re-uploading a face replaces it
  (writes queue per library, so racing uploads of one face leave one row). Libraries are read from Postgres; a frame
  write cannot wait for that, so the library a canvas designs with is read when the canvas opens and held while one is
  in memory (`server/canvas/heldFonts.ts`): read again after 10 s and by every change, before it is answered.
  A frame stays self-contained: `withFontFaces` adds the `@font-face` rules for the library
  families its CSS names to one `<style data-doop-fonts>` block in its own HTML (only adds, never
  removes). `actions.createFrame` / `updateFrame` / every append chunk run it on every write
  (`withCanvasFaces` in `server/canvas/frames/canvasFaces.ts`; mid-stream a fragment from its first chunk, a
  document once a complete `<head>` or `<body>` tag has arrived (`topSettled` in
  `shared/frameCompose.ts`), so the first section's screenshot already has its fonts and tokens),
  and the editor runs it on each save of an edit (`withUsedFonts` in `src/lib/customFonts.ts`), so a family picked from the Design panel's "Custom
  fonts" group renders at once. Every renderer that reads frame HTML (screenshots, PDF
  export, iOS) gets the font that way. Agents see the library as `fonts` plus a note in
  `get_canvas` and as a system block in the resident agent (`libraryBrief`): name the family,
  never load it from Google Fonts. Tests: `fonts.fast.test.ts` (a real WOFF2 in `tests/fixtures/fonts`), `fontLibrary.server.test.ts`,
  `fontLibraryRace.test.ts`, `fontFrameWrites.test.ts` (faces on create, stream end and idle; an idle close sends viewers the
  healed document, so a cut-off script never runs).
- Hosted fonts (`shared/webFonts.ts`): the Design panel's font menu offers the "Fonts" group, a
  curated roster of open families on Google Fonts (`WEB_FONTS`, each with its css2 axes), plus
  two "Device fonts" (system UI, system monospace) labelled as varying by viewer; the OS stacks
  (Georgia, Verdana, Trebuchet, Helvetica, Arial, Times, Courier) were dropped from the menu since
  the server's renderer has none of them and exports disagreed with the editor. Naming a roster
  family in CSS is all it takes: `withWebFontLinks` adds one `<link rel="stylesheet"
  data-doop-webfonts>` for the roster families the frame names and does not load itself (a
  library family of the same name wins, and leaves the link when uploaded later), run wherever
  `withFontFaces` runs (`actions` on every write, `withUsedFonts` on the editor's saves). The screenshot and
  PDF renderers already admit the two Google Fonts origins. Agents get the roster as `webFonts`
  plus a note in `get_canvas` and in the resident agent's `# Fonts` block (`webFontsBrief`).
  Self-hosted instances without outbound internet render roster fonts as their generic in
  exports. Tests: `webFonts.fast.test.ts`, the hosted case in `fontFrameWrites.test.ts`, the font pick in
  `elementPanel.browser.test.ts`.
- Fonts from this computer (`src/lib/localFonts.ts`, `desktop/src-tauri/src/fonts.rs`): in the
  desktop shell the font library card has "Add from this computer" (shells advertise it with
  `__DOOP_LOCAL_FONTS__`). `fonts_choose_local` opens the native file panel in the platform's
  fonts folder (the person's own first) and remembers the picks; `fonts_read_local` hands the
  page one picked file's bytes once, by that path and no other, and the page uploads it through
  the ordinary `POST /api/fonts`, so a local font becomes a library font rather than a
  device-only reference. Collections (`.ttc`, `.dfont`) and files over 10 MB are left out by
  name. A confirm dialog before the upload says the fonts are shared with the library and that
  OS fonts are often licensed for one person; Doop checks no licences (Figma's posture for shared
  fonts). Tests: the Rust unit tests in `fonts.rs`, `localFonts.fast.test.ts`.

## Images and icons

- For full browser saves, imports and Design Sync, `server/canvas/frames/frameAssets.ts` moves base64
  images (up to 5 MB) and fonts (up to 10 MB) to absolute `/a/` URLs, preserving the document's
  own font descriptors. Each write moves up to 256 distinct files: with more, an import is refused
  and a person's own save keeps them all in the frame. A keyed digest of the
  canvas ID and file bytes lets pages on that canvas reuse the same asset. Extracted images skip
  model descriptions, including on restart (`describe_skipped = 'inline'`).

- Image uploads (`server/assets/assets.ts`) recognize PNG, JPEG, WebP, GIF, SVG and still AVIF by their bytes.
  Doop stores AVIF unchanged and serves it as `image/avif`. As with other raster images, the description
  worker sends the model a JPEG preview and agents get the original image URL.

- MCP `upload_asset` with `local_file=true` returns one `upload_url` and a curl command. With `count`
  (1–50) it returns `upload_urls` for the whole batch. A successful PUT consumes one URL. A failed PUT
  leaves it available until its 15-minute expiry. Image and font uploads share a per-account allowance
  of 120 tickets or direct uploads per minute, five active transfers and 512 MiB per minute by default.
  Each batch needs enough slots for every ticket. Only transfers use the byte budget. Tests:
  `rateLimitWiring.test.ts`, `planLimits.server.test.ts`.

- Uploaded assets from the bucket (`GET /a/<id>.<ext>` in `server/assets/routes/assets.ts`, `signedGetUrl` in
  `server/assets/storage.ts`): the URL in frame HTML is always `/a/<id>.<ext>` on Doop's origin. By default the
  server reads the asset's row, downloads the object and sends it (immutable, nosniff, open CORS). With
  `ASSET_REDIRECTS=true` and a bucket it answers with a 302 to a signed link on the bucket instead, with
  no database read and no bytes through the process: sandboxed frames share no browser cache, so a
  canvas of twenty frames asks for the same image twenty times. The link is signed at the start of its
  UTC day and valid for two, so it is the same URL for everyone all day and caches; the redirect is
  cacheable until the day ends and carries the open CORS header, because a CORS fetch (a font, a CSS
  mask) checks every hop. The bucket therefore needs a CORS rule allowing GET from any origin before
  the switch goes on. An SVG, a HEAD request (a link is signed for GET alone) and a deployment on local disk keep the default path, a missing asset is
  the bucket's 404, and `?download` names the file through the signed link. The server's own renderer follows
  the redirect too, and lets a signed link through as it lets `/a/` through (`isSignedLinkUrl`), outside the
  size limits it puts on other sites' resources. Tests:
  `assetRedirect.test.ts`.
- Frame images from the bucket (`GET /i/<frameId>.<ext>` in `server/assets/routes/assets.ts`, `server/render/previews.ts`): a
  frame's image is cached in memory per version for five minutes. By default the cache holds the bytes
  and the server sends them. With `ASSET_REDIRECTS=true` and a bucket, a whole-frame render goes under
  `render/`, the cache keeps its key and `/i/` answers with a 302 to a signed link (one minute on both).
  After a miss or restart, public links look for today's file (`server/render/renderStore.ts`), e.g.
  `render/f1_42_2x_2026-12-14.png`. The name includes the frame ID, saved version, scale, JPEG
  quality when applicable, UTC date and format. The date changes at midnight even for a warm entry.
  One bucket HEAD checks that exact file without reading HTML or image bytes. Concurrent requests
  share the check and any resulting render. Hits and misses are remembered for five minutes. Each
  IP can start 200 checks per minute, then requests fall through to the normal render budget.
  A hit spends no render budget. Editing the frame changes its filename immediately. Changing a
  shared token or component alone leaves public files reusable until midnight UTC, including for
  frames that use it. A bucket lifecycle rule on
  `render/` removes old files independently. A layer's cut-out, an agent's screenshot and a
  dashboard preview (`thumb/`) never go there. A HEAD, a `?download` and an agent app's preview card
  (`?card`, whose host loads images from Doop's origin alone) use separate captures with unique names.
  The server reads those files back. They and agent screenshots share the five-minute cache with
  per-frame dependency checks, separate from public redirects. A failed bucket lookup falls
  back to rendering and a render the bucket refuses is served from memory. An agent's screenshot (MCP
  `get_frame_screenshot`, the Doop Agent's `screenshot_frame`; `frameScreenshot`) is this cache's
  `/i/<id>.jpg?scale=<n>&quality=90&card` image: a JPEG at quality 90 (half the capture time of a PNG on the remote
  browser, a third of the bytes; a frame with no background is drawn on white), answered from the cache
  while the frame, the tokens it names and the components it uses are as they were, one render for a burst,
  and never taken off the per-IP render budget. The preview card's `image_url` (`previewOf`,
  `server/agents/chatgptApp.ts`) uses that URL. The card shares the finished screenshot, separately from
  downloads. Both tools accept `finish_animations: false` for a fresh capture that leaves animations
  running and neither reads nor fills the cache. For that capture the card links to the frame
  without requesting a second image. An explicit `delay_ms` (CLI `--delay-ms`, 0–10000) replaces
  the 120 ms wait after fonts settle and takes a fresh screenshot with natural playback unless
  `finish_animations: true` is explicit. A timed chat card loads the same JPEG by its own
  `?capture=` key. Stale or missing captures return 404 and never start a render.
  The Doop Agent's picture is cut to the top 4000px of a taller frame, an image of its own in the cache. Tests:
  `previews.test.ts`, `mcpScreenshotCache.test.ts`, `assetRedirect.test.ts`.
- Icons and stock photos from Doop's origin (`server/assets/hostedCopies.ts`, `server/assets/iconProxy.ts`,
  `server/assets/photoProxy.ts`): `search_icons` hands out `/icons/iconify/<prefix>/<name>.svg` and `search_images`
  `/photos/pexels/<id>.jpeg?w=&h=` (the provider in the path, so another source can sit beside it), which the server fetches from Iconify or Pexels the first time
  anything loads them and keeps in the bucket (`iconify/` and `pexels/<sha256 of the source URL>.<ext>`)
  and a small in-memory LRU. Only each source's known options pass (Iconify `color`, `width`,
  `height`, `rotate`, `flip`, `box`; Pexels `w`, `h`, `dpr`, `fit`, an unsized photo getting the
  940x650 search size, never the original), redirects are refused, and source fetches are capped
  (icons 16 running and 64 waiting, photos 8 and 32; past that a 503 with `Retry-After`). Served
  like an `/a/` asset (nosniff, open CORS, a script-free CSP on SVG; photos immutable). Hotlinks to
  `api.iconify.design` rendered blank in screenshots on and off, since the hosted renderer fetched
  them itself; the renderer (`loadFrameInto`) also points a frame's existing Iconify and Pexels
  hotlinks at Doop before loading it. Pexels' licence
  allows rehosting; arbitrary hotlinked images are never copied. Every frame write also points
  Iconify hotlinks (slash or colon form) at Doop (`shared/hostedIcons.ts`, through the canvas
  supplies' `iconOrigin` and on a stream's healed partials; component templates are read and
  derived in that form through the write store's `iconOrigin`) and starts fetching the copies two
  at a time (`warmHostedIcons`), since viewers' browsers loading a canvas full of hotlinked icons
  drew a 429 from Iconify and left icons blank until a reload. Canvas actors do not rehost yet.
  Tests: `iconProxy.test.ts`, `photoProxy.test.ts`, `iconFrameWrites.test.ts`.

## Image descriptions

A small vision model writes, once per uploaded image, what the picture shows, so an agent arriving on a canvas knows a
frame holds a checkout screenshot and when to look at the pixels.

- What is described (`server/assets/imageDescriptions.ts`, `shared/imageDescriptions.ts`): every PNG, JPEG, WebP, GIF
  and AVIF stored for a canvas (`DESCRIBABLE_IMAGE_MIMES`), whether pasted, dropped, uploaded over MCP or generated.
  `storeAsset` emits `asset.stored` and the upload never waits. SVG, fonts and files moved out of a frame's markup
  (`describe_skipped = 'inline'`) are not described.
- The turn: the image is resized to a long edge of at most 1500 px and flattened to JPEG, and one model turn without
  tools asks for under 120 words on the content, layout, copy and palette. It asks for at most 400 output tokens, a cap
  the ChatGPT transport doesn't support, and the text is cut at 1,200 characters.
- The queue is in memory and runs `DESCRIBE_CONCURRENCY` (2) jobs at a time. The asset row is the recovery record: at
  boot the undescribed images on a canvas with attempts left and no `describe_skipped` are queued again, and once each
  has had a first try one log line counts what became of them. There is no claim across processes, so nothing promises
  exactly once.
- A 20 s deadline covers every awaited step of a job, from the first asset lookup to saving its failure. Nothing new
  starts after it; a query already sent may still finish, but holds no worker slot.
- A failure (lookup, storage, model or write) is tried again after `DESCRIBE_RETRY_MS` (30 s), three attempts in all.
  When the failure itself can't be saved, the count stays in memory and is written before the next model work; a restart
  loses it. A saved count never goes down.
- `DESCRIBE_PER_CANVAS_PER_DAY` (200) caps attempts per canvas and UTC day, failed ones included, counted in memory. An
  image over it stays undescribed, is logged once per canvas a day, and may be described after a later boot.
- An image no model may describe is left undescribed for good: `describe_skipped` says why (`off`, `no-model`,
  `text-only`, `no-canvas` for a deleted canvas, `missing` for bytes no longer stored) and it is never queued again.
  Connecting a model or switching descriptions back on covers new uploads only. Migration 0050 marked the images from
  before the feature as out of attempts, so nobody is billed for them.
- Success stores `description`, `described_at` and `described_by` on the asset and broadcasts `asset:described`. It
  never changes frame HTML, alt text, versions or activity.

Who pays:

- `assets.owner_id` is the signed-in uploader's id, not the canvas owner's, and `uploaded_by` only a display name, from
  which a payer is never guessed. Each person's mode is in `image_description_prefs`: `account` (the default), `server`
  or `off`. `describerFor` decides:
  1. `off` for the uploader or the canvas owner stops it.
  2. An uploader on `server` uses the server's model only, past both accounts.
  3. Otherwise the uploader's connected accounts that can see images, the default connection first and the rest in
     connection order. Agents running on a person's own computer are never used.
  4. Then the canvas owner's accounts, if the owner's mode is `account`. An upload with no known uploader starts here.
  5. Then the server's model. With none, the image stays undescribed.
- A failed account lookup is a failure to retry, not a reason to charge the next person, and neither are a model's
  error, spent credits or a timeout. The choice is saved before any storage or model work (`describe_payer_id`, null for
  the server, and `describe_provider`), so retries, also after a restart, keep the payer. If that account is
  disconnected or its consent withdrawn, the job ends instead of finding another payer.
- Models (`accountDescriber`, `serverDescriber`, `DESCRIBER_MODELS` in `shared/modelMenu.ts`): the provider's small
  vision model (Haiku, Gemini Flash, Mistral Small), whatever model the person picked for design work. Accounts not on
  that list run their own model at low effort if it sees images; ChatGPT and OpenAI are left off on purpose, since the
  ChatGPT backend's models differ per subscription. The server uses Haiku, Mistral Small or its Azure deployment.
  Descriptions don't use up free tasks.
- `GET` and `PUT /api/image-descriptions` read and save the mode, with a preview of the model that would run and who
  would pay (`paidBy`). The preview knows no canvas, so it leaves out a canvas owner's account. The card is in Settings
  → Doop Agent.

What agents see:

- `get_canvas` and `get_frame` list a frame's `images: [{ src, description }]` from `asset_refs`, the description null
  while there is none, and tell the agent to look at the relevant ones. The Doop Agent reads a frame's with
  `get_frame_images`, up to 20 at a time. It marks a frame `pasted` only when the frame is nothing but one image layer
  (`isStandaloneImage`): a reference, not a design to edit.
- Known gaps: a description that arrives during a run doesn't reach that run, and the editor shows none.
- Tests: `imageDescriptions.test.ts` (queue, payer, retries), `describerModels.test.ts`, `mistralServerTier.test.ts`,
  `imageDescriptionsMcp.test.ts`, `imageDescriptions.server.test.ts`, `imageDescriptionsCard.test.tsx`.
