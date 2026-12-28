# Components

How components, nested components, props, slots, variants and component styling work, with one example carried
through. For the details the implementation needs (storage forms, revisions, merging stale saves, deleting), see
the spec, [.context/specs/components.md](../../.context/specs/components.md); for behaviour notes with file and test
pointers, [reference/components-and-tokens.md](../../.context/reference/components-and-tokens.md).

## The model in one picture

A component has a **main** (the design itself, an element in a frame on the canvas, usually on the Components page),
a **definition** (what the server keeps: template, props, slots, CSS, revision) and any number of **instances** (uses
of it in frames). Editing the main edits the definition, and every instance follows.

```mermaid
flowchart LR
  main["Main<br/>element with data-doop-component<br/>on the Components page"]
  def[("Definition<br/>template · props · slots<br/>css · head · rev / renderRev")]
  i1["Instance in frame A<br/>label=&quot;Start free&quot;"]
  i2["Instance in frame B<br/>tone=&quot;ghost&quot;"]
  i3["Instance inside another<br/>component's main"]

  main -- "an edit becomes a new revision" --> def
  def -- "rendered into" --> i1
  def -- "rendered into" --> i2
  def -- "rendered into" --> i3
```

| Term       | What it is                                                                                    | In the markup                                           |
| ---------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| Main       | The element you edit to change the component                                                  | `data-doop-component="<id>"`                            |
| Definition | The server's record: `template`, `props`, `slots`, scoped `css`, `head`, `rev`, `renderRev`   | `components` table (or the canvas actor)                |
| Instance   | One use, expanded for rendering and linked to its definition                                  | `data-doop-instance`, `data-doop-rev`, `data-doop-id`   |
| Short form | How agents write and read an instance, and how a frame stores one at rest                     | `<doop-use component="Button" label="Save"></doop-use>` |
| Part       | Every element inside a component has a stable key, which is where per-instance overrides hang | `data-doop-part`                                        |

### Short form and full form

An instance has two shapes. Agents, the CLI and the database use the **short form**; the browser, the renderer and
everything that reads markup see the **full form**, so comments, Layers and element links need nothing special.

```mermaid
flowchart LR
  short["Short form<br/>&lt;doop-use component=&quot;Button&quot; label=&quot;Save&quot;&gt;"]
  full["Full form<br/>&lt;button class=&quot;btn&quot; data-doop-instance=… data-doop-rev=…&gt;<br/>&lt;span data-doop-part=…&gt;Save&lt;/span&gt;&lt;/button&gt;"]
  short -- "expanded on write and on read" --> full
  full -- "reconciled and compacted<br/>when stored or read by an agent" --> short
```

A frame at rest stores the reference, not the markup, so changing a main rewrites no stored frame: it is rendered
from the component as it is when its page is read.

## Worked example

### 1. A Button, with props and a variant

Write the main as ordinary HTML and mark what can change.

```html
<button class="btn">
  <span class="icon" data-doop-if="icon">★</span>
  <span class="label" data-doop-prop="label">Buy now</span>
</button>
```

```css
.btn {
  padding: 8px 14px;
  border-radius: var(--radius-md);
  background: var(--ink);
  color: var(--paper);
}
.btn[data-tone='ghost'] {
  background: transparent;
  color: var(--ink);
  box-shadow: inset 0 0 0 1px var(--line);
}
.btn[data-size='sm'] {
  padding: 4px 10px;
  font-size: var(--text-sm);
}
.btn:hover {
  filter: brightness(1.1);
}
```

Created with `create_component` (`name: "Button"`, the HTML and the CSS above, and
`props: [{ name: "tone", type: "enum", options: ["solid", "ghost"] }, { name: "size", type: "enum", options: ["md", "sm"] }]`).

Used in a frame:

```html
<doop-use component="Button" label="Start free"></doop-use>
<doop-use component="Button" label="Learn more" tone="ghost" size="sm" icon="false"></doop-use>
```

### 2. A Card that nests the Button and has a slot

```html
<article class="card">
  <img class="card-cover" data-doop-prop="src:image" src="/a/cover.png" alt="" />
  <h3 class="card-title" data-doop-prop="title">Pro</h3>
  <p class="card-meta" data-doop-prop="meta">For growing teams</p>
  <div class="card-body" data-doop-slot="body"><p>Body copy goes here.</p></div>
  <footer class="card-actions" data-doop-slot="actions">
    <doop-use component="Button" label="Open"></doop-use>
  </footer>
</article>
```

```css
.card {
  padding: var(--space-4);
  border-radius: var(--radius-lg);
  background: var(--surface);
}
/* restyle the nested Button from the Card's own element: applies inside Card instances only */
.card-actions .btn {
  width: 100%;
}
```

### 3. A screen composed from them

```html
<section class="pricing">
  <doop-use component="Card" title="Starter" meta="For one person"></doop-use>
  <doop-use component="Card" title="Pro" meta="For growing teams">
    <template slot="body"
      ><ul>
        <li>Unlimited canvases</li>
        <li>Workspace libraries</li>
      </ul></template
    >
    <template slot="actions">
      <doop-use component="Button" label="Upgrade"></doop-use>
      <doop-use component="Button" label="Compare plans" tone="ghost"></doop-use>
    </template>
  </doop-use>
</section>
```

The Starter card keeps the Card's default body and its default "Open" button; the Pro card fills both slots.

```mermaid
flowchart TB
  screen["Pricing frame"]
  c1["Card instance<br/>title=Starter"]
  c2["Card instance<br/>title=Pro"]
  b0["Button (fixed in Card's template)<br/>label=Open"]
  s1["slot body<br/>&lt;ul&gt; from the frame"]
  s2["slot actions"]
  b1["Button instance<br/>label=Upgrade"]
  b2["Button instance<br/>label=Compare plans, tone=ghost"]

  screen --> c1
  screen --> c2
  c1 --> b0
  c2 --> s1
  c2 --> s2
  s2 --> b1
  s2 --> b2
```

Change the Button's main (say, its radius) and all four buttons follow, including the one fixed inside the Card's
template, because the Card's main nests it as `<doop-use>`.

## Props

Props are declared in the template with `data-doop-prop`, or inferred, and set on an instance as attributes.

| Template markup                               | What the prop fills                                               |
| --------------------------------------------- | ----------------------------------------------------------------- |
| `data-doop-prop="label"`                      | The element's text                                                |
| `data-doop-prop="photo"` on `img`, `video`, … | `src` (on `input`: `value`), since those have no text             |
| `data-doop-prop="src:image"`                  | An attribute (`href:link`, `aria-expanded:open`, …)               |
| `data-doop-prop="style.color:accent"`         | One style property                                                |
| `data-doop-prop="--card-accent:accent"`       | A custom property, for CSS to read                                |
| `data-doop-prop="title, href:link"`           | Two bindings separated by a comma, for the text and `href`        |
| `data-doop-if="icon"`                         | A boolean prop: the element is shown only when it is on           |
| An **enum** prop in the definition            | No markup: it sets `data-<name>` on the root, so a variant is CSS |

Prop types: `text`, `image`, `link`, `enum`, `boolean`. A prop left off an instance keeps its default. A bad name or
value comes back in the write's result as a `COMPONENT` note listing what is allowed.

**Inferred props.** Markup with no `data-doop-prop` of its own gets props for its leaf text, image sources and link
targets, named by what the element is (`data-name`, else its last non-utility class, else `title` for a heading,
`label` for a button or link, `image`, `item`, `text`). `create_component` lists them as `inferred_props`;
`auto_props=false` turns this off.

## Slots

A slot is a spot each instance fills with its own markup. Mark it with `data-doop-slot="<name>"` (and optionally
`data-doop-slot-suggest` to suggest components for it). What the main holds there is the default.

- `<template slot="actions">…</template>` fills a named slot.
- A plain child of `<doop-use>` goes to the first slot; `<doop-use slot="actions" …>` names one directly.
- Slot content is part of the instance, not the definition: changing the main never touches it.
- It is stored under the slot's part key as well as its name, so it stays in its slot when slots are renamed or
  swapped, and is not shown while its slot is gone.

## Nesting

A main can hold `<doop-use>`, and a change to the inner component reaches every main that uses it and every instance
of those. Build from the smallest piece up: Button and NavItem first, then the Sidebar and Card that hold them.
`create_components` makes up to 12 in one call, in order, so a later entry can nest an earlier one.

**Props do not pass through.** A component cannot hand its own props on to one nested in it: `data-doop-prop` on a
`<doop-use>` is dropped with a note. Give the nested one fixed values, or make that spot a slot so each instance
supplies its own `<doop-use>` (the `actions` slot above).

A **state belongs to the item** as a prop (`active="true"`, `state="selected"`), not to a parent rule that picks one
child out.

## Styling

```mermaid
flowchart LR
  css["CSS passed to create_component / update_component<br/>(or the main's frame stylesheet)"]
  match{"Does the rule name<br/>something in the main?"}
  anch{"Anchored to the component?<br/>state, script-added element,<br/>theme class"}
  kept["Kept, scoped to instances<br/>:where([data-doop-instance=…])"]
  unm["Kept, scoped by its subject<br/>noted as css_unmatched"]
  drop["Left out<br/>noted as css_not_kept"]
  frame["Composed into each frame<br/>that uses the component,<br/>never stored in it"]

  css --> match
  match -- yes --> kept
  match -- no --> anch
  anch -- yes --> unm
  anch -- no --> drop
  kept --> frame
  unm --> frame
```

- **Scoping.** A component's rules are wrapped in `:where([data-doop-instance="<id>"])`, which adds no specificity: they
  style only that component's instances, at the specificity the selector had in the main.
- **Not isolated.** There is no `@scope` or shadow DOM: a frame's own rule for the same class still applies to an
  instance.
- **Variants are CSS** on the enum prop's attribute: `.btn[data-tone='ghost'] { … }`. Hover and focus are ordinary
  CSS. No component per state or per size.
- **Inline styles beat variant rules.** Style plain elements in their `style` attribute, but a property that a
  variant, state or media query changes belongs in the stylesheet, resting value included.
- **Nested components.** A component may restyle one nested in it from its own element (`.card-actions .btn`), and
  that applies inside its instances only. A bare `.btn` rule in the Card's CSS is the Button's to carry and is left
  out.
- **Tokens.** Write `var(--name)`. The token block, like component stylesheets, is composed in where a frame is
  rendered, so a token or rule change rewrites no frame.
- Inherited declarations and custom properties the main took from `html`, `body` or `:root` land on the instance
  root. Stylesheet links and the Tailwind CDN script are carried as the component's `head`.

## Editing an instance: overrides

Select a linked root or a keyed layer inside it. The Design panel shows exposed inputs and the
controls that apply to the layer. A bound label uses its property. Plain, unbound leaf text and
independent styles such as width, padding and color can vary on just this instance. Multi-selection
can change compatible linked layers together. A resize, rotation or slider drag previews in the
frame. Releasing commits one operation and Escape cancels the preview.

On a linked SVG, Fill and Stroke apply to each keyed shape that draws the icon. Definitions such as
masks and gradients stay untouched. The panel hides a paint control if a shape is locked, lacks an
editable key or the edit would exceed 20 fields. A solid fill uses two fields per shape for color and
opacity. A gradient stop in an HTML background saves the final color when the picker closes.

The compact frame stores each difference in the existing `overrides` attribute. For example, this
placement sets its label, changes the width and customizes a hint. Other fields still follow the main.

```html
<doop-use
  component="cbutton001"
  id="abc123"
  label="Save"
  overrides='{"hint":{"style":{"color":"purple"},"text":"Only here"},"root":{"style":{"width":"160px"}}}'
></doop-use>
```

The keys `root` and `hint` come from `data-doop-part` in this definition. A nested child's
assignments live under the parent's keyed `use` entry. A compatible child swap records `swap` there
and starts the replacement at its defaults. **Reset** beside a local style removes that assignment
and resumes inheritance. A stored `null` style suppresses the main's inline declaration.
**Reset overrides** clears the chosen instance's assignments, including its descendants.

The element HTML tab stays read-only while linked. Edit a text slot directly or use **Advanced slot HTML**
to replace a rich slot. Use **Go to main** to change shared structure or **Detach** on an outer instance
for independent editing. The Layers panel, context menu and shortcuts still protect the internal structure.
Older structural changes continue to render. Ambiguous references, overlapping CSS declarations and
overrides that replace markup can prevent a direct edit. The editor never resubmits a refused field
edit through the compatibility endpoint.

Whole-document editing and older clients can still supply expanded HTML. The compatibility writer
reconciles it using the following rules.

| Edit                                  | Becomes                                |
| ------------------------------------- | -------------------------------------- |
| Text or attribute a prop binds        | That prop's value                      |
| Another attribute or a style property | A part override on that element        |
| An element deleted                    | `hidden` on that part                  |
| Children moved or added               | An `html` override on that one element |
| A value set back to the template's    | The override is removed                |

Expanded HTML carries the local markers in `data-doop-overrides`. Compact storage uses the same
part keys and values as previous canvases. A main change can still remove or replace a keyed part.
Detaching (`data-doop-detached-from`) freezes a copy.

## Guarded instance edits

With the default compact storage, the inspector and agents can change linked instances directly on every canvas. The command carries
the observed frame version, target identity, definition revision, relevant prior values and request ID.
The storage owner validates the command, commits the change and records enough information for guarded
undo. An edit to a different field can survive undo. A stale target needs fresh inspection. The browser
retains a refused draft in the session. Agents call `get_frame` with `frame_id` and
`inspect_instances`. For a text edit, set `inspect_instances` to
`{ "instance_id": "card", "part": "title", "field": "text" }` and pass the returned binding to
`update_instances` in `part_edit`. To swap a keyed child, inspect its `instance_id` with `swap_to`
and pass the returned binding in `child_swap`.
Up to 20 independent edits on one frame share a receipt.

The browser pages source by viewport. A large frame the server has a map of (`shared/frameMap.ts`) goes out as its
source with no conversion, and the editor saves it back without the instances an edit left alone
(`shared/compactSave.ts`). For other large linked frames, the server sizes the page using expanded
HTML, then verifies a smaller reference document in a worker. It tries the stored source first when available.
Only an exact match can replace the expanded response. The browser worker uses the room's definitions and
checks the expansion digest before accepting editable HTML. A mismatch or timeout requests the server copy.
Mixed, streaming and over-budget documents keep their existing delivery paths. Mobile requests composed HTML.
This optimization writes no frames or definitions.

## What happens on a whole-document write

```mermaid
sequenceDiagram
  participant W as Writer (editor, agent, CLI)
  participant P as prepareFrameHtml
  participant D as Definitions
  participant Q as Propagation queue
  participant F as Other frames in memory

  W->>P: frame HTML (short or full form)
  P->>P: 1. expand <doop-use> (at string level)
  P->>D: 2. a changed main becomes a new revision
  P->>P: 3. reconcile each instance against the revision it was rendered from;<br/>differences become overrides, then render at the current revision
  P->>P: 4. compose component CSS and tokens for rendering;<br/>store the source with instances as references
  D-->>Q: component changed
  Q->>F: refresh compatible views lazily or re-render (no frame row written)
```

Step 3 is what stops a stale save from being taken as edits: the instance is compared with what it was rendered from,
not with today's template.

## Where things are

| Area                        | Files                                                                                                                           |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Engine                      | `shared/componentEngine.ts`, `shared/components.ts`, `shared/framePipeline.ts`                                                  |
| Storage forms               | `shared/frameRest.ts` (short form at rest), `shared/frameCompose.ts` (CSS and tokens on read)                                   |
| Server side                 | `server/canvas/components/components.ts`, `server/canvas/frames/propagation.ts`, `server/canvas/components/componentLibrary.ts` |
| Agent tools (MCP, resident) | `server/agents/componentTools.ts`; agent guidance is `COMPONENTS` in `server/agents/guide.ts`                                   |
| Editor                      | `src/lib/components.ts`, `ComponentsPanel.tsx`, `ComponentSection.tsx`, `LibrarySection.tsx`                                    |
| CLI                         | `designs/components/` after `doop pull` ([docs/cli.md](../cli.md#components))                                                   |

Workspace libraries (publish once, use on every canvas of a workspace) are in
[.context/specs/workspace-component-library.md](../../.context/specs/workspace-component-library.md).
