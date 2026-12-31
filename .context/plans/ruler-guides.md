# Ruler guides: frame guides, Alt distances, agents

Status: design approved, not built.

## Why

People place ruler guides to line things up. Agents cannot read them, and every guide runs across
the whole canvas, so many guides crowd it.

## Behaviour

"Canvas guide" runs the full length, as today. "Frame guide" belongs to one frame.

- **Ownership**: a guide released inside a frame belongs to that frame (the topmost one under the
  pointer). Released anywhere else it is a canvas guide. Dragging a guide reassigns it by the same rule.
  Existing guides stay canvas guides.
- **Placing**: a guide dragged over a frame snaps to the edges and centre of the frame and of the
  elements in it, and shows what it caught. Alt drags freely.
- **Drawing**: a frame guide is drawn only inside its frame and moves with it. While it is dragged it
  runs the full length. The drag badge counts from the frame under the pointer.
- **Snapping**: a canvas guide snaps everything, as today. A frame guide snaps only what is moved,
  resized or drawn inside its frame, not other frames.
- **Frames**: moving a frame (to another page too) takes its guides. Duplicating a frame, page or
  canvas copies them. Deleting a frame removes them, and undo puts them back.
- **Resize**: a guide keeps its distance from the frame's top-left. One left outside the frame is not
  drawn and does not snap, and returns when the frame grows.
- **Rotation**: a guide released on a rotated frame is a canvas guide. A frame's guides are hidden
  while it is rotated.
- **Alt**: with a frame or element selected and Alt held, pointing at a guide shows the distance from
  the selection to it: from the nearest edge, or from both edges when the guide runs through the
  selection. A guide under the pointer wins over the frame or element behind it.
- **Agents** (MCP and the built-in Doop Agent): reading a canvas or a frame lists its ruler guides.
  A frame guide is given from the frame's top-left (design px), a canvas guide in canvas
  coordinates with its page. Reading one frame also lists the canvas guides that cross it, from
  its top-left and marked as canvas guides, so guides placed before this change are readable there. They are called ruler guides, to keep them apart from style guides.
  Agents see them whether or not anyone has rulers switched on.

## Not doing

Agents adding, moving or deleting guides. Guides in screenshots or exports. Guides that turn with a
rotated frame. Locking or colouring guides.

## Constraints

- Guides stay in `canvases.guides` (jsonb), written one at a time, within `MAX_GUIDES`.
- Frame-backed and actor-backed canvases behave the same.
- A guide is still view furniture: it does not count as a canvas or frame edit, or drop sign-off.

## Approaches

1. **A `frameId` on the guide, `at` counted from the frame's top-left** (chosen). Moving a frame
   writes nothing to guides, and agents get frame positions directly. Deleting and copying frames
   must carry the guides. A tab on the older build would draw a frame guide in the wrong place until
   it reloads.
2. **A `frameId` with `at` in canvas coordinates.** Older tabs draw it correctly, but every path that
   moves a frame has to rewrite its guides.
3. **Keep canvas guides and only draw them over frames.** No data change, but one line still repeats
   on every frame it crosses. Turned down in favour of ownership.

## Left to the builder

Field names in agent results, and where the shared "which guides show, and where" helper lives.
