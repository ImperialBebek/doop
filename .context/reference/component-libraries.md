# Workspace component libraries

Behaviour notes, read on demand (not auto-imported). Each entry says how the feature works now: when a change
alters it, edit the entry in place rather than appending, and leave dates and PR numbers to git. Index of every
page: [INDEX.md](INDEX.md).

A workspace publishes components once and every canvas in it can use them, by hand or through an
agent. On a canvas that cannot have a library, the same spot in the Components panel says how to
get one, which on the hosted product is the Pro plan (plan id `team`).

This sits on top of [component-model.md](component-model.md) and changes nothing about how a frame holds an
instance. The older linked copy between any two canvases a person can read (`import_component`
from a canvas that is not a library, "Import from another canvas" in the panel) is separate and free.

## The model

**A library is a workspace canvas that has published.** The team keeps its mains on a canvas they
already know how to edit; there is no second editor.

- `library_components` (migration `0053_library_components`, read with the canvas and
  gone from memory with it, `server/db/publication.ts`): one snapshot per published component, keyed `canvasId` + `id`,
  holding name, description, template, css, rawCss, head, props, slots, code, `nested` (which
  other library each nested component came from), a `rev`,
  `publishedAt`, `publishedBy`. `rev` is the publication's version: the library canvas's revision
  when taken, raised past the previous publication's when a change left that revision alone (a
  description, the code mapping), since consumers tell an update by a higher `rev`. A canvas is a library while it has
  rows; it serves whichever workspace it is in (read from the canvas, not stored), so moving it
  moves its library and taking it out of a workspace withdraws it.
- **Publishing is an explicit step and stores a snapshot.** Consumers read the snapshot, never the
  live definition, so work in progress on the library canvas reaches nobody. It is a snapshot rather
  than a pointer to a revision because a definition keeps only its last 20 revisions.
- Publishing takes all of the canvas's own components or a named selection, each with what it is
  built from. A published component the canvas no longer has stops being offered at the next
  publish. Components linked from another library are not re-published from here.
- Withdrawing (`unpublish`, or deleting the canvas) deletes snapshot rows only. Canvases using a
  component keep their definition and every instance.

### Who a library serves

- `librariesForCanvas(canvas)` is every other canvas of `canvas.workspaceId` with snapshots that `serves` this one, and
  empty unless the workspace is active. It goes by the canvas, like fonts, so a guest editing a
  workspace canvas has its library without being a workspace member.
- A library in a private folder (top-level `access` `none`) serves only the canvases under that folder, and the
  Libraries pane lists it to the people who can open it.
- `serves` is asked in the middle of a frame write, which cannot wait for Postgres, so a workspace's folders and plan
  are read with a canvas's content, and its frame statuses with them (`server/canvas/heldWorkspaces.ts`, through
  `store.content.keepPerCanvas`). They are read again by the next opening once 10 s have passed or a change of access, billing
  or statuses was stored. A library whose folder was not read serves nobody.
- Opening a canvas has its workspace's libraries and the canvases its linked components come from in memory
  (`contentReachOf`). Which canvases are its libraries is asked of Postgres
  (`openWorkspaceLibraries`), the ones not in memory are read, and each stays while a canvas reaching into it is in use.

### Using one

The rules are in `shared/libraryCommands.ts`, which a canvas actor runs too.

- Taking a component up (`adoptIn`) adds a **linked definition with no main** to the canvas
  (`linkedDef`): the snapshot's fields, the library's component id, the publication's `rev` as its own and
  `source: { canvasId, componentId, rev, library: true }`. Ids are kept, so nested `<doop-use>`
  by id and the scoped CSS work as published. No frame is written.
- What it is built from comes
  along, from its own library or from another library of the workspace (a Plan card published
  around the design system's Button), found through the source the publication recorded for
  it (`nested`, migration `0055_library_nested_sources`), never by id alone, since copied canvases
  share ids.
- A name already taken here gets a "(library)" suffix. An id that is the canvas's own
  component (a copied canvas shares ids) is refused before anything is written, as is one component too many for the
  canvas; in a frame write that refusal is an `unknown_component` issue instead, and the write goes on.
- **Resolve on write.** `prepareFrameHtml` and `prepareChunk` pass `contextFor` a
  `LibraryAdoption`, so a `<doop-use>` (or a pasted instance marker) naming something the canvas
  lacks is looked up in its libraries and adopted in the same write. A local component always
  wins the name. Two libraries publishing the name is the issue `library_ambiguous`, settled by
  `import_component` with the library's canvas id. Reads (`get_frame`, previews) never adopt.
- `actions.announceAdopted` then tells the room and carries **tokens**: those the component's
  markup and CSS name (alias chains included) that the canvas lacks are created with the
  library's values and themes; a token of the same name here is left alone. After a frame write this is a command of
  its own, run once the write has landed.
- A linked definition is read-only here: `update_component` (and so rename and restoring a version) is
  refused with the library canvas's id, and a main for it pasted into a frame here becomes an
  instance (`prepareMains`) instead of claiming the definition. Instances take props and overrides as usual, and
  deleting the component here is the ordinary soft delete.

### Deleted components

- A library's publication holds the components it can publish and the deleted ones those
  are built from (`publication` in `componentLibrary.ts`), so a published Card that nests a deleted Button
  still brings its Button. Such a snapshot is a dependency only: `librariesForCanvas` does not offer it,
  a canvas adopting it gets it already deleted, and it leaves the publication once nothing in use is built
  from it.
- On the consuming side a locally deleted link is frozen: a pull (`sync_component` and
  update everywhere) and a copy import's sync skip it, so its template, CSS and
  revision stay as they were while the component built from it moves on.
- A copy import (`import_component`
  from a canvas that is not a workspace library) brings the deleted components its target is built from
  the same way: copied as they stand, still deleted, with no main.

## Updates

- Never pushed by publishing: a publish changes no other canvas. `originOf(canvas, def)` finds the
  snapshot a link follows; a newer `rev` there is `library_update_available` in the catalog and an
  entry in `GET /api/canvases/:id/library`. A publication is pushed only by the explicit
  [update everywhere](#update-everywhere).
- `sync_component` on a library link (`pullLinked`) checks the snapshot's whole closure first (an id
  this canvas has as its own component, or no room for what is new, refuses the pull with nothing
  written), then walks it: new
  dependencies are adopted, older links get the snapshot as a new local revision (`relinked`),
  tokens the update starts naming are carried, and
  the instances follow in the background like any changed main
  ([A changed main](component-model.md#a-changed-main)), so
  approved frames keep their sign-off. It is not plan-gated beyond the library still serving
  the canvas.
- A publish or a withdrawal sends `{ type: 'library' }` to every open room of the workspace, the library's own
  included (`actions.broadcastLibrary`); the panel reads its library again. A canvas nobody has open reads its
  libraries when it opens.

### Update everywhere

One action from the library's side pulls its latest publication into every canvas of the workspace
that uses it (`updateLibraryConsumers` in `server/canvas/components/libraryUpdates.ts`). It is a separate request,
never a side effect of publishing, and it applies what is published, not work in progress.

- Which canvases use a library (`libraryConsumers`) is asked of every canvas of its workspace, listed from Postgres
  and loaded (`workspaceCanvases`). For each one that is behind it runs the same
  pull as `sync_component`, attributed to whoever asked. So on each canvas it is an ordinary component update:
  approved frames keep their sign-off and the room is told. Each canvas gets one activity line naming the library, and
  the library canvas one of its own.
- Each consumer is
  loaded and held while it is worked on, one canvas at a time, so a workspace of many canvases is never all in memory.
  Each pull is an operation of its own (`pull-library`), stored before the next begins, and the walk waits for that
  canvas's propagation queue.
- It changes only canvases the acting account may edit (`canvasRole`): the signed-in person over
  REST, the connecting account over MCP, and for the resident agent the person who asked for the
  run (a run nobody asked for, such as an automation, changes no other canvas). The others are skipped and
  listed in the report, without id or name when the account cannot open them. It needs the same
  entitlement and the same [right to publish](#who-may-publish) as publishing, and a canvas that has published nothing
  is refused.
- A pull refused on one canvas (such as an id clash) is reported for that canvas and
  the rest go on. When a canvas's step runs out of work budget or is not stored, the walk stops: once any pull was
  committed the report says how far it got, before that the call fails.
- The report: `library`, `canvases` (`canvas_id`, `canvas_name`, `updated` component names, `frames_changed`,
  `approvals_withdrawn`, which is always 0) and `skipped` (`reason` `no_edit_access`, `failed` or `not_reached`, with a
  `message`).

## Entitlement

One rule, `libraryBlock(canvas)`: a library needs a canvas in a workspace that is active. With
billing off every workspace is active, so the feature is free on a self-hosted server. Publishing, updating everywhere
and taking a component up check it (`requireLibraryPlan` → `LibraryPlanError`); REST answers 402
with `workspace_plan_required` (and the workspace id) or `library_needs_workspace`; agents get a
sentence to relay to the person. Nothing about plans is added to `get_canvas`.

### Who may publish

A workspace sets who publishes to its library: everyone who can edit the library canvas (the
default) or its owner and admins only. It is
`workspaces.library_publish` (migration `0054_library_publish_policy`; null is everyone, `admins`
restricts), `libraryPublish` on `WorkspaceSummary`, changed by an admin through
`PATCH /api/workspaces/:id { libraryPublish }` from the Workspace page's General pane.

- One gate, `requireLibraryPublisher` in `server/canvas/components/componentActions.ts`, called by
  `publishToLibrary`, `unpublishFromLibrary` and `updateLibraryConsumers`, which is everything REST, MCP and the
  resident agent publish, withdraw or push through. They take the acting account's id: `req.user.id` on REST,
  the connecting account on MCP, the run's requester for the resident agent (`ToolContext.userId`).
  An agent publishes as the person it works for; a resident run nobody requested (an automation)
  has no account and publishes only where everyone may.
- The refusal is a `LibraryPublisherError`: HTTP 403 with the sentence as `error` and
  `code: 'library_publish_restricted'`, and the same sentence as the tool's error for an agent to
  relay.
- Only publishing, withdrawing and update everywhere are restricted. Using a library, pulling updates into one canvas
  and editing the library canvas's components are not; a member's edits there wait for an admin to
  publish them.
- `GET /api/canvases/:id/library` adds `canPublish` (the setting applied to the viewer; true on a
  canvas in no workspace). Where it is false the panel offers no publishing: no "unpublished
  changes" notice and no dot for it, no first-publish button, no "Publish to library…" in a
  component's menu, no Update everywhere.

## Agents and REST

- **Agents** (`server/agents/componentTools.ts`, so MCP and the resident agent alike): `get_canvas` lists
  `workspaceLibraries` (what is published and not yet used here, each with its signature and a
  ready `<doop-use>`),
  `list_components` adds `workspace_libraries` and marks linked components with `library`, and
  `import_component` and `sync_component` understand library links (`sync_component` without a
  component pulls every update waiting on the canvas). Guide text is in `COMPONENTS`.
- `publish_library` publishes
  (`components`) or withdraws (`unpublish`); its result's `used_by` lists the canvases
  using the library and what each still has to pull, limited to canvases the account can open.
  `update_library_everywhere` is the update-everywhere action: its description tells an agent to use
  it only when the human asks for the change on every canvas, and to ask the human before running it. For it
  `ToolContext` carries `canEdit` beside `canRead`.
- **REST**: `GET /api/canvases/:id/library` (status, changes, waiting updates; for a library canvas also `behind`, the
  canvases on an older publication among those the viewer can open; `?summary` leaves out what the tab's dot does not
  need),
  `POST /api/canvases/:id/library/publish`, `DELETE /api/canvases/:id/library`,
  `POST /api/canvases/:id/library/update-consumers` (edit role on the library
  canvas; answers with the report),
  `GET /api/canvases/:id/component-libraries` (libraries first, flagged `library`),
  `GET …/components/:componentId/preview?library=<canvas>` (a snapshot's preview),
  `GET /api/workspaces/:id/libraries` (members only, and only the libraries they can open; `behind` is how many of
  `usedBy` are on an older publication). The answer is read from Postgres and loads no canvas
  (`librariesOfWorkspace` in `server/canvas/components/workspaceLibraries.ts`): what is published from
  `library_components`, who uses it from the `source` of the `components` rows, which an actor canvas has too
  ([canvas-actors.md](canvas-actors.md), Content in the actor). `usedBy` counts every canvas with a component linked to the library,
  a deleted one included; `behind` only canvases the library serves, by links still in use.

## Editor

`src/components/LibrarySection.tsx` and `src/lib/library.ts`, mounted in `ComponentsPanel.tsx`.

- **A section per library** with previews, where a click adds the component
  and places an instance, and a card dragged onto a frame or the paper is taken up on the drop and
  lands where one of the canvas's own would (`dropLibraryComponent` in `src/lib/components.ts`,
  payload `LIBRARY_COMPONENT_DRAG_TYPE`; a drag let go elsewhere, or over a locked frame, adds
  nothing).
- **What waits is said first** (`LibraryNotices`, at the top of the tab): unpublished changes with Publish changes, and
  waiting updates with Update all, and the Components tab wears a dot for either (`libraryAttention`). A library with
  everything published and canvases behind says "N canvases are
  on an older version" in the same notice area, with Update everywhere
  (`LibraryUpdateEverywhere.tsx`): a confirmation, then a notice with what was updated
  and skipped. The tab's dot does not count this.
- **Publishing** opens a checklist
  dialog (and Stop sharing); a canvas that has not published yet has a quiet first-publish button
  under its components; "Publish to library…" is in a
  component's menu.
- **A linked component** wears the book glyph, has no Rename, and "Open its
  library" in place of "Go to main".
- **Workspace page**: a Libraries pane beside Fonts (`WorkspaceLibraries.tsx`, every member):
  each library canvas with its component count, how many canvases use it, how many of those are
  on an older version and when it last published, a button to open it and, while any are behind,
  the same Update everywhere.
- **Events**: `library_upsell_shown` / `_clicked` / `_dismissed` from the browser, `paywall_shown`
  from `UpgradeModal`, and through `captureFeature` with `via`: `library_published`,
  `library_component_used`, `library_update_pulled`, `library_updated_everywhere`.

### Opening a library

A library canvas opened by a link naming no page, frame or element lands
on the page its components are on, not the first page. The server decides which
(`landingPageOf` in `server/canvas/components/componentLibrary.ts` and `libraryLandingPageId` in `shared/pages.ts`,
from frame metadata, so no frame HTML is
loaded): the page holding the most published components' main frames, a tie going to the page
named "Components", then to page order. It rides on the canvas the GET and the room's `init`
hand out as `landingPageId`, never stored, so the editor opens on that page in its first paint
(`openingPageId` in `shared/pages.ts`).

It is unset for a canvas that has published
nothing, or whose published components have no main on a page, and such a canvas opens on its
first page. It applies when
the canvas is opened only: a page the person switches to, or a `page` / `frame` link, wins, and
on a library the first page's URL carries `?page=` since a bare link opens the components. The
value is read at join, so a canvas that starts or stops being a library while open keeps its
old default until it is opened again.

### Where a canvas cannot have one

Where the library section would be, a canvas that cannot have one shows a
dismissible card ("Reuse components across canvases"). Its link, and "Publish to library…" on
such a canvas, start `LibraryUpgradeFlow`: the workspace's plan when that is what is missing
(`UpgradeModal` with the reason), else a workspace to move the canvas into, created on the spot
for someone with none and leading to its plan when it needs one (and back afterwards, see
[After checkout](#after-checkout)). With billing off the card
only talks about moving the canvas into a workspace. Dismissal is per browser
(`doop:library-upsell`); the card returns once for a canvas with five components.

## After checkout

Stripe Checkout leaves the app and returns to the workspace page
(`/w/<id>?checkout=success`, see [accounts-and-billing.md](accounts-and-billing.md)). The library
flow picks up from there with a note kept in the browser (`src/lib/libraryResume.ts`,
`localStorage` key `doop:library-resume`); the server and the checkout URLs know nothing of it, so
there is no return address for anyone to tamper with.

1. `LibraryUpgradeFlow` passes `UpgradeModal` an `onCheckout` that writes the note just before
   the browser goes to Stripe: the canvas, the workspace being paid for, and the component when
   they started from one component's "Publish to library…".
2. On `checkout=success` the workspace page syncs billing. When the plan is live and
   the note is for this workspace, `confirmLibraryResume` marks it `paid` and the page navigates
   to `/c/<canvas>` (the id is checked for shape and the path goes through `safeRelativeTarget`).
   `checkout=canceled` deletes the note.
3. `useCanvasVisit` opens the Components tab when a note names its canvas. `useLibraryResume` in
   `ComponentsPanel` decides with `resumeStep` once the library status is known: open
   `PublishLibraryDialog` (with `only`) when the canvas is in that workspace, entitled and the
   viewer may publish; move the canvas into the workspace first when it is in none and the note
   is `paid`; leave the note while the workspace's plan is not live yet; drop it when the canvas
   sits in another workspace, or the viewer cannot edit or may not publish.

The note is removed from storage before anything is done with it, so it acts once. It lasts 30
minutes (`RESUME_TTL_MS`), a note of another shape reads as none, and the furthest it goes is an
open dialog: publishing is still the person's click. Only a `paid` note moves a canvas, so
pressing Back out of Stripe moves nothing. It is per browser, so a checkout finished in another
browser or device does not resume.

## Limits

- A snapshot's preview renders nested components from the library canvas's live definitions.
- There is no workspace-wide token library: tokens are copied with the components that
  name them.
- The publish setting is per workspace, not per library canvas, and has two values; there is no
  list of named publishers.

## Tests

`libraryPlan.server.test.ts` (billing on: a personal canvas, a live plan, a lapsed one and its return),
`workspaceLibrary.server.test.ts` (the real server: publish, resolve on write, tokens, updates, access,
the 402, the publish setting and its 403), `libraryUpdateEverywhere.server.test.ts` (the real server
after a restart: who is behind, canvases loaded to be updated, a
caller who may not edit), `actorComponentRows.test.ts` (the workspace's list over both kinds of canvas), `libraryDeletedComponents.server.test.ts` (deleted dependencies),
`libraryTools.test.ts` (the agent tools over MCP; the publish setting
with the role lookup mocked), `librarySection.test.tsx` (the panel, the card, its drag payload,
the publish dialog, the update-everywhere notice, and no publishing where `canPublish` is false),
`workspaceLibraries.test.tsx` (the Workspace page's pane), `libraryDrop.test.ts` (a library card's
drop: import, then place), `libraryResume.test.ts` (the note's expiry and shape, the way back from
the workspace page, and `resumeStep`). The Stripe round trip itself is not run by any test.
