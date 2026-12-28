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
  Without a usable family it refuses the upload before checking the plan or storing the file.
  It uses zlib for WOFF and brotli for WOFF2, with no font library dependency. Decompression is
  bounded before it starts (1 MB per metadata table, 48 MB for a WOFF2 stream). Bytes are an ordinary `/a/`
  asset, so removing a font never breaks a frame that loads it; re-uploading a face replaces it
  (writes queue per library, so racing uploads of one face leave one row).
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
- Image descriptions (`.context/specs/image-descriptions.md`, `server/assets/imageDescriptions.ts`,
  `shared/imageDescriptions.ts`): eligible uploads emit `asset.stored` and get an asynchronous
  description. Billing resolves uploader → eligible canvas owner → server; Off on either
  person stops analysis, and a server-only uploader bypasses both accounts. The stable uploader
  ID is `assets.owner_id`; migration 0050 persists `describe_payer_id` and `describe_provider`
  before work so retries never change payer. Runtime errors do not trigger billing fallback.
  The in-memory queue defaults to two concurrent jobs, three attempts 30s apart, and 200
  attempts per canvas per UTC day (counter resets on restart). A 20s deadline bounds storage,
  resizing and model work. Startup recovers unfinished raster assets on a canvas and logs one
  line for the batch. An image left undescribed for good (off, no model, canvas or bytes gone)
  is marked in `assets.describe_skipped` (migration 0073) and never requeued, so a model
  connected later describes new uploads only. Migration 0050 excludes pre-feature history. Settings uses `image_description_prefs` and
  `GET`/`PUT /api/image-descriptions`. Agents read `images` on frame summaries. The resident reads one frame’s images on demand with
  `get_frame_images`; only standalone image layers are marked pasted references. Success broadcasts
  `asset:described` without changing frame HTML. Tests: `imageDescriptions.test.ts`,
  `describerModels.test.ts`, `imageDescriptionsMcp.test.ts`, `imageDescriptions.server.test.ts`,
  `imageDescriptionsCard.test.tsx`.
