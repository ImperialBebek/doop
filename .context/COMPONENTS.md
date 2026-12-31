# COMPONENTS - doop

What each primitive in `src/components/ui` is for, with its variants and sizes. Read on demand (not auto-imported):
open it before building or changing a screen. The rule that screens compose these, and the tokens, type scale and
shapes they use, are in [DESIGN.md](DESIGN.md#components). Each primitive has a story in Storybook.

## Component index (`src/components/ui`)

- `Button` - the ring button, one black `primary` per screen (`variant="brand"` is the accent
  fill for the one action a live signal asks for, such as unpublished library changes; `size="bar"` is the 32px header
  and toolbar action with a leading glyph: Import, New canvas; `size="inline"` is a boxless text
  action at the caption step, `bare` in a selection bar, `link` in a card or callout);
  `IconButton` - a glyph in a quiet square (sm 24px / md 32px / lg 34px, `round` for row actions,
  `on` keeps the paper-deep fill, `aria-label` required; `variant="primary"` is the ink send
  button, `frosted` the chip over a preview image, `danger` a row's remove ✕, and
  `frostedSurface` is that chip's surface for static marks beside it); `Pressable` - the
  chrome-less button a card tile, list row or inline text action is made of (focus ring only);
  `MenuButton` - a dropdown trigger with a trailing chevron (`ring` in a header, `quiet` inside a
  composer); `Chip` - the 32px suggestion pill with an 18px icon tile
  (`ChipIcon`), faded until hovered, focused or `on`; `ToggleChip` - the chosen-one-of-many pills
  (`ToggleChipItem size="sm"` for the compact shelf filters).
- `Input` / `Textarea` / `Field` / `Checkbox` / `Segmented` - form controls (`variant="well"`
  is the filled field of a modal or form: paper inside a hairline, no focus glow;
  `Textarea variant="code"` is the dark HTML editor); `Switch` - an on/off that applies at once
  (brand track, `size` sm 26x16 / md 34x20); `Select` - one value from a short list
  (`SelectTrigger` `size` sm 32px / md 36px, a ring control like `Input`; `value=""` shows the
  placeholder and no `SelectItem` may use the empty string, so a real "none" needs a sentinel);
  `SearchField` - the leading-glyph search
  (`ring` 30px pill, `bar` the palette's 48px top line; `size="header"` puts the ring on its own
  40px row on a phone and caps it at 320px from md) wrapping a bare Input, with a `trailing` slot
  for a `Kbd`; `Kbd` - a 20px key cap in mono micro type with an inset hairline.
  `StepSlider` - one pick from a short ordered scale (reasoning effort): the level named above a
  pill track filled to a round thumb, a dot per step, a native range input underneath.
- `Card` (`tone` default/flat/raised/dashed, `shape` hero for the 18px empty-state corner),
  `SettingsCard` - one section of a settings pane (Settings, Workspace): a `Card` at the 1000px
  settings width with the section spacing, any `tone`; `CardRow` - its labelled row, whose
  `control` slot holds the field at one width (`controlWidth` md 280px, lg 420px) so a card's
  fields line up, full width on phones; `EmptyState` (`card` hero on a list page, `dashed` with an `illustration` row on a table page:
  title, description, one `action`), `Tile` (the cover-and-meta grid tile on Home, Community and
  Admin: `tone` frosted/solid, `TileCover aspect="5/3|16/10|4/3"` the dotted well, `TileBody`,
  and `MetaLine`, which joins its parts with the quiet `·` and takes a separator-free `trailing`
  badge), `Callout`, `Note`, `Badge` (`tone` default/accent/outline/
  admin/banned, `brand` for the one highlighted option, `success` for a confirmed state; `shape`
  `pill` is the truncating source tag in a review header), `Dot`, `StatusLabel` (a `Dot` plus
  caption, `tone` done/muted: the "connected / not connected" line), `Progress`, `Skeleton` (`shape="tile"` takes the
  Tile's `aspect` and matches its footprint, `row` a 56px list row, `card` a 150px card),
  `CodeBlock`, `List` (`PersonRow` is one person on a line: `avatar`, `name`, `detail`,
  `trailing`), `ChoiceList` / `ChoiceRow` (a ringed panel of rows to go to, as Settings → Doop Agent lists its connections: `icon` an `AppIcon`, `title`, `description`, a chevron unless `trailing`; the import picker's sources, a frame's export formats), `SelectionBar` (`count`, `total`, `actions` of `SelectionBarAction`s: the "N of M
  selected · Clear" line over a checklist; `limit` and `capped` say when it is past or stopped at a limit; its rows'
  checkboxes come from `useChecklist`, which adds shift-click ranges), `Steps` / `Step` (a numbered how-to, numbered by a CSS
  counter), `Tabs` (`TabsList variant="card"` is the phone's full-width pane
  switcher), `Dash*` (the dashboard frame; on a phone `DashHeader` draws the
  brand row itself, a rail toggle plus wordmark, whenever an `AppRail` is mounted, and the rail
  opens as a left drawer that closes on any pick) - surfaces and content. The rail is built from
  the same parts: `DashSidebar variant="rail"` (borderless, `bg-sub`, 236px), `DashSidebarBrand`
  (the Disc-D home button, with the rail's own controls as children), `DashSection` (a group
  that folds under its caption, the chevron turning aside; folded groups are kept per browser under
  `doop-rail-sections`, `src/lib/railSections.ts`), `DashSectionLabel density="rail"` (a static group caption, no chevron) and `DashNavItem density="rail"` (the 31px
  row; `as="div"` for a static row such as an agent, `count` for a mono number, `trailing` for
  anything else). `DashHeader variant="bare"` drops the fill and the rule on the rail pages.
  Home, Automations, Integrations, Community and Workspace all mount `AppRail`; Settings and Admin
  draw their own rails from the same parts and end them on its `RailFooter` (feedback, Pro, the named
  account row).
  `src/components/FramePreview.tsx` is the one frame-image-with-fallbacks (empty / failed, failure
  keyed per frame id) every thumbnail, card cover and gallery figure renders through. Its
  `FrameThumb` is the boxed well a row or menu item leads with (`rounded-row`, `shadow-ring`,
  paper-deep fill): `size` xs 34x22 (table rows, menu items), sm 64x40 (list rows, the search
  palette, the export checklist), md 96px tall at its column's width (frame strips).
- `Modal`, `Sheet`, `AlertDialog`, `DropdownMenu`, `ContextMenu`, `Tooltip`, `Toast` - overlays.
  A dropdown is one menu everywhere: `DropdownMenuContent width="sm|md|lg"` (160 / 220 / 260px;
  unset is the 340px reading width) instead of a `w-[…]` or a re-skin, `DropdownMenuCaption` over a
  group, `DropdownMenuRadioGroup` / `DropdownMenuRadioItem` for pick-one rows (the check is drawn
  for you; `check="start"` puts it before the label, for a row that ends in a count or a hint),
  and `description` on an item or radio item for the caption sub-line under its label.
  `Disclosure` (`collapsible.tsx`) - the fold-away aside in place of a `<details>`: a label with a
  turning chevron, the body kept mounted while folded.
- `ErrorBoundary` + `ErrorFallback` (`error-boundary.tsx`) - keeps a render error to its area: one quiet line
  with the failure-red mark, "This couldn't be shown" (or its `children`) and Retry. Every `Panel` and `PanelTabPanel`
  holds one. `LoadFailed` (`src/components/LoadFailed.tsx`) is that line for a query that could not be loaded.
- `AuthScreen` + `AuthCard` (`screen.tsx`) - every signed-out screen (sign-in, OAuth consent, the
  desktop hand-offs, a missing canvas): the wordmark and a `DashTitle` on one card, with
  `AuthCardText` for its prose and `align="center"` for a centred card. `InstallBlock` - an agent's
  one-click install in Connect AI (Codex, Claude Desktop, Cursor): `action`, a `status` line, an
  `error`, and the `manual` steps in a `Disclosure`.
- `Avatar` - the one presence face: a disc on a 2px surface collar, any px `size` (24 in the
  presence pill, 18 on a canvas card, 28-32 in menus and rows); a person is initials on a 22% tint
  of their colour, an agent its brand mark on the surface, `glaze` for an agent at work, `stacked`
  to overlap, `children` replaces the initials. `PresenceFace` in `PeerAvatars.tsx` is the same
  component under the canvas chrome's name. `AvatarStack` (the first `max` people plus a "+N"
  disc), `tone="ink"` (the account's own face: initials on an ink disc, no collar), `initials()`
  (the one first-and-last-letter rule), `BrandMark` for third-party logos
  (`<BrandMark brand="github" size={16} />`). `AppIcon` draws a model provider, import source or
  export format on a rounded tile with an inset edge and a soft drop shadow. Use 32px in a list
  row and 40px beside a modal title. See `Brand` and `AppIconBrand` in `src/components/ui/brand-mark.tsx`.
  `Wordmark`, `Logo` / `DoopMark` (the bare Disc-D; `animated` hops its dot, as the home greeting
  wears it), `icons.tsx` - identity. Feature tiles (`MetaTile`, the integrations'
  `Tile`s, `AgentIcon`) compose a `BrandMark`; nothing else inlines a logo path.
- Editor chrome (`PropertyField`, `Toolbar`, `Panel`, `Menu`) - the canvas page's own set, still on
  exact pixel sizes until its pass. `Panel` has three surfaces: `floating` (an island over the
  board), `docked` (a flush column with a hairline on its canvas side, the Appearance setting's
  docked layout) and `inline` (filling a phone sheet).
- `ColorPicker` edits colors with a spectrum, Hex, RGB, HSL, HSB or CSS fields and page swatches.
  Embed it in a fill panel or use `ColorSwatch` to open it from a button. `ColorField` pairs
  the button with inline hex editing. Pass an alpha callback for the opacity slider and a color library
  to browse, create and bind tokens.
- Sizing a primitive: a named step (`text-body`) where the box height is fixed or a `leading-*` sits
  beside it; a step with a leading modifier (`text-body/4`) where the box came from padding plus the
  browser's default leading, so putting it on the scale did not grow it.
