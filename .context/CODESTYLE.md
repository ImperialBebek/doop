# CODESTYLE - doop

What lint, the formatter and the hooks enforce is named here only so you write it right the first time; the rest is
yours to follow.

## Comments

Briefly explain a constraint, decision or failure mode only when a reader could easily miss it.
Skip implementation summaries, feature lists, repeated constants and change history. Prefer tests
for behavior. Keep tooling directives and required documentation.

## Formatting

oxfmt (`.oxfmtrc.jsonc`): no semicolons, single quotes, print width 120, trailing commas. `bun run format` writes,
`bun run format:check` is CI's check. The pre-commit hook runs oxlint and oxfmt on staged files.

## Linting (oxlint)

- `bun run lint` fails on a warning as on an error; `bun run lint:fix` autofixes (review its edits). oxlint is the only
  linter, there is no ESLint. The rule set and how it is tested: [LINT.md](LINT.md).
- A disable comment names the rule as oxlint knows it (`eslint-js/no-restricted-syntax`, `doop/isolated-functions`,
  `react/exhaustive-deps`) and gives its reason; one that switches nothing off is reported.
- State that follows a changed prop is reset during render (the `seen`/`setSeen` pattern), not in an effect
  (`react/set-state-in-effect`). A genuine sync with an external system may carry a scoped disable.
- Await, `.catch` or `void` every promise (`typescript/no-floating-promises`); `void fn()` is for callees that handle
  their own errors.
- No `any` without a commented disable. An unused argument or variable starts with `_`.
- No `process.env` in `server/` outside `server/env.ts`.
- A `*.fast.test.ts` file runs without isolation: no `vi.mock`, `vi.stub*`, fake timers or `@vitest-environment`. Drop
  `.fast` from the name to use them.

## UI

- Screens compose `src/components/ui`; they draw no buttons, fields, sizes, weights or colors of their own. Read
  [DESIGN.md](DESIGN.md) and [COMPONENTS.md](COMPONENTS.md) before changing anything people see.
- Off the live canvas, screens load and save as `src/lib/queries.ts` says.
- UI strings go through `useT()`, with English in `src/lib/i18n/en/` and typed `pt-BR`, `zh-CN` and `ru` catalogs
  ([reference/app-shell.md](reference/app-shell.md)).

## File names

`unicorn/filename-case` holds each folder to its style:

- `someFile.ts` in `server/`, `shared/`, `actors/`, `cli/`, `tests/`, `vscode-extension/`, `src/lib/` and
  `src/frame-runtime/`, and for hooks and helpers beside a component.
- `SomeFile.tsx` for a component, page or context: the name it exports.
- `some-file.ts` in `scripts/`, and in `src/components/ui/` and `src/hooks/`, as shadcn generates them.

## Dead code (knip)

`bun run knip` fails on a file nothing imports, an export nothing outside its module uses, and an unused or missing
dependency. Delete what it finds. What it can't see, or is kept on purpose, goes in `knip.jsonc` with its reason, or
gets a `@public` JSDoc tag saying why.

## Replacing code

- A change removes what it replaces, in the same PR: the old path, its flag, its tests and its docs. What an older
  server or stored data still needs stays, with a comment on when it can go.
- A `refactor` PR gives its product code lines added and removed (no tests, docs or generated files) in the description,
  and says why if they grew.

## Isolated functions

- A function handed to a browser page (`page.evaluate(fn)`, `evaluateOnNewDocument`, `waitForFunction`, `$eval`) is
  sent as its source text and runs there alone: it may use its arguments and the browser's globals, nothing else
  from its file (no imports, no module constants, no helpers beside it, no variables of the function that calls it).
  What it needs from the server comes in as an argument; a helper is declared inside it.
- Write it at the call, or, when it lives elsewhere, start its doc comment with `@isolated - ` and a reason.
  `doop/isolated-functions` (`scripts/lint-isolated-functions.mjs`, over `server/`, `shared/` and `cli/`) checks
  both, so a stray reference fails lint instead of throwing `… is not defined` in Chromium.

## Layer boundaries

Keep runtime imports acyclic (`import/no-cycle`). Import a helper from the module that defines it.
For example, pages use `src/lib/navigate.ts` directly so they can load independently of `App.tsx`.
When only a type is needed, use `import type`.

`boundaries/layers` (an oxlint JS plugin, `scripts/lint-import-boundaries.mjs`, tested by
`tests/importBoundariesLint.fast.test.ts`) resolves every import and keeps the layers apart:

- `shared/` imports only `shared/` and packages: it runs in the browser, on the server and in the actor.
- `src/` imports nothing from `server/` or `generated/`, and only `import type` from `actors/` and `shared/api/`.
- `actors/` (the canvas actor) imports only itself, `shared/`
  and packages.
- For `shared/` and `actors/` that is an allow-list: any other relative or `@/` import into the repository is
  reported, a folder such as `tests/` or a root file such as `package.json` included.
- `server/` imports nothing from `src/`, and only `import type` from `actors/`; it calls the actor through
  `generated/actors`.

Inside `server/`, every file is in the folder of its area ([what each is for](../docs/architecture/README.md#where-to-change-the-server)),
its HTTP routes in the area's `routes/`. `boundaries/server-areas` keeps `server/` itself to the files that start the
server, and lets an area import only those before it in `scripts/lint-server-areas.mjs`; `import type` goes any way.
When a lower area needs a higher one, pass the function in or connect the two in `server/wiring.ts`. `POINTING_UP`
in that file lists the imports that were the wrong way round already: take entries out, never add one.

The types of what goes to and from the actor stay in `actors/actor.ts`, beside the operations that take and answer
them, because the runtime's client generator takes them from the actor's own file only.

What both sides need goes in `shared/`. `tests/`, `scripts/` and the other folders are not checked.

## React and the store

Every `useStore` selector runs on every store update, a peer's cursor among them, and its component renders
whenever the value is new. The camera is kept out of it: `viewport` is in its own store (`useCamera`,
`src/lib/camera.ts`), so a pan or zoom step wakes only what subscribes to the camera. So:

1. A store read returns a primitive or something the store already holds, never a new array or object (`?? []`,
   `.filter`, `.map`, a literal). Derive the answer inside the selector (FrameView's `selectedIds.includes(id)`,
   `penCursor` in `CanvasDrawing.tsx`) or join it to a string key (`useLayerTree`'s picked keys); an empty fallback is
   a module constant (`NO_THEMES` in `src/lib/frameCompose.ts`).
2. Nothing above a leaf reads state that changes at pointer, camera or stream speed (`viewport`, `cursors`,
   `peerViewports`, `commentDrag`, `snapGuides`). Write the DOM from a store's `subscribe` (Stage's camera,
   `Rulers`), or size a mark with `--zoom` (`screenPx` in `src/lib/layoutZoom.ts`, `Cursors`).
3. State set on pointermove, wheel or requestAnimationFrame lives in the smallest child that draws it, or in a ref,
   never in Stage, CanvasPage, FrameView or LayersPanel (`PrototypeAnchorPreview`'s drag).
4. A component repeated per item (frame, row, pin) reads only its own item by id and is `memo`'d, and its parent
   passes it stable props (`FrameView`).
5. A closed menu or popover reads the store only inside its open content (`ElementContextMenu`,
   `FrameContextMenu`).
6. A module-level cache of frame HTML or parsed trees is bounded and drops what the canvas no longer shows
   (the layer trees in `src/lib/layers.ts`).

A fix guards against coming back with a render-count test: `tests/renderCounts.ts` counts a component's renders
during a gesture, and the test asserts it stays still.

## Markup attributes

Every `data-doop-*` attribute name comes from `DOOP_ATTR` in `shared/doopAttrs.ts`, with a line on what each
means: write `DOOP_ATTR.locked`, `` `[${DOOP_ATTR.drawing}]` ``, a `new RegExp` built from it, never the name in a
string. A new attribute gets its entry there first. Spelled out on purpose: tests, prose for agents and people,
`public/doop-sync.js` and functions handed to `page.evaluate`, which cannot import.

## Commits

Conventional commits, checked by commitlint: `type(scope): subject`, the type one of build, chore, ci, docs, feat, fix,
perf, refactor, revert, style, test. The subject starts lowercase and has no closing full stop; the header and every
line of the body and footer stay within 100 characters. PRs are squash-merged, so CI lints the **PR title**.

## TypeScript

- Node strips server types at runtime (`erasableSyntaxOnly`, `verbatimModuleSyntax`): no parameter properties or
  enums, and type-only imports use `import type`.
- `noUncheckedIndexedAccess`: indexing an array, record or regex match group yields `T | undefined`. Destructure with a
  default, guard with `if (!x) return`, or use `?? ''` for capture groups; reserve `!` for indexes that are provably in
  range (a modulo, a checked length).
- `noFallthroughCasesInSwitch` and `noImplicitOverride` are on. Path alias `@/*` -> `./src/*`; there is no `baseUrl`.
- `bun run typecheck` runs the native TypeScript 7 compiler, installed as `@typescript/native`. The `typescript`
  package is version 6, there for tools that need its JavaScript API, such as Storybook: scripts and tests don't
  import it.
