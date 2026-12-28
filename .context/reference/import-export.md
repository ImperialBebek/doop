# Import and export

Behaviour notes, read on demand (not auto-imported). Each entry says how the feature works now: when a change
alters it, edit the entry in place rather than appending, and leave dates and PR numbers to git. Index of every
page: [INDEX.md](INDEX.md).

## Export

- Frame image export (`src/lib/frameRaster.ts`, `src/lib/frameExport.ts`): the PNG / JPG download
  and Copy as PNG are drawn by the browser showing the frame, not by the server's Chromium. The
  runtime answers `doop:snapshot` with its live document (`exportSnapshot`: what an HTML copy
  loses is captured first, every `<canvas>` as its pixels, each `<img>` at the source the
  browser picked, a `blob:` image as its bytes (one still loading too), every stylesheet as the CSSOM holds it, adopted
  sheets included; an image still loading, lazy ones apart, is waited for first, since it has no picked source yet; `html: null` when a canvas is tainted, and the export goes to the server; `snapshotFrame` in
  `frameBridge.ts`, the store's HTML only when the frame is not mounted: a mounted frame that
  does not answer within its 15s is unreadable, and the server renders), `inlineDocument` turns it
  into one SVG sized to the frame, every image, stylesheet (both `@import` forms, cycles cut)
  and font fetched and inlined as a data: URL (an SVG drawn as an image loads nothing itself;
  scripts and `srcset` are dropped, as are comments and attribute names only HTML reads (`@click`, `:class`), which no XML parser takes back (#508), a link's `media` kept; a nested document (iframe, object, embed) sends
  the frame to the server, since it would be a hole in the picture),
  and the SVG is drawn onto a canvas at 2x from a data: URL (a blob: URL taints the canvas in
  Chromium) and encoded. A resource the browser cannot fetch (an image host without CORS)
  rejects the whole render and the export falls back to `/i/<id>.<ext>` as before, so what the
  person sees on the canvas is never the export's blocker. An element inside a frame exports
  too (the element menu's Export… dialog and Copy as PNG, `downloadElementExport` /
  `copyElementPng`): the frame is rendered whole and cut to the element's live box
  (`doop:inspect` rect, `clipToFrame`, the raster's `clip` option), so every style it inherits
  and whatever paints behind it stay in the picture; a server render is cropped here the same
  way (`cropRaster`), unless a full screenshot would reduce a small layer’s density, in which case Chromium captures
  the layer by selector. A frame off screen says so. The element panel's Design tab ends with the same
  Export section (`LayerExportSection.tsx`: the shared scale and format, "Export <layer>", Copy as
  PNG), as Figma ends a layer's properties. Agents export a layer with `export_layer` (MCP and the
  resident, `server/render/layerExport.ts`), named by `element_id` (its `data-doop-id`) or a CSS
  `selector`; it returns `/i/<frameId>.<ext>?scale=&element=` (or `&selector=`), which renders the
  frame whole and screenshots the first match's box clipped to the frame (`layer` in
  `renderFrame`; a missing, invalid or empty match is a 404). Tests: `layerExport.chrome.test.ts`, `layerExport.server.test.ts`,
  `layerExportSection.test.tsx`. Tests: `frameRaster.test.ts`,
  `frameRaster.browser.test.ts` (pixels in Chromium, the live runtime included),
  `frameExport.test.ts`. Scale and format (`shared/exportScale.ts`, `src/lib/exportSettings.ts`,
  `ExportOptions.tsx`): the Inspector's Export group and the Export… dialog (frames, and elements
  from their menu) pick 0.5x / 1x / 2x / 3x / 4x or a typed multiplier (0.1-4, two decimals) and
  PNG / JPG / SVG (the frame Inspector adds PDF, the server's vector print of that frame; a layer
  reads a PDF pick as PNG, `elementFormat`), remembered per browser under `doop:export-settings` (2x PNG by default) and
  named `Name@2x.png` as Figma does. Up to 2x a scale is honoured as before; above it,
  `fitExportScale` brings a huge frame down to 16,384 px a side and 64 MP, the same limit
  for the browser render, `/i/<id>.png?scale=` (any parsed scale, 1x when unreadable) and MCP
  `export_frame`'s `scale`. Full-frame server exports then reduce density only when the
  screenshot would otherwise lose rows at Chromium’s 50 MP capture limit. The download names
  the density actually used, and the toast reports a reduction. SVG is `frameSvg`: the inlined document
  `inlineDocument` already builds, cropped by `viewBox` for an element, on white, settled for
  a file opened as a page, where the viewer's window would be the viewport (`standalone`,
  `FrameViewport`): viewport units become the frame's px, `@media` rules and `<style media>` are
  kept or dropped by a hidden iframe of the frame's size, imported sheets included, and inline
  handlers and `javascript:` URLs are stripped; HTML in a
  `foreignObject`, so it opens in browsers but is not editable vector art, and it has no server
  fallback. Tests: `exportScale.fast.test.ts`, the scale and SVG cases in `frameExport.test.ts`,
  `frameRaster.browser.test.ts` (the SVG opened as a page in a wide window), `exportOptions.test.tsx`
  and `mcpPdfExport.chrome.test.ts`.
- `pdf-lib` 1.17.1 - joins the vector PDF export (`server/render/pdfExport.ts`): headless Chrome prints
  each frame onto a page of its own size (inside an iframe of the frame's size, as the canvas shows
  it, so content taller than the frame is clipped rather than paginated: bare, Chrome moved a block
  straddling the edge whole onto a dropped second sheet), pages in the order the frames are listed (a whole page
  in canvas reading order, `shared/frameOrder.ts`; the Export checklist sends its displayed
  order); render limits in `shared/pdfLimits.ts`, which also sizes the browser's download
  timeout; served by `GET /api/canvases/:id/export.pdf` and MCP `export_frame`.
- Print PDF export (`server/render/printExport.ts`, `server/render/cmykProfile.ts`, `shared/cmyk.ts`,
  `shared/printSizes.ts`): the vector PDF made ready for a print shop. A print frame is drawn at its paper
  size plus 3 mm bleed (the template button in the Inspector's Layout header, whose print groups sit beside the phone, tablet, desktop and social sizes of `shared/frameSizes.ts`; `printFrameSize`: the paper rounded up to whole px plus a whole-px bleed, `bleedPx`, 12 px for 3 mm, so
  A4 is 818 × 1147), and the canvas draws its trim line (magenta) at the bleed and its safe line (cyan) at twice it,
  both on whole px, on any frame that matches a paper (`frame/PrintGuides.tsx`, `printGuideInsets`).
  View → Print guides, the eye beside the print measurements, and the zoom menu toggle both guides for this browser.
  Elements moved, resized or drawn in the frame snap to both lines like ruler guides (`src/lib/printGuides.ts`),
  and the PDF's TrimBox starts at that same inset from the frame's top left, at the exact paper size. Frames render with their screen colors.
  Set exact inks by solid color in Export → Print PDF (CMYK) → Colors. Chrome's mapped color
  operators become CMYK fills and strokes. Pure black defaults to K only. pdf-lib places each page with TrimBox (the exact
  paper size, `trimSizeMm`), BleedBox and registration crop marks on a slug; Ghostscript (`pdfwrite`,
  `-dPDFX=4|1`, a generated pdfmark prologue naming the profile as output intent) converts the remaining
  RGB and images to CMYK and passes DeviceCMYK through. The print color map (`canvas.printColors`,
  `shared/printColors.ts`, column `canvases.print_colors`) pins plain design colors to exact inks without a
  token: each mapped hex is its own marker, so every solid use of it prints as the inks; the Export dialog's
  print step lists the colors the chosen frames use (`GET /api/canvases/:id/print-colors?frames=`, including
  token colors) and saves typed inks to the map (`PUT …/print-colors`, broadcast as
  `canvas:print-colors`); MCP `export_frame` takes `print_colors` for one export on top of the map.
  Viewers and commenters can download with saved inks. Only editors can change them.
  Closing cancels pending ink requests. Each write times out after ten seconds.
  Clearing the map returns those colors to profile conversion, including after a restart. Profiles
  (`printProfiles` in `server/render/cmykProfile.ts`, `GET /api/print/profiles`): the default first (`PRINT_CMYK_PROFILE`, else
  Ghostscript's generic one), then every CMYK `.icc` in `PRINT_PROFILES_DIR` as a choice, never the default, named
  from its own `desc` tag (FOGRA39/51/52, eciCMYK, GRACoL, SWOP are recognised for the output intent's condition); the export picks one by
  id (`?profile=`, MCP `profile`). Preflight (images under 250 ppi measured in the
  page, used mappings over 300% total ink, a frame that is no paper size) comes back in
  `X-Doop-Export-Warnings` and the toast, or `preflight` from MCP. Profile: `PRINT_CMYK_PROFILE` /
  `PRINT_CMYK_PROFILE_NAME`, else Ghostscript's `default_cmyk.icc`; `GHOSTSCRIPT_PATH` names the binary
  (installed in the Docker image). Served by `GET /api/canvases/:id/export-print.pdf?frames=&bleed=&marks=&pdfx=x4|x1a&black=`
  (Export → Print PDF) and MCP `export_frame` `format: "print-pdf"` (`bleed_mm`, `crop_marks`, `pdfx`).
  Not covered: spot colors, overprint, background-image resolution. Tests: `printExport.test.ts`,
  `cmyk.test.ts`, `printColors.test.ts`.

## Import

- Website import (`server/imports/cssPrune.ts`) drops unused rules from linked stylesheets. It keeps escaped
  colons in class names such as `md:flex` and ignores states such as `:hover` when checking for a match,
  so styles can still apply after a resize or on hover. Tests: `cssPrune.browser.test.ts`.
- Live app (`SyncKeysSection.tsx`): the Copy button shows “Copied!” or, if the clipboard is blocked or
  unavailable, “Failed” with an alert icon. Both last 1.5 seconds without moving the panel. Focus the
  snippet to select it for manual copying. Only the latest attempt shows feedback.
- SVG import (`src/lib/svgPath.ts`, `src/lib/svgImport.ts`): an SVG pasted, dropped or pasted as
  markup lands as editable vector layers, not an `<img>`, preserving the geometry. Every
  `path`/`rect`/`circle`/`ellipse`/`line`/`polyline`/`polygon` is baked (transforms, nested
  `viewBox`es, `<use>` and `<symbol>` expanded, the whole `d` grammar including arcs and
  quadratics turned into absolute cubics) into one `svg[data-doop-drawing="path"]` with a single
  `path` child; `<g>` nesting becomes `div[data-doop-drawing="group"]` rows; text and images stay
  as `svg[data-doop-drawing="svg"]` layers; gradients, clips, masks and filters ride in a
  `[data-doop-defs]` host with the import's id prefix, user-space gradients and clips copied with
  the shape's transform folded in. Paint comes from the browser's computed styles
  (`importSvgInBrowser` mounts the file in a closed shadow root, so `<style>` rules, classes and
  `currentColor` resolve and leak nowhere); `importSvgMarkup` reads attributes alone for tests.
  Scripts, handlers and `foreignObject` are dropped. The element's shell is the ink's box; layers
  sit in it by percentage so the shell's grips scale them. A one-shape file is a bare pen-style
  path. Entry points: `splitIncoming` / `pasteFilesCentered` / `dropFiles` in
  `src/lib/frameClipboard.ts`, wired in `CanvasPage`'s paste and drop: bitmaps and vectors brought
  together land in one row (a vector keeps its proportions, a bitmap gets at least a 40px box) and
  whatever lands is one undo step even when a sibling request fails. Shape lengths resolve their
  units and percentages (`parseLength`, against the nearest `viewBox`); transforms come from the
  style reader (a stylesheet's `transform` wins) about `transform-origin`; the root's own
  opacity, clip, mask and filter stay on the root group, a group's mask and filter on its row, and
  copied definitions (gradient stops, clip shapes) keep the styles they resolved. A clip or mask
  drawn in user units gets a copy carrying the transform baked into the shape it clips (`bakedClip`
  / `bakedMask`; a mask's content rides in a `<g>`, since `<mask>` takes no transform); one in
  bounding-box units is used as it is. A text or image layer keeps the `clip-path`, `mask` and
  `filter` its stylesheet gave it, and its own opacity goes on the layer's svg alone. Tests:
  `svgPath.test.ts`, `svgImport.test.ts`, `svgImport.browser.test.ts`.
- PDF import (`src/lib/pdfImport.ts`, `src/lib/sfnt.ts`, proof of concept): a PDF dropped or pasted
  on the canvas lands as one frame per page at the page's printed size (points × 96/72). MuPDF's
  WebAssembly build (`mupdf`, AGPL, a lazy 10 MB chunk excluded from Vite's pre-bundling so it finds
  its `.wasm` by `import.meta.url`) reads the file in the browser. Each page is rendered to SVG in
  CSS px with its text stripped and run through `importSvgInBrowser` with `box: 'root'` (the page is
  the box, since clipped backgrounds reach past it) and a raised layer budget, so paths, gradients,
  clips and images become the same editable layers an SVG gives; a CMYK JPEG is decoded through the
  page and re-encoded as RGB, and in the browser every picture becomes an `/a/` asset. The text comes
  from MuPDF's structured text (ligatures kept), one `<p data-doop-drawing="text">` per run of one
  font, size and color, placed by the glyph box, rotated runs turned about their first glyph.
  Fonts are keyed by font object, not name: a producer embeds several subsets under one name
  (InDesign, per page), so a page's font resources (Form XObjects included) are paired with each
  object by name and, where several programs share it, by comparing FreeType's advances for the
  glyphs shown. The program is then completed into a loadable OpenType file: `sfnt.ts` adds the
  `OS/2`, `name`, `post` and Unicode `cmap` tables a PDF subset drops (the cmap from the glyphs the
  page drew, ligature glyphs voted out of the plain letters), wraps a bare CFF program (`Type1C`,
  CID-keyed charsets inverted) with synthesised `head`/`hhea`/`hmtx`/`maxp`, and the browser's own
  `FontFace` check drops anything it still refuses. The browser sends `@font-face` data
  URIs named `pdf-<BaseFont>` and the server saves the files as `/a/` assets.
  Type1 programs and unembedded fonts fall back to the spaced family
  name over a generic from the descriptor flags, with weight and style synthesised. Not yet:
  paragraphs (every run is its own line), adding fonts to the user's library, an
  Import-picker card, a static-image fallback for scans and a progress indicator. Tests:
  `pdfImport.test.ts` (fixture `tests/fixtures/pdf/report.pdf`, a Chrome-printed page with five
  embedded subsets), the page count in `imagePaste.test.ts`.
- Storybook import (`.context/specs/storybook-import.md`, an extension: `server/integrations/storybook/`,
  `src/integrations/storybook/`, shared `shared/storybook*.ts`, CLI `cli/doop-storybook.ts` built to
  `public/cli/doop-storybook.mjs` by `bun run build:storybook-cli`): a Storybook's stories into Doop
  components. `storybookPage` runs in the story's page (the server's renderer for a public
  Storybook; the developer's Playwright, Puppeteer or Chrome through the CLI for localhost or a VPN,
  which sends captures to MCP `import_storybook` with an agent key): props from the preview's
  story store (enum and boolean controls as enum props, shown string args as text props), each
  value re-rendered over the addons channel, CSS from the CSSOM, decorators stepped past, dark
  through a theme global or `prefers-color-scheme`. `buildKit` turns the class differences between
  renders into `[data-<prop>]` rules, `.dark` into `[data-doop-theme="dark"]`, theme colors into
  tokens; the importer writes fonts (`addCanvasFont`), tokens and components (`runComponentTool`,
  so every note an agent gets applies), checks each main against its story's pixels
  (`fidelity.ts`) and keeps the source in `storybook_sources` (migration 0066) for sync (a content
  hash per component; tokens it made update, others are left alone). REST under
  `/api/canvases/:id/storybook`, MCP `list_storybook_components` / `import_storybook` /
  `sync_storybook`, a job per canvas shown as the "Storybook Import" task. The job is no part of the request or tool
  call that starts it: each component is stored before the source remembers its hash. Tests:
  `storybookKit.fast.test.ts`, `storybookCapture.browser.test.ts` (fixture `tests/fixtures/iframe.html`),
  `storybookImport.test.ts`, `storybookImport.server.test.ts`, `storybookCli.server.test.ts`, and the opt-in
  `storybookLive.server.test.ts` (`STORYBOOK_LIVE_URL`).
