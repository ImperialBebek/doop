# DESIGN - doop

Read on demand (not auto-imported): open it, with [COMPONENTS.md](COMPONENTS.md), before changing anything people see.

Design tokens live in `src/styles.css` as CSS custom properties, mapped into Tailwind 4 via
`@theme`. shadcn is configured with style `radix-nova`, base color `neutral`, CSS variables on,
icon library `lucide` (`components.json`). Generate new shadcn components with the shadcn CLI
rather than hand-rolling primitives; it writes into `src/components/ui` per the aliases below.

## Palette

White system (Doop UI v2, canvas guideline `doop-ui-system`): neutral greys, no warm cream.

- `--paper` `#fdfdfd` (page ground) / `--paper-deep` `#f0f0f0` (pressed or selected row fill) / `--sub`
  `#f7f7f7` (filled field wells) - background layers.
- `--canvas` `#f5f5f5` (`bg-canvas`) - the editor stage behind the frames, a step below white so a
  white frame reads on it without a border (frames wear no resting edge, only a soft brand ring on
  hover); in dark it is `#2e2e2e`.
- `--surface` `#ffffff` - card/panel surfaces.
- `--ink` `#111`, `--ink-soft` `#5f5e5b`, `--ink-faint` `#9c9b99`, `--ink-ghost` `#b8b8b8` - text, in
  descending emphasis (ghost: placeholders, unit letters).
- `--line` `#dcdcdc`, `--line-soft` `#ececec` - borders/dividers.
- `--brand` `#0177d3` - the one accent: selection, focus, live signal. `--accent-ink` - failure red.
  The primary button is ink (black), not brand.
- `--code` `#17171b` / `--code-ink` `#e9e9ee` (`bg-code`, `text-code-ink`) - the dark code well of
  `CodeBlock` and the HTML editors; the same in both themes.
- `--glaze-ring` - the silver hairline an active agent wears in the presence pill.
- Full shadcn semantic set also present: `--primary`, `--secondary`, `--muted`, `--accent`,
  `--destructive`, `--border`, `--input`, `--ring`, `--card`, `--popover`, `--sidebar-*`,
  `--chart-1` through `--chart-5`.

## Typography

- `--font-ui` / `--font-display`: `'Inter'` - UI and headings (`--font-sans` / `--font-heading`
  aliases). `--font-mono`: `'Geist Mono', ui-monospace, monospace` - values only (ids, sizes,
  numbers, key caps, code); the mono-uppercase caption voice is retired, captions and field labels
  are `text-caption` / `text-label` in sentence case. `--font-hero`: `'Hanken Grotesk'` Light - the
  home greeting, and nothing else. The three faces are served from Doop's origin (`src/fonts.css`,
  the woff2 files of the `@fontsource` packages, split by `unicode-range`, `font-display: swap`),
  never from Google Fonts, and the build preloads Inter's latin file from `index.html`
  (`scripts/vite/font-preload.ts`, which finds its hashed name in the bundle). Text drawn before a face
  arrives uses `'Inter Fallback'` / `'Geist Mono Fallback'`, local Arial and Menlo / Courier New
  scaled to the face's width and line metrics (the numbers and how they were worked out are in
  `src/fonts.css`), so the swap does not move the layout. Every font stack lists `'Doop Keys'`
  after its face: a 5 KB cut of the full Inter, inlined in `src/styles.css`, carrying only
  the key symbols (⌘ ⌥ ⇧ ⌃ ⌫ ↩ ⇥ ⎋, arrows) the Google Fonts builds of Inter and Geist Mono drop, so
  shortcut hints never fall back to the OS font's undersized glyphs; it sits before the fallback face,
  which would otherwise draw those symbols for good. A new symbol in a hint goes
  into its `unicode-range` and the subset (rebuild steps in `src/styles.css`). There is no
  serif: Instrument Serif was retired, and page-level headings outside the dashboard (sign-in,
  not-found, the desktop handoff) use `DashTitle` like every other page title.
- **The scale** is named by role, as `--text-*` tokens in `src/styles.css` (each carries its line
  height, so one class sets both). Use these; `text-[Npx]` is for a one-off the scale cannot name,
  and the canvas editor's chrome is still being moved over.

  | class          | size   | used for                                                    |
  | -------------- | ------ | ----------------------------------------------------------- |
  | `text-badge`   | 8px    | an unread count, the initial on a 16px face (set solid)     |
  | `text-micro`   | 10px   | mono captions, key caps, badges                             |
  | `text-caption` | 11px   | timestamps, counts, section labels, the line under a row    |
  | `text-label`   | 12px   | chrome labels                                               |
  | `text-body`    | 12.5px | the chrome's voice: rail rows, buttons, chips, menus, lists |
  | `text-copy`    | 13.5px | prose inside cards and modals                               |
  | `text-lead`    | 15px   | a modal's lede, the composer's placeholder                  |
  | `text-heading` | 18px   | card and modal headings                                     |
  | `text-title`   | 24px   | page titles (`DashTitle`)                                   |
  | `text-display` | 46px   | the home greeting                                           |

- **Weights**: 400 for text, 500 for labels, buttons and emphasis. 600 is for card and modal
  headings only; nothing in the chrome goes heavier.
- Icons: Lucide via `src/components/ui/icons.tsx`, 1.15 stroke (`ICON_STROKE`), and nowhere else:
  screens import the glyph from there rather than wrapping or inlining one. Sizes come from
  `ICON_SIZE` through the `size` prop: `size="rail"` (14px) beside rail rows, menu items, tabs and
  the editor chrome, the 16px default (`button`) inside buttons; a pixel count for a one-off. One
  glyph per destination: Community is `WebIcon`, Automations `WorkflowIcon`, Integrations
  `BlocksIcon`.

## Shape and depth

- `--radius`: `0.5rem`, with `--radius-sm` through `--radius-4xl` derived from it
  (`calc(var(--radius) * N)`). The shapes the system actually draws have names: `rounded-tag`
  (4px, badges and checkbox squares), `rounded-row` (7px, list and rail rows), `rounded-control`
  (8px, buttons and fields), `rounded-pill` (10px, chips and pills), `rounded-card` (12px, cards
  and tiles), `rounded-panel` (14px, floating panels and modals). Reach for these before a
  `rounded-[Npx]`. Marks on the canvas have their own: `rounded-pin` (a comment pin's teardrop),
  `rounded-flag` (a cursor's name flag), `rounded-mark` (2px at any zoom) and `rounded-inherit`.
- No borders on controls: `--shadow-ring` (`shadow-ring`, 1px ring + soft drop) for inputs, chips and
  pills, `--shadow-ring-hover` on hover, `--shadow-float` (`shadow-float`) for panels floating over
  the canvas, `--shadow-pop` for menus and toasts. `--shadow-card` / `--shadow-elevation-*` alias
  these.

## Theme

- Light is the default; `.dark` on `<html>` switches every token above. The shadcn semantic set
  resolves through `--paper` / `--ink`, so `.dark` redefines only the primitives and shadows.
- The preference (`light` / `dark` / `system`) lives in `localStorage` under `doop-theme`, per
  browser. `index.html` paints it before the bundle loads; `src/lib/theme.ts` owns it after that
  (`initTheme()` in `main.tsx`, `useTheme()` in components). Controls: Settings -> Appearance and
  the account menu.
- `--success` / `--success-ink` and `--warning` / `--warning-ink` are the status colors; use
  them (`bg-success`, `text-success-ink`) rather than literal greens. Text on an ink fill is
  `text-paper`, never `text-white`, so it flips with the theme. `text-white` is for brand and
  accent fills and for dark overlays, which stay dark in both themes.

## Component catalogue (Storybook)

- `bun run storybook` serves the catalogue on :6006; `bun run build-storybook` writes
  `storybook-static/`. Config in `.storybook/`, stories in `src/stories/` (CSF3, `*.stories.tsx`).
  It rides on the app's own `vite.config.ts`, so Tailwind, the `@` alias and the fonts need no second
  setup, and the toolbar's theme switch flips `.dark` the way `src/lib/theme.ts` does.
- Foundations (colors, the type scale, radii, shadows, every icon) render from the live tokens;
  Primitives cover `src/components/ui`; Marks is the one page every logo and avatar comes from;
  Shell shows the rail and the search palette with sample data. A new primitive is not done until it
  has a story, and a new screen starts from this catalogue rather than from a blank file.

## Components

Screens compose the primitives in `src/components/ui`; they do not draw their own buttons, fields, sizes, weights or
colors (a `no-restricted-syntax` rule in `oxlint.config.ts` holds `src/pages/**`, `src/components/**` and
`src/integrations/**` to it, banning raw elements and `role="button"` divs, arbitrary and stock Tailwind type sizes
and radii, `leading-[…]` / `tracking-[…]`, weights past `font-semibold` and hex colors; nothing outside
`src/components/ui` is exempt). What each one is for, with its variants and sizes, is in
[COMPONENTS.md](COMPONENTS.md): read it before building or changing a screen. A new primitive or variant is described
there; only its name goes in the list below.

- Actions: `Button`, `IconButton`, `Pressable`, `MenuButton`, `Chip`, `ToggleChip`.
- Fields: `Input`, `Textarea`, `Field`, `Checkbox`, `Segmented`, `Switch`, `Select`, `SearchField`, `Kbd`,
  `StepSlider`.
- Surfaces and content: `Card`, `SettingsCard`, `CardRow`, `EmptyState`, `Tile`, `Callout`, `Note`, `Badge`, `Dot`,
  `StatusLabel`, `Progress`, `Skeleton`, `CodeBlock`, `List`, `ChoiceList`, `SelectionBar`, `Steps`, `Tabs`,
  `Dash*` (the dashboard frame and the rail), `FramePreview` / `FrameThumb`.
- Overlays: `Modal`, `Sheet`, `AlertDialog`, `DropdownMenu`, `ContextMenu`, `Tooltip`, `Toast`, `Disclosure`.
- Screens and errors: `ErrorBoundary`, `AuthScreen` / `AuthCard`, `InstallBlock`.
- Identity: `Avatar`, `AvatarStack`, `BrandMark`, `AppIcon`, `Wordmark`, `Logo` / `DoopMark`, `icons.tsx`.
- Editor chrome: `PropertyField`, `ColorPicker`, `ColorSwatch`, `Toolbar`, `Panel`, `Menu`.

## Aliases (`components.json`)

- `@/components` -> `src/components`, `@/components/ui` -> `src/components/ui`,
  `@/lib` -> `src/lib`, `@/hooks` -> `src/hooks`, `@/lib/utils` -> `src/lib/utils`.

## Breakpoints

- `--breakpoint-xs`: `30rem`, `--breakpoint-md`: `56.3125rem` (`MOBILE_QUERY` in JS) - custom additions on top of
  Tailwind's defaults.
- `phone:` and `desktop:` - the canvas's two layouts ([reference/editor.md](reference/editor.md)), each the other's
  opposite: style the canvas with them, never `md:`. A touch window up to 900px is a phone; one that size with a mouse
  is not.
- A text field anywhere takes its design size at `desktop:` (`text-base desktop:text-body`): on a phone, a field under
  16px makes iOS zoom.
