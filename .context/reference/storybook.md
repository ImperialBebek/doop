# Storybook import

Behaviour notes, read on demand (not auto-imported). Each entry says how the feature works now: when a change
alters it, edit the entry in place rather than appending, and leave dates and PR numbers to git. Index of every
page: [INDEX.md](INDEX.md).

A team's real components, from its Storybook, as Doop components on a canvas, with its theme as
the canvas's tokens and its fonts in the font library, kept in step with code by re-syncing. Agents
then compose screens from the team's own parts (`<doop-use>`), not lookalikes.

## Shape

An extension (`server/integrations/storybook/`, `src/integrations/storybook/`), removable as a unit.

1. **Acquire**: render each story and capture it in the page (`shared/storybookAcquire.ts` drives
   `storybookPage` in `shared/storybookCapture.ts`, self-contained so it runs in any Chromium). The server does it for a
   public
   Storybook in its renderer (`server/integrations/storybook/browser.ts`); the CLI
   (`cli/doop-storybook.ts`, built to `public/cli/doop-storybook.mjs` by `bun run build:storybook-cli`) does it on the
   developer's machine, with their Playwright, Puppeteer or Chrome,
   for `localhost` or a private Storybook and sends the captures over MCP with an agent key.
2. **Build**: captures → component inputs and tokens (`shared/storybookKit.ts`, pure).
3. **Write**: tokens, fonts, components on the canvas, the source remembered for sync
   (`server/integrations/storybook/importer.ts`, `storybook_sources`).

## Reading a Storybook

- `<base>/index.json`, else v6's `stories.json` (`shared/storybookIndex.ts`): stories (not docs) grouped by `title`;
  a component is a title, named by its last segment (`Components/Button` → `Button`; a clash takes
  more of the path). `componentPath` (else `importPath`) becomes the component's `code.path`.
- One story per component is the **base**: the first named `Default`, `Primary`, `Basic`, `Playground`, `Base`,
  `Overview` or `Example`, else the first. One without controls gives way to the component's Playground story when that
  has some. An agent can name another (`story_id`), and a CSS selector for the part of the story that is the component
  (`select`).
- Props come from the preview's own story store (`__STORYBOOK_PREVIEW__.storyStoreValue.loadStory`):
  `argTypes` with 2-12 `options` (select, radio, union of literals) and booleans become **enum**
  props (booleans as `false`/`true`); string args whose value shows as text become **text** props
  (`data-doop-prop`). More options than that, or a disabled control, and the arg is left out. Names are kebab-case
  lowercase (`buttonText` → `button-text`).
- Each enum value other than the default is rendered once, the others at their default, by
  `updateStoryArgs` on the preview's channel (waiting for `storyRendered`). At most
  `MAX_VARIANT_RENDERS` (24) per component; a prop past that is left out and said.

## Capturing a story

- The root: `#storybook-root` (`#root` before v7)'s one visible child, stepping past decorators that only wrap it, else
  the root itself; when the root is empty, the largest visible portal in `body`, which is noted.
- HTML: the root cloned, scripts and Storybook scaffolding out, React/Radix generated ids out.
- CSS: every rule in `document.styleSheets` (the CSSOM, so CSS-in-JS counts) that could apply to
  an element of the root with states, pseudo-elements and `:not()` relaxed, inside its
  `@media`/`@supports`/`@container`/`@layer` wrappers (layers flattened); keyframes it names;
  `@font-face` rules for the families it uses. Document rules (`:root`, `html`, `body`) are not
  copied; the root's own computed text style is (font, color, size, line height, smoothing), on
  `:where(.sb-root)` so the component's own rules win over it as they did in the story. The family alone sits on
  `.sb-root`, so a tag reset such as `div { font-family: inherit }` does not undo it.
- Custom properties the rules read, resolved transitively on the root, in light and again in dark: through a theme
  global with a dark item, else the backgrounds addon's dark, and `prefers-color-scheme` either way. Those that differ
  are kept.
- URLs absolutized against their stylesheet. The CLI turns resources only it can reach into
  `data:` URIs (up to 400 KB a file and 6 MB a capture), which the server uploads as assets (frames never hold base64).
- The root's box, and a PNG of it for the fidelity check.

## Building a component

- Variant CSS: a class present in the renders of some values of a prop and not others belongs to
  that prop; its rules are rewritten to `.sb-root[data-<prop>="<value>"]` (root) or
  `.sb-v<k>:is(.sb-root[data-<prop>="<value>"] *)` (a descendant, marked `sb-v<k>`, one marker per class and prop
  condition), and the class
  leaves the markup. Descendants only when the renders have the same element tree. A value whose
  render differs in markup, not just classes, is noted (Doop variants are CSS).
- Rules: `(hover: hover)` and `(pointer: fine)` unwrapped, `(hover: none)` and `(pointer: coarse)` dropped (canvas =
  desktop with a mouse); `.dark` becomes `[data-doop-theme="dark"]`; Tailwind's `--tw-*` defaults trimmed to the
  ones used; duplicates out.
- Tokens: a custom property whose value is a color becomes a `color` token, `--radius*` a
  `radius`, `--font-*` with a family list a `fontFamily`; dark values as the `dark` theme. The rest
  stay on the component's root rule (`.sb-root{--x:…}` plus a dark override).
- `description`: the story's `parameters.docs.description.component`, else its `componentSubtitle`, else
  "<title>, from Storybook."

## Writing

- Tokens: missing ones created; ones this source created before updated to the new value; any
  other existing token of the same name left alone and said.
- Fonts: each `@font-face` file fetched (or taken from the capture), 24 at most, and added to the canvas's font
  library (`addCanvasFont`), unless Doop already serves the family as a web font; the family named in CSS is renamed to
  the library family when they
  differ. Plan limits come back as notes.
- Components: created with `create_component`, through `runComponentTool`, so every check and note
  an agent gets applies. A component this source made before is updated (`update_component`) when
  its build changed (content hash) and skipped when not. A same-named component the source did not
  make is left alone and said.
- Fidelity (`fidelity.ts`): the main's `[data-doop-component]` element rendered in light against the story's
  PNG, sized alike, as a share of matching pixels. Under 90% (`FIDELITY_WARNING`) is flagged.
- One job at a time per canvas (`jobs.ts`), shown as the "Storybook Import" task while it runs. It is no part of the
  request or tool call that starts it: each component is stored before the source remembers its hash. Jobs are in
  memory, a finished one for 30 minutes: a restart forgets a running import, and the next sync picks it up from the
  source.

## Sync

`storybook_sources`: one row per canvas and Storybook URL, with the picked
components (title, and the story or selector when one was named), what each became (component id, hash, renamed fonts),
the tokens it
created and the last run's result. Sync re-runs the import for that row, in batches of `MAX_STORYBOOK_COMPONENTS`; a
component no longer in the Storybook is reported as failed and stays on the canvas. Entry points: the import section's
"Sync now", MCP
`sync_storybook`, and the CLI's `push` (which is a sync when the source exists), so CI can call
it after deploying a Storybook.

## Surfaces

- REST (`/api/canvases/:id/storybook`, edit role): `POST /discover {url}` → components;
  `POST /import {url, components}` → 202 + job; `GET /jobs/:jobId`; `GET /sources`; `POST /sources/:sourceId/sync`;
  `DELETE /sources/:sourceId`.
- MCP: `import_storybook` (url, optional component titles; or `captures` from the CLI),
  `sync_storybook`, `list_storybook_components`. Long imports run on; the tool waits up to 50s and
  then answers with the job's progress, `import_storybook` with `job_id` waits again.
- UI: "Storybook" in the import picker: URL → component checklist → import; existing sources with
  Sync now and the last result per component (fidelity, notes), and the CLI commands for a private Storybook.
- CLI: `list <url>` prints the story titles, `push <url> --canvas <id>` imports them, narrowed by `--only` or `--match`,
  with the agent key in `DOOP_KEY`.

## Limits

`MAX_STORYBOOK_COMPONENTS` 60 per import, `MAX_VARIANT_RENDERS` 24 per component, 400 KB of CSS
per component (past it, the component is skipped and said), the shared import rate slot.
Not handled: shadow DOM (web components) is noted and captured as its light DOM; canvas/WebGL
paints nothing; interaction states that need a `play` function render as the story leaves them.

## Tests

`storybookKit.fast.test.ts`, `storybookCapture.browser.test.ts` (fixture `tests/fixtures/iframe.html`),
`storybookImport.test.ts`, `storybookImport.server.test.ts`, `storybookCli.server.test.ts`, and the opt-in
`storybookLive.server.test.ts` (`STORYBOOK_LIVE_URL`).
