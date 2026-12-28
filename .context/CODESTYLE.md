# CODESTYLE - doop

## Formatting (oxfmt, `.oxfmtrc.jsonc`)

- No semicolons (`semi: false`).
- Single quotes (`singleQuote: true`).
- Print width 120.
- Trailing commas everywhere (`trailingComma: all`).
- Run `bun run format` to write, `bun run format:check` to verify (CI-gated).

## Linting (oxlint)

- `bun run lint` runs `oxlint --type-aware --deny-warnings .`; a warning fails CI the same as an error. oxlint is
  the only linter: there is no ESLint in the repo. `.oxlintrc.json` carries the whole rule set; how it is put
  together and tested (the JS plugins, the rules ported from ESLint, the probe tests): [LINT.md](LINT.md).
- Rules scoped to part of the repo: `no-undef` on plain `.js` / `.mjs` / `.cjs` (a folder's globals are listed in
  its override; a `/* global X */` comment declares nothing), no `process.env` in `server/` outside
  `server/env.ts`, the component layer on `src/pages/**`, `src/components/**` and `src/integrations/**`
  ([DESIGN.md](DESIGN.md#components)), isolated functions ([below](#isolated-functions)), and on a `*.fast.test.ts`
  file, which runs without isolation, no `vi.mock`, `vi.stub*`, fake timers or `@vitest-environment` (drop `.fast`
  from the name to use them).
- A disable comment names the rule as oxlint knows it: `eslint-js/no-restricted-syntax`, `doop/isolated-functions`,
  `no-undef`, `react/exhaustive-deps`. oxlint reads `eslint-disable` and `oxlint-disable` comments alike, and
  reports one that switches nothing off (`reportUnusedDisableDirectives` in `.oxlintrc.json`), a misspelt or
  outdated rule name included.
- `react/set-state-in-effect` and `react/exhaustive-deps` are at `error` for `src/`. Reset state
  from a changed prop during render (the `seen`/`setSeen` pattern), not in an effect; a genuine
  external-system sync may carry a scoped `oxlint-disable-next-line` (or `eslint-disable-next-line`) with a
  reason.
- `typescript/no-floating-promises` is `error` everywhere, `.tsx` tests and `scripts/` included.
  Await, `.catch`, or `void` a promise on purpose; `void fn()` is for callees that already handle
  their own errors.
- `typescript/no-explicit-any` is `error`. The server exchanges broad JSON shapes with itself at
  its seams; an `any` there must be a commented `eslint-disable-next-line`, not a habit.
- `no-unused-vars` is `error`, with `_`-prefixed args/vars and rest-sibling destructuring exempted.
- `typescript/no-namespace` allows declarations (`declare global { namespace Express }` is how
  Express request typing is extended in this repo).
- Run `bun run lint` / `bun run lint:fix` (`lint:fix` lets oxlint autofix; review its edits).

## File names

`unicorn/filename-case` holds each folder to its style:

- `someFile.ts` in `server/`, `shared/`, `actors/`, `cli/`, `tests/`, `vscode-extension/`, `src/lib/` and
  `src/frame-runtime/`, and for hooks and helpers beside a component.
- `SomeFile.tsx` for a component, page or context: the name it exports.
- `some-file.ts` in `scripts/`, and in `src/components/ui/` and `src/hooks/`, as shadcn generates them.

## Dead code (knip)

- `bun run knip` (CI's lint job) fails on a file nothing imports, an export nothing outside its own module uses,
  and a dependency that is unused or missing from `package.json`. Delete what it finds. An entry point it cannot
  see (a path in a string) goes in `knip.jsonc`'s `entry`; an export kept although unused gets a `@public` JSDoc
  tag saying why, and anything else kept is listed in `knip.jsonc` with its reason beside it.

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
   `penCursor` in `CanvasDrawing.tsx`) or join it to a string key (LayersPanel's picked keys); an empty fallback is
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

## Pre-commit (Husky + lint-staged)

- `.husky/pre-commit` runs `bunx lint-staged`.
- `*.{ts,tsx,js}` -> `oxlint --type-aware`, then `oxfmt`.
- `*.{mjs,mts,json,jsonc,css,md,html,yml,yaml}` -> `oxfmt`.

## Commits

- Conventional commits, enforced by commitlint (`commitlint.config.js`,
  `@commitlint/config-conventional`): `type(scope): subject`, the type one of build, chore, ci, docs, feat, fix, perf,
  refactor, revert, style, test. The subject starts lowercase and has no closing full stop, the header stays within
  100 characters, and so does every line of the body and footer.
- PRs land on `main` as a squash merge, so CI lints the **PR title**, not individual commit
  messages - see `.github/workflows/ci.yml`'s `commit-message` job.

## TypeScript

- `strict: true`, `noEmit: true` (type-check only; Vite and Node's type stripping handle the rest).
  `erasableSyntaxOnly` and `verbatimModuleSyntax` are on: Node strips server types at runtime, so no
  parameter properties or enums, and type-only imports use `import type`.
  `bun run typecheck` runs `bun check`. The native TypeScript 7 compiler is installed as
  `@typescript/native`. It rejects `baseUrl`, so keep path mapping in `paths` only.
  Storybook uses the TypeScript 6 JavaScript API through the `typescript` alias.
  Keep scripts and tests independent of that compatibility alias.
- `noUncheckedIndexedAccess`: indexing an array, record, or regex match group yields
  `T | undefined`. Destructure with a default, guard with `if (!x) return`, or `?? ''` for capture
  groups; reserve `!` for indexes that are provably in range (a modulo, a checked length).
- `noFallthroughCasesInSwitch` and `noImplicitOverride` are on.
- Path alias `@/*` -> `./src/*`.
