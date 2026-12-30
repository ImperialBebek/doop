# Components, tokens and frame CSS

Behaviour notes, read on demand (not auto-imported). Each entry says how the feature works now: when a change
alters it, edit the entry in place rather than appending, and leave dates and PR numbers to git. Index of every
page: [INDEX.md](INDEX.md).

## Components

- With the default compact storage, the inspector and
  agent tools can submit typed edits on every canvas through `server/canvas/canvasWrites.ts`. Both owners check the
  observed frame, definition, instance and operation-specific baseline against compact HTML.
  A literal empty string and inheritance are distinct. Agents call `get_frame` with `inspect_instances`
  to read the current binding and submit the guarded field through `update_instances`. Retry an uncertain
  result with the same request ID. Resolve a conflict from a fresh inspection. The editor
  retains refused drafts in the current session. The legacy instance route remains available. See
  `tests/components.browser.test.ts` and `tests/support/agentPropertyEdit.ts`.

- Components (the model, limits and work budget: [component-model.md](component-model.md)): a main is an element
  marked `data-doop-component`; an
  instance is full markup marked `data-doop-instance`, so frame consumers need no changes. Every
  whole-document write passes `prepareFrameHtml` (`shared/framePipeline.ts`, which reads and writes the canvas through a
  `FrameWriteStore`; `server/canvas/components/components.ts` is the server's store for it): `<doop-use>` expands, a changed main
  becomes a revision, instances reconcile against the revision they were rendered from
  (`shared/componentEngine.ts`) and upgrade. A frame's row holds an instance as a reference, rendered
  from its component when the frame is read (Compact frame storage, in [frame-storage.md](frame-storage.md)), so a changed
  main rewrites no frame: the queue (`server/canvas/frames/propagation.ts`, `actions.queuePropagation`) refreshes compatible compact views lazily and
  renders other loaded frames again, one per tick, and loads or holds no canvas for it (a canvas that leaves memory
  meanwhile takes its frames with it, and its job ends). Large local frames are prepared on a worker
  and checked for intervening edits before commit ([canvas writes](canvas-writes.md)): rendered from the references
  they are stored as, as a page is read (`renderSource` in `server/canvas/frames/propagationRender.ts`), or by the whole pass over
  every instance where the change drops something a reference may assign (a slot or its name, a prop, an option) or
  the frame has no map (`server/canvas/frames/frameMaps.ts`). Tests: `propagationSource.test.ts`. The components pass runs
  first on every write, then `withCanvasFaces` (`server/canvas/frames/canvasFaces.ts`), so an expanded
  `<doop-use>` naming a library family gets its face. A component's stylesheet and head tags are
  composed into a frame where it is rendered, not stored in it (Lean frame storage, in [frame-storage.md](frame-storage.md)), so a change to its rules alone writes no frame using it.

  **Revisions.** What `rev` and `renderRev` mark, and which kept revision a stale save is merged against:
  [component-model.md](component-model.md#definitions-mains-and-instances).

  **Agent tools and previews.** Agents read and write the short form
  (`get_frame`, `edit_frame_html`); tools live once in `server/agents/componentTools.ts` for MCP and the
  resident agent. `get_component_preview` and the resident's `screenshot_component` show the default
  instance, or compare selected prop values in one image (up to 12 combinations). Omitted props keep
  their defaults. The image is the preview sheet (`server/render/componentPreview.ts`), 720px wide: a cell is at
  least 170px tall and grows to the component it holds, and its column is never narrower than the
  component's min-content width, so a slide-sized card or a 4000px banner shows whole while a fluid
  component still lays out (and wraps) at 720px. The sheet never scrolls: agents' images are rendered at its
  laid-out size (`renderPreview` over `renderGrown`, at most `MAX_PREVIEW_SIDE`, 7000px, a side), their scale,
  format and note chosen for that size (the resident's JPEG and 4000px cut included, with a note saying what
  the image leaves out). The panel, import picker and library mount previews only for nearby cards.
  After checking access, `/preview?thumbnail=1` returns a saved WebP or the live sheet on a miss.
  `server/render/componentThumbnails.ts` saves the first requested preview of a revision in the background.
  The private storage key under `render/` includes a digest of the canvas, component, revision and
  deterministic sheet HTML, so nested styles, fonts and token values can expire a parent preview.
  Bucket lifecycle expiry is safe. A later request recreates the image. Rendering and storage failures
  leave the live sheet available. `ComponentThumb` fits that sheet in an isolated iframe using its
  `PREVIEW_SIZE_MESSAGE` events as images and fonts arrive. The original preview route still
  returns HTML to older clients.

  **Editor.** `src/lib/components.ts` and `ComponentsPanel.tsx` (the Layers panel's Components
  tab, beside Tokens) / `ComponentSection.tsx` are the editor's side. A card's "…" button and a right-click
  anywhere on the card open the same menu. A component is renamed from that menu
  or a double-click on its name in that tab, or from its main's Layers row (`renameComponent`; instances are
  linked by id, so they follow). As in Figma, renaming an instance's row names that layer
  alone (`data-doop-name`, kept as an override of that instance, still linked).

  **Storage.** Stored in `components`
  (migration `0049_components`), one small row per definition; its earlier revisions are rows of
  `component_revisions` (migration `0062_component_revisions`): inserted once, never updated, the
  newest 20 kept, written by `persist.saveComponent` inside the component's write queue. They are not
  loaded at boot: `store.revisions.load` reads a canvas's into `ComponentDef.history` (one query by
  `canvas_id`) the first time something needs them, and `evictIdle` drops them once the canvas has no
  page in memory and nobody asked for 10 minutes. What needs them: every canvas write (`runCanvasWrite`
  waits for the read the first time, since a write may merge a stale save against the revision an
  instance was made from, or add one), a stored frame that holds instances behind their component or
  a reference to a hollow one (`readsKeptRevisions`), the revisions route, `get_component` and the
  components list, a frame version's preview, a canvas copy, and opening an actor canvas (its actor's
  copy is compared with the whole history; those keep theirs until restart). A canvas with no
  components has nothing to read. Until a canvas's are read its definitions carry only what was
  added since, and `saveComponent` (`historyWhole` false) files just that, with no pruning, so rows
  are never lost to a partial history. Browsers get a `WireComponentDef`
  (no `history`) in `init`, `component` messages and REST;
  `GET /api/canvases/:id/components/:componentId/revisions` lists them. Tests:
  `componentRevisions.test.ts`, `componentRevisions.server.test.ts`. Tests: `components.test.ts`, `componentsEdgeCases.test.ts`,
  `componentTools.chrome.test.ts`, `componentsRoutes.server.test.ts`, `components.browser.test.ts`.

  **Bindings.** A bare
  `data-doop-prop="name"` binds an element's text, except where there is none: on `img`, `source`,
  `video`, `audio`, `iframe` and `embed` it binds `src`, on `input` its `value` (`parseBindings`
  takes the tag).

  **Uses that render nothing.** A `<doop-use>` that renders nothing is reported, never dropped quietly: a main with
  no markup (`empty_template`), and on a whole write one never closed (`unclosed_use`), which is
  placed with no slot content so the ones after it still expand (mid-stream it waits for its
  end). That placement is a person's only (editor, REST, an idle stream's settling): an agent's
  whole write is refused instead, from the engine's own report (`prepareFrameHtml`'s
  `refuseUnclosed`, which `refusesUnclosed` in `shared/frameCommands.ts` decides for a frame or component command
  and a stream sets for an agent's `done` chunk, override markup included), and a component template by
  `refuseUnclosedTemplate` (`unclosedUses`, the same scanner), in `shared/writeRefusal.ts`. The
  refusal is a `WriteRefusedError`: the operation undoes the write, and the MCP tool wrapper
  (`toolLoads.ts`), `runComponentTool` and the resident's tool call answer with its message. A
  canvas actor runs the same checks, an agent's command known by its surface (`inline`) or, for a
  component command, `agent`, and answers a `refused` refusal that the server throws again as
  that error. Slot and override markup is whole, so it always expands as a whole write, mid-stream
  too (`expandOverride`, its issues `inOverride`): a stream chunk whose override leaves a use open
  is refused at once, since no later chunk closes it. A refused chunk leaves the stream open, its
  idle clock restarted. Mid-stream, the streaming agent's own edit is not a whole write; another
  agent's is refused unless it replaces the design (`replace`: MCP and resident
  `set_frame_html`, the resident's rewrite commit). The scanner skips `<doop-use` text in
  scripts, styles, textareas, titles and comments and in names like `<doop-user-chip>`. Tests:
  `componentDrops.test.ts`, the `<doop-use>` cases in `inlineData.test.ts`, the refusal case in
  `actorCommands.test.ts`.

  **Component CSS.** A component's CSS is read with postcss
  (`shared/componentCss.ts`, behind the `server/canvas/components/componentCss.ts` entry): its tokenizer cuts the comments (a `/*` inside a string or an unquoted
  `url(…)` is text; typed in `shared/postcssTokenize.d.ts`), `postcss-safe-parser` reads the rules,
  `postcss-selector-parser` cuts selectors into compounds with their names unescaped (Tailwind's `\'`
  in `[class*='size-']` is part of a class name, not a string), and every text kept (selector, body,
  prelude) is a slice of the sheet as written, so a kept rule is byte for byte its author's. What reading
  loses is reported as `css_not_read` with where it went wrong, beside `css_unmatched`: a string,
  block or comment left open (a string takes the rest of the sheet with it, as in a browser), or
  text outside any rule, which the forgiving parser passes over (found as the gaps between the
  rules it read). A declaration inside a rule that does not read costs only itself and is not
  reported. A sheet read is remembered (the last 8, and each selector's compounds), since one frame
  write reads its page's sheet once per main; a broken `sourceMappingURL` comment is never loaded.

  Which rules are kept for a component, how they are scoped, and `css_not_kept`:
  [component-model.md](component-model.md#component-css) (`extractComponentCss`'s `own`, `sortUnmatched`).
  Tests: `componentCssEscapes.fast.test.ts`,
  the state and script-added cases in `componentTools.chrome.test.ts`.

- Rewriting a main (`update_component` html, `updateComponentIn`): `alignParts` reserves explicit part
  keys first. A slot with a nonempty name unique in both templates keeps its unclaimed key across
  moves and changes of tag, so each instance keeps its fill. Nested instances own their own slots.
  Other elements match by tag and place, including renamed or ambiguous slots. See
  `componentPartKeys.test.ts`. Then `carryBindings` gives an element that took an
  old key and has no `data-doop-prop` of its own the old element's bindings back (create's inferred
  ones included), unless the new markup binds that prop elsewhere, `props` is passed without it, or the
  text binding would land on an element that now holds elements. `data-doop-prop=""` binds nothing
  there; a find + replace is left as written. A carried binding is reported as `binding_carried`, and
  a text, image or link prop that `props` lists (or, without `props`, that the old main bound) and
  that is bound to nothing now as `prop_unbound`, naming it and the instances that show the main's
  own content instead (`reportBindings`). An unbound prop leaves the definition, but each instance
  keeps its value and shows it again once the prop is bound again. Tests: the `rewriting a main`
  cases in `componentTools.chrome.test.ts`.
- In the default compact editor, `src/lib/partStyles.ts` captures linked selections and
  `src/lib/propertyEdits.ts` queues guarded edits. The frame only previews gestures. Use
  `set-component-part-field` for unbound text or one independent style and `swap-component-child`
  for keyed replacements. Agents send the corresponding `part_edit` or `child_swap` binding to
  `update_instances`. Up to 20 independent changes in a frame share one undo receipt. The server and
  actor check identity, revision, assignment and value before patching `doop-use`. A child configured
  with properties in its parent's template keeps those values when editing the parent or a sibling.
  A keyed child can inherit declared props and static named slot fills from its parent's
  template. A local style or label edit leaves those fills on the parent, so replacing an
  icon in the main still updates the edited child. Its compact part stores `inheritProps: true`
  alongside `use`, which holds only the local differences. In the rendered frame `data-doop-props` contains the effective values and
  `data-doop-inherited` lists the names inherited from the parent on an edited child. This preserves
  explicit pins even when they equal the template. Reset removes the pin. Legacy replacements
  keep their full assignment semantics. Swaps at configured positions, fills containing
  component references, explicit child IDs and structural overrides remain outside this path. A static slot can
  supply a keyed default component while the owner and siblings remain editable. The default
  follows the template and has no separate edit target. An explicit fill keeps its own ID
  even when its values match the default.
- Keep edit eligibility local to the selected path. Index the rendered document by instance ID
  and walk from the selection to its outer owner. Follow explicit slot fills to the innermost
  saved `doop-use`, then keyed template children to the assignment on that reference. Recheck
  the path and ID collisions against the latest source on save. The outer owner remains the unit
  of live publication. Unrelated references keep their exact bytes and need no template checks.
  Test each new slot shape beside a standalone instance and a directly placed child, including
  save, reopen and undo. See `componentPropertyCommand.fast.test.ts` and `components.browser.test.ts`.
- Detaching an instance or resetting its slots (`readOuter`, `shared/outerInstance.ts`) needs a reference that comes
  back the same from its rendered markup. An override that only repeats the main may be missing from it, as when the
  main was given the same value later; undo restores the reference as it was stored. The mark a text edit leaves
  (`DOOP_ATTR.text`) never stands in the way of a style edit or a reset (`isStoredPart`, `shared/propertyTemplate.ts`).
- A linked image fill
  writes its background longhands together and leaves the template shorthand in place. Competing
  local shorthands and axis overrides still prevent a write. See
  `componentPropertyCommand.fast.test.ts`.
- Compatibility calls to `update_instances` and the frame instances endpoint accept one entry per
  instance. The compact writer rejects raw overrides. In expanded storage combine props,
  overrides and resets for one target in that entry. Both writers refuse the batch before writing
  if a target repeats or matches more than one instance. A whole frame write gives a later live
  outermost copy with a repeated ID a fresh ID. Reading a document leaves its IDs alone.
  Explicit prop assignments remain pinned when equal to the template or enum default. The existing
  command's empty string clears the assignment. An inline edit back to the inherited value still
  removes the inferred override. See `actorComponentCommands.test.ts` and `components.test.ts`.
- For a nested instance part such as a Logo inside a NavBar, `update_instances` and the
  `<doop-use overrides>` attribute apply `attrs`, `style` and `tag` to the nested root.
  `foldNestedParts` merges them into the root part under `use` so prototype links appear in
  `get_prototype` and survive edits to either component. A null attribute removes it. The parent
  marker keeps the nested state while the part is hidden. Change content through `use` props or
  parts. Direct `text`, `html` and `slot` overrides and changes to an unkeyed root are refused by
  the tool and reported as `ignored_attribute` in markup. See `nestedPartOverrides.test.ts` and
  `actorComponentCommands.test.ts`.
- Component system first (`SYSTEM_FIRST`, `COMPOSE_CHECK` in `server/agents/guide.ts`): the guide opens
  with a must-do list (tokens, then a component system set up the way a designer sets up a Figma
  file, then screens composed from it; themes are tokens, never a copied frame), the brief creates
  the kit after the tokens, and `COMPONENTS` asks for components by judgment (primitives and the
  patterns a product reuses, from the first copy) instead of after a third copy. `create_frame`,
  `append_frame_html` and `set_frame_html` (and the resident's create, set and rewrite tools) end
  their descriptions with the check. `create_components` (`server/agents/componentTools.ts`, MCP and
  resident) makes up to 12 components from markup in one call, in order so a later one nests an
  earlier one, each entry its own unit (a refused one is reported, the rest are made). A main made
  from markup (`create_component` html, `create_components`) sits in a frame that pads it by
  `MAIN_PADDING` (24px) each side: the `width` and `height` an agent passes are the component's own
  size and the frame adds the padding (`writeNewMain`; with none, the frame is 480x240). The agent
  still fits the main with `update_frame`'s `fit_to_content`. The
  `COMPONENT SYSTEM` notes (`componentSystemPlan`, `componentSystemNotes`): an empty `create_frame`
  hears to set up the system or compose from it; a product screen (8+ elements with a control,
  link, nav or form; never a main, a Components-page frame, a canvas shape or a demo) written with
  no instance hears that the canvas has no system, or which components it ignored. Mid-stream it
  is said once per stream (`streamChunkNotes`), on the first chunk that shows a screen. Notes go
  right after a result's data, ahead of the generic nudges. Tests: `reuseNotes.test.ts`, the
  `create_components` cases in `componentTools.chrome.test.ts`, `tokenComponentGuidance.fast.test.ts`.
- Reuse notes (`server/canvas/components/reuseNotes.ts`): a whole-frame write (MCP `create_frame`, `set_frame_html`, the
  `done` chunk of a stream; the resident's `create_frame`, `set_frame_html`, `commit_frame_rewrite`)
  gets `componentWriteNotes(frame, { review: true })`, which adds what the frame should have reused:
  a block written out three or more times (`REUSE`: `create_component` on one copy, then
  `<doop-use>` for the rest in `edit_frame_html`), colors the canvas has as tokens (`TOKENS`, `#hex → var(--name)`, aliases resolved), a
  color palette declared on `:root` or tokens redefined there, and on a canvas with no tokens a frame
  hardcoding four or more colors. Doop's own blocks (tokens, fonts, component CSS) are not counted;
  `edit_frame_html` stays quiet. `create_component` / `update_component` name rows a main repeats by
  hand (make one a component, `<doop-use>` it in the main) and what `auto_props=false` costs.
  `get_canvas` says a canvas has no tokens yet (`NO_TOKENS_BRIEF`).
  `upload_asset` states its per-minute limit and its refusal says when to retry. Tests:
  `reuseNotes.test.ts`.
- Adding to an established canvas (`server/agents/existingStyle.ts`): on a canvas with two or more of the
  user's frames (demo frames and the Components page left out), `get_canvas` carries `existingStyle`:
  with no tokens, the colors and fonts the
  frames share (by how many frames name each, in their own CSS, on the instances they place or in those components'
  templates). The brief (`existingStyleBrief`, replacing
  `NO_TOKENS_BRIEF` there) asks for tokens from those values before the first new frame, and says to leave the existing
  frames alone unless asked, offering the clean-up at the end;
  `DESIGN_BRIEF` and `COMPONENTS` say the same. Tests: `existingStyle.test.ts`.
- Community copies. Editors use **Browse Community** in Components to select one or more
  components from a listed canvas. The picker loads definitions on demand and shows nested
  components as **Included**. The gallery visibility check runs again for previews and copies.
  `server/canvas/components/communityComponents.ts` reads only the definitions on the listing, including any
  workspace components it already uses. It rewrites nested references to local IDs and scopes
  used token values to each copy. One atomic `create-components` command creates editable mains
  on the Components page. Each records the listing and original component ID in
  `components.community_origin` (migration `0084_community_component_origin`). Later selections
  reuse an active copy with that origin, even after edits or renaming, and stop there when
  collecting dependencies. Community copies have no update link. Publishing and whole-canvas
  duplication still use the existing gallery flow.
- Workspace component libraries (publish once, use on every canvas): [component-libraries.md](component-libraries.md).

## Tokens and frame CSS

- Design tokens (`shared/designTokens.ts`): a canvas's
  typed design values (Paper's eleven types: color, opacity, radius, spacing, container,
  breakpoint, font family / weight / size, line height, letter spacing), each a CSS custom
  property frames use as `var(--name)`, with a value per theme (`canvas.tokenThemes`; a frame
  switches with `data-doop-theme="dark"` on its `<html>`). The vocabulary is Paper's, so an agent that knows its
  `create_tokens` / `set_tokens` / `get_tokens` calls ours with the same payload.

  **Tokens.** `DesignToken { name, type, value, themes?, description?, order, updatedAt, updatedBy }`, at most 500 a
  canvas. `name` matches `^--[a-zA-Z0-9_-]+$` and is unique per canvas; every write runs the input through
  `normalizeTokenName` (spaces to hyphens, the `--` added when missing), and the UI shows and takes names without the
  `--` (`tokenLabel`). `type` is one of `TOKEN_TYPES`, grouped for menus by `TOKEN_GROUPS`. `value` is one CSS value
  (`normalizeTokenValue`: trimmed, at most 512 characters, no `;{}<>`, backslash or line break, so a value can never
  end the declaration or the block early) or `var(--other)` to alias another token on the canvas. An alias must name a
  token that exists or comes earlier in the same batch, and loops are checked per theme (`resolveToken` follows the
  chain, null on a loop or a missing link). A delete is refused while any value of another token, default or themed,
  aliases the target.

  **Themes.** `themes` holds the value under each canvas theme where it differs from `value`, which is the
  value of the reserved `default` theme (`DEFAULT_THEME`: always present, never listed, renamed or
  removed). `canvas.tokenThemes` lists the others (`isThemeName`: a lowercase slug, at most `MAX_TOKEN_THEMES`, 8). A
  theme is declared the first time a token names it, and `set_token_themes` / `PUT /token-themes` replaces the list,
  applying any `renames` (`{ from, to }`, every token's value follows) first; a theme that leaves takes its values with
  it. `frameTheme` / `withFrameTheme` read and set the theme on a frame's root; a subtree can wear one too.

  **The token block.** `withTokenBlock` makes the
  `<style data-doop-tokens>` block of the values a document names; it is composed in where a frame
  is rendered, not stored in it (Lean frame storage, in [frame-storage.md](frame-storage.md)), so a value change writes no frame.
  It sits first in the head: a `:root` rule with the values of the tokens named, alias targets included, then one rule
  per theme for the root or any subtree wearing it. Each theme's rule carries every one of those values, not only the
  ones that differ, because a custom property's `var()` is substituted where it is declared: an alias left on `:root`
  would keep the default under a themed subtree. A write places the block before the font injection, so a family named
  only through a font token is seen by the font scan.

  **Renames.** A
  rename (`var(--old)` in frames' source) or a theme rename still rewrites the frames naming it, as
  an annotation (sign-off stands, no version), every rename of one write in a single pass over the frames, within the
  restyle budget (Lean frame storage, in [frame-storage.md](frame-storage.md)). It reaches the canvas's own component definitions
  first (`renameInComponents` in `shared/tokenCommands.ts`, both hosts): every active one whose
  template, stylesheet or head names the old name gets a revision with the new one (a linked
  library definition is left to its library), and instances marked with the revision it moved
  past are marked with the new one as their frames are rewritten, so the renamed markup is never
  filed as an override. A frame an agent is streaming into takes the rename when its stream closes, and one mid-reveal
  has its playback rewound to where the documents diverge.

  **Storage and API.** Stored in `design_tokens` + `canvases.token_themes` (migration `0046_design_tokens`), copied with
  a duplicated canvas; REST under
  `/api/canvases/:id/tokens`, `/token-themes` and `/styleguide.md` (tokens + guidelines as one
  markdown); MCP `get_tokens` (json / css / tailwind / markdown), `create_tokens`, `set_tokens`,
  `set_token_themes`, mirrored on the resident agent. Routes: `server/canvas/routes/designTokens.ts`; tool shapes and
  handlers: `agentToolShapes.ts` and `sharedToolHandlers.ts` in `server/agents/`. Reads need view access, writes edit.
  `POST` and `create_tokens` answer one in-band result per entry; an update merges `themes`, null removing a theme's
  value. `get_tokens` filters by type and `name_pattern`, and `impact_of` lists the frames that depend on a token.
  The Tailwind export names tokens in v4's `@theme` namespaces, adding the type's to a name without it
  (`--primary` becomes `--color-primary`) unless that name is taken. After a change the room gets the whole list
  (`{ type: 'tokens', tokens, themes, actor }`) and one activity line; `init`, the canvas GET and `get_canvas` carry
  tokens and themes, `get_canvas` with a `tokensBrief`.

  **The Tokens tab** (`TokensPanel.tsx`, in the Layers panel) has a Themes list over the tokens. Its plus adds
  `theme-N` at once. Picking a theme puts it on the selected frames, else on every frame of the page, one undo step per
  frame, and the token rows show that theme's values; for a viewer it only changes what the list shows. A theme is
  renamed by double click or right click and deleted by right click; `default` is fixed. The Tokens plus is a menu of
  the eleven types, over one folding row per type. Picking a type opens `TokenModal` with the next free name
  (`nextTokenName`: `radius-1`, `color-2`) and a default value; it has no type control, since a type is fixed once a
  token exists. It has one value row per theme, `default` first, with a control for the type (a number scrubs from the
  glyph in its field, an alias or expression shows as text), and an X in a theme's field puts it back to following the
  default. A save sends only the fields that changed.

  **On the Design panel** there are token menus on the fields: colors, radius, font family, size and
  weight, all one system. The menu's "+" opens a card with the field's current value and a name; Enter creates the token
  and binds the field. Values and swatches resolve under the frame's own theme. The runtime's `inline` map
  (`src/frame-runtime/inspect.ts`) also reports the shorthands the panel edits (`border-radius`, `border-color` and
  the like), since a `var()` on a shorthand is invisible through its longhands.

  Gradient stops bind colours individually. Editing the angle, centre or positions keeps
  inline `var()` bindings.

  Every token-bindable field, a dropdown included, shows its `{}` menu button inside it
  on hover, at the same place left of its end mark (unit or chevron); tokens are picked there only, never from a
  dropdown's own list. A field bound to a token shows the token's name in a pill where the value's text sits, and
  the broken chain that detaches it in the end mark's column (14px from the field's edge, where "px" and a
  chevron centre), so binding moves nothing. The field's icon (or swatch), the pill and the space after it are
  one button that opens the field's token menu, lined up with the field's edge, with that token ticked to swap
  it and a closing "Detach from …" row; the `{}` button hides while the field is bound.
  Hovering the button shows the name and the value resolved through aliases for the frame's theme,
  including its original units. A missing or circular alias leaves just the name.
  The menu follows the field when the panel scrolls, Esc closes it without deselecting the layer, and closing it
  gives the focus back to the button that opened it.
  The bound field is a `div`, not a `label`, which would hand every click inside it to its first button.

  Tests: `designTokens.fast.test.ts`, `designTokenWrites.test.ts`, `designTokens.server.test.ts`,
  `elementPanel.browser.test.ts`, `tokensPanel.test.tsx`, `mcpTokens.test.ts`, `largeTokenRename.server.test.ts`,
  `actorTokenCommands.test.ts`; `agentToolParity.test.ts` holds MCP and resident tools in step.

  Not there yet: token libraries shared by a workspace, and a check that lists px literals matching a token (the
  `TOKENS` reuse note covers colors).

- Color tokens describe screen colors. Set CMYK ink percentages in the print export
  ([import-export.md](import-export.md)).
- Where frame CSS goes (`FRAME_STYLES` in `server/agents/guide.ts`): agents are asked to style an element
  in its own `style` attribute, which is what the editor reads and writes, and to keep a `<style>`
  block for what an attribute cannot say (keyframes, font faces, `:root` custom properties, states,
  pseudo-elements, media and container queries, a component's variant rules, the reset). A property
  a state, variant or query changes sits in the stylesheet with its resting value too, since an
  inline value outranks every rule. Guidance
  only: nothing rejects or rewrites a stylesheet, and a frame already styled by classes keeps them.
  The MCP guide, `create_frame`'s description and the resident agent's system prompt carry the same
  text. Tokens and components in the same guidance: the brief (`DESIGN_BRIEF`) creates the canvas's
  tokens before the first frame and keeps `save_decision` for the why behind a choice (never a copy
  of the values); `FRAME_STYLES` says to use `var(--…)` and never a frame's own `:root` palette;
  `COMPONENTS` says mains nest `<doop-use>` and the repetition rule holds inside them; the review
  checklist has a Reuse item. Test: `tokenComponentGuidance.fast.test.ts`.
