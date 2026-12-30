# LINT - doop

How lint is put together and tested: the rule set, the rules ported from ESLint, the JS plugins and the tests that
hold them. Read on demand (not auto-imported): open it before changing `oxlint.config.ts`, a lint plugin in `scripts/`
or a lint test. The rules code has to follow are in [CODESTYLE.md](CODESTYLE.md#linting-oxlint).

## The rule set

- `oxlint.config.ts` extends [Cloudflare’s preset](https://github.com/cloudflare/oxlint-config) and keeps Oxlint’s
  `correctness` category enabled. Type-aware lint uses `tsrs`. Compiler diagnostics stay in `bun run typecheck`.
- Doop keeps its own globals for each environment and bans explicit `any` in tests. Loose equality is allowed
  for null checks. Promise checks allow existing async event handlers in JSX and callback arguments.
- Re-enable one Cloudflare rule per commit with its fixes. If a rule has too many findings for one PR,
  enable it by default and temporarily exempt only the files or folders with remaining findings.
  Remove each exception as its last finding is fixed.
- `import/no-cycle` checks runtime imports in `src/`, `server/`, `shared/` and `actors/`. Enable the import
  plugin at the top level so oxlint builds the dependency graph. The layer override scopes the rule.
  `tests/importCyclesLint.fast.test.ts` checks that cycles through re-exports fail and type-only links pass.
- Four rules came over from ESLint, each scoped by an override in `oxlint.config.ts`:
  - `no-undef` on the plain JavaScript no type check sees (`**/*.{js,mjs,cjs}`). It is oxlint's own rule, still in
    its nursery, so no category switches it on. A folder's globals are listed in its override (`scripts/`,
    `ios/scripts/` and `desktop/scripts/` get node's, `public/` and `chrome-extension/` the browser names they
    use); a `/* global X */` comment declares nothing.
  - `eslint-js/no-restricted-syntax` on `server/**/*.ts` bans `process.env` outside `server/env.ts`.
  - `eslint-js/no-restricted-syntax` on `src/pages/**`, `src/components/**` and `src/integrations/**` (`.tsx`) is the
    component layer: no raw `<button>` / `<input>` / `<select>` / `<textarea>`, no `role="button"` / `role="link"`
    on a plain element, no arbitrary `text-[…]` / `rounded-[…]`, none of Tailwind's stock `text-xs`…`text-9xl` and
    `rounded` / `rounded-sm`…`rounded-3xl`, no `leading-[…]` / `tracking-[…]`, no `font-bold` / `font-extrabold` /
    `font-black` / `font-[…]`, and no hex colours in `bg-[#…]` / `text-[#…]` / `border-[#…]` (compose
    `src/components/ui`, the named scale and the colour tokens instead; `src/components/ui/**` is exempt, and
    nothing else is).
  - `doop/isolated-functions` on `server/`, `shared/` and `cli/`
    ([CODESTYLE.md](CODESTYLE.md#isolated-functions)).
- `typescript/no-namespace` allows declarations: `declare global { namespace Express }` is how Express request typing
  is extended here. `no-unused-vars` exempts `_`-prefixed names and rest siblings.
- `reportUnusedDisableDirectives` reports a disable comment that switches nothing off, a misspelt or outdated rule name
  included. oxlint reads `eslint-disable` and `oxlint-disable` comments alike.
- `unicorn/filename-case` checks file names ([CODESTYLE.md](CODESTYLE.md#file-names)) through three overrides, one per
  style. The last one that matches a file counts, so `src/components/ui/**` comes after `src/components/**`.
  `tests/fileNamesLint.fast.test.ts` checks a good and a bad name in each folder.
- `public/**/*.js` (the embeddable snippet) is treated as plain, unbundled, ES5-flavoured browser
  JS on purpose - it ships as-is to run wherever the host page runs. It gets a relaxed rule set
  (no-unused-expressions off, unused-vars allows caught errors) rather than the TS-project rules.

## JS plugins

- `eslint-js` is `oxlint-plugin-eslint`, the Oxc team's build of ESLint's own rules as an oxlint JS plugin, kept at
  oxlint's version; `no-restricted-syntax` is the one rule used from it, since oxlint has no native one. `doop`,
  `boundaries` and `fast-tests` are this repo's own JS plugins (`scripts/lint-isolated-functions.mjs`,
  `scripts/lint-import-boundaries.mjs`, `scripts/lint-fast-tests.mjs`). None of them loads type information.
- `@bensandee/eslint-plugin` enforces the [comment limit](CODESTYLE.md#comments) in `src/`, `server/`, `shared/`
  and `actors/`. It counts block delimiters and groups consecutive standalone `//` lines, including directives.
  For a required notice, put `/* oxlint-disable-next-line bensandee/max-comment-lines -- required license */`
  above it. A `//` directive would count as part of a `//` block.
- `fast-tests/no-isolated-apis` holds a `tests/**/*.fast.test.{ts,tsx}` file, which runs without isolation
  ([TESTING.md](TESTING.md)), to what is safe there: no `vi.mock`, `vi.doMock`, `vi.hoisted`, `vi.resetModules`,
  `vi.stubGlobal`, `vi.stubEnv` or `vi.useFakeTimers`, and no `@vitest-environment` (found anywhere in the file's
  text, with vitest's own pattern). Its message says the fix: drop `.fast` from the file name.
- `boundaries/server-areas` reads the areas of `server/`, their order and the imports it lets through from
  `scripts/lint-server-areas.mjs`. A new area gets its place in `AREAS` there. An entry of `POINTING_UP` whose import
  is gone is reported on its file. A file a worker is started from (`new URL('…', import.meta.url)`) is not an import.
- `doop/isolated-functions` is eslint-plugin-unicorn's rule of that name, written out as an oxlint JS plugin with its
  messages kept: the package itself needs ESLint beside it.

## Tests that hold the rules

- JS plugins are an alpha oxlint API, and `no-undef` a nursery rule: an oxlint upgrade could stop loading a plugin
  or calling a rule, and lint would pass in silence. So each is tested through oxlint itself, with this repo's
  config, over probe files laid out like the repo (`tests/lintHarness.ts`): `tests/portedLintRules.fast.test.ts`
  (`no-undef`, `process.env`, isolated functions), `tests/componentLayerLint.fast.test.ts`,
  `tests/importBoundariesLint.fast.test.ts`, `tests/fastTestsLint.fast.test.ts`, `tests/cloudflareLint.fast.test.ts`
  and `tests/commentLint.fast.test.ts`.
  The probes of the rules that came from ESLint (`tests/lintProbes.ts`) are
  the ones ESLint was run on before it was removed, with what it reported, file by file and line by line. An oxlint
  upgrade that turns one of these tests red has changed what lint covers; fix the rule, not the probe.
