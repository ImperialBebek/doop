# doop - Context Index

This file is auto-imported into every agent session, and so is every doc below whose link text starts with `@`.
Everything else is read on demand: open every page your change could affect.

## Root Files

- [@TECHSTACK.md](TECHSTACK.md) - The stack, and the server rules that bite.
- [@CODESTYLE.md](CODESTYLE.md) - Code, lint, commit and TypeScript rules.
- [DESIGN.md](DESIGN.md) - Design tokens, type scale, shapes, theme and the UI component list. Read it before changing
  anything people see: a screen, a component, a style.
- [COMPONENTS.md](COMPONENTS.md) - What each UI primitive is for, its variants and sizes. Read it with DESIGN.md.
- [LINT.md](LINT.md) - How lint is put together and tested. Read it before changing `.oxlintrc.json` or a lint plugin.
- [TESTING.md](TESTING.md) - Test projects, browser fixtures, the CI browser and the Linux container. Read it before
  writing or debugging a server or browser test.
- [RELEASE.md](RELEASE.md) - Versioning, self-hosting and release instructions.

## Feature reference

- [@reference/INDEX.md](reference/INDEX.md) - How each feature behaves, one page per area.

## Architecture

- [Architecture overview](../docs/architecture/README.md) - How the system is built, with diagrams. Links
  [where is what stored](../docs/architecture/data-stores.md) and
  [the MCP server and its tools](../docs/architecture/mcp.md).

## Subfolders

### `specs/`

- [specs/INDEX.md](specs/INDEX.md) - Complete record of design specs. Feature and API designs for
  doop (canvas, MCP server, auth, realtime).

### `plans/`

- [plans/INDEX.md](plans/INDEX.md) - Complete record of implementation plans: task breakdowns and
  designs, each with its status.

## Where new documentation goes

The `@` docs load into every session. Keep them short and move feature details to an on-demand page.
Run `bun run doc-lint` to check the indexes.

- A dependency, runtime or tool whose use `package.json` doesn't explain: a line in `TECHSTACK.md`, without its version.
  A bump needs no doc.
- How a feature behaves: its entry on the matching `reference/` page, edited in place so it says how things work now
  (no change logs, dates or PR numbers; git has the history). A new feature gets a new entry on its page; a new area
  gets a new page, listed in `reference/INDEX.md`, which names pages, not entries.
- A UI primitive or variant: `COMPONENTS.md` (its name in `DESIGN.md`'s list). Lint internals: `LINT.md`. How tests
  run: `TESTING.md`.
- Behaviour that only one module needs to explain: that module's header comment.
- A feature design or a plan: `specs/` or `plans/`, with its line in that folder's index.
- `docs/architecture/` is the hand-checked overview: update it when a change alters what it describes.
- A rule every task must follow: the `@` doc it belongs to, in a few words.
