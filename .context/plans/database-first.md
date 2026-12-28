# Database first: the packages

Owner: kgoedecke. Read against `origin/main` at `93452b49`.

Postgres holds the truth: a change is stored before it is answered, and a request reads it from Postgres. The first
half is done, so what is left is about reading. A list in memory that is not read again shows a second server, or a
change made in the database, only after a restart, and a table loaded at start grows with every customer.

`accessWrite` and the held reads in `server/workspaces/accessReads.ts` show both halves. Every package follows them.

## Where it stands

### Read from memory: whole tables, loaded at start

`server/bootstrap.ts` loads these, and nothing reads them again until the next restart:

| What                                        | Where                                                                   | Package |
| ------------------------------------------- | ----------------------------------------------------------------------- | ------- |
| Workspaces and their members                | `records`, `members` in `server/workspaces/workspaces.ts`               | F       |
| Plan, seats and subscription of a workspace | the same `records`; billing's own decisions read the row                | A2      |
| Custom agents, changes to the built-in ones | `server/workspaces/customAgents.ts`                                     | G       |
| Skills                                      | `server/workspaces/skills.ts`                                           | G       |
| Webhooks                                    | `hooks` in `server/integrations/webhooks.ts`                            | G       |
| Instance settings (one row)                 | `server/accounts/instanceSettings.ts`                                   | G       |
| Backgrounds                                 | `catalog` in `server/assets/backgrounds.ts`                             | G       |
| Fonts                                       | `server/assets/fontLibrary.ts`; read on every frame write               | H       |
| Published library components                | `published` in `server/canvas/components/componentLibrary.ts`; the same | H       |

### Read from memory: one canvas, while it is in use

| What                           | Where                                 | Package |
| ------------------------------ | ------------------------------------- | ------- |
| Comments                       | `server/canvas/actions/commentLog.ts` | B       |
| Decisions and memory proposals | `server/canvas/actions/memory.ts`     | B       |
| Agent tasks and feedback       | `server/canvas/actions/taskLog.ts`    | C       |

### Belongs in memory

- The open document: a canvas's row, its frames' fields, pages, components, tokens and style guides. The renderer reads
  them for every frame it draws.
- Cursors, presence, running streams, rooms, rate limits and upload tickets.
- Short, bounded caches: a person's access and a workspace's folders (10 s), feature flags (read again every 30 s).

### Done

- **A.** Billing changes are stored before they are answered.
- **D.** So are comments, decisions, tasks, feedback, tokens, style guides, library listings and the canvas row: they
  go to Postgres with the operation that made them ([canvas-writes.md](../reference/canvas-writes.md)).
- **E.** Folders and groups are read from Postgres.

## Rules for every package

1. **Store, then tell.** The row is written before the answer, the room broadcast and any event. When the write
   fails, nothing changed: REST answers 503 with "Couldn't save that change. Try again.", and an agent's tool call
   returns the same words as its error. `mustSave` (`server/db/writes/notSaved.ts`) does this; don't add a second way.
2. **No copy of a table in memory.** A read asks Postgres. A cache needs a measured reason, a limit and a short life
   (`accessReads.ts` keeps a person's access for 10 s).
3. **One change, one transaction.** Rows that belong together go in one `db.transaction`.
4. **The write comes last in its operation.** The journal undoes memory, not a stored row, so nothing that can throw
   follows it.
5. **Rooms hear changes in the order they were stored.** Two edits of one comment must not arrive swapped.
6. **Races are settled by the database.** "Take this card if nobody has it" is one `UPDATE … WHERE`, not a read and
   then a write.

## Every pull request

- One package, or a part of it that works alone. No behaviour change besides the rules above.
- A test that makes the write fail and checks the answer, the room and the row. `server.sql()` can add a constraint
  that refuses it (`alter table … add constraint … check (false) not valid`).
- "Survives a restart" tests of the package become a look at the row with `server.sql()`. Tests of loading a list
  into memory and dropping it go with the code they test.
- The matching `reference/` page describes the new way.
- All checks green, `addons / combined` included: the add-ons may use what the package changes.

## Packages

### A2. What a workspace pays for (medium)

- **Problem:** the plan is columns on the workspace's row, and everything but billing itself reads the copy in memory.
  Only the last subscription is kept, and a plan without Stripe has no place.
- **Do, first:** move billing out of `workspaces.ts` into a module of its own that reads the plan from Postgres.
  `isActive` and `planFor` become async. A frame write that asks for a library component cannot wait: the plan is held
  with the workspace's folders there.
- **Do, then:** three tables. `stripe_customers` and `stripe_subscriptions` copy what Stripe says, a row for each of its
  objects. `workspace_subscriptions` says which plan a workspace has; its link to a Stripe subscription is optional, so
  a plan can be given by hand. A migration copies the columns, which stay for one release.
- **Self-hosting:** without a Stripe key every workspace is active and nothing has to be set up.
- **Tests:** `billing.server.test.ts`, `planLimits`, `libraryPlan`, and the migration on a filled database.

### B. Comments and design memory (medium)

- **Problem:** `commentLog.ts` and `memory.ts` hold a canvas's comments, decisions and proposals while it is in use.
- **Do:** read and write them in Postgres and delete the lists, their loading and their eviction. `work.ts` (what the
  resident agent picks up next) becomes async here.
- **Files:** `server/canvas/actions/commentLog.ts`, `comments.ts`, `annotations.ts`, `memory.ts`, `work.ts`,
  `server/realtime/join.ts`, `server/agents/mcp/tools/collaboration.ts`, the comment and decision parts of
  `server/db/persist.ts`.
- **Tests:** `canvasCommentsRoute`, `commentsOnDemand`, `decisions.browser`.

### C. Agent tasks and feedback (large)

- **Problem:** the same for `taskLog.ts`, and claims are settled in memory.
- **Do:** as in B. Claiming a card or a reply is one `UPDATE … WHERE`. `resumeUntil` (`tasks.ts`) is keyed by the task
  object today and needs the task's id.
- **Watch:** `set_status` runs often. Measure a tool call before and after.
- **Files:** `server/canvas/actions/taskLog.ts`, `tasks.ts`, `cards.ts`, `feedback.ts`, `work.ts`, `server/agents/resident.ts`,
  `server/agents/mcp/feedback.ts`, `server/canvas/routes/cards.ts`, `server/realtime/join.ts`, the task part of `persist.ts`.
- **Tests:** `tasksOnDemand`.

### F. Workspaces, members and invites (large)

- **Problem:** access reads `workspace_members` from Postgres, the workspace pages, the seat count and everything else
  read memory, so there are two answers to the same question.
- **Do:** queries in place of the two maps, and `hydrateWorkspaces` goes. The getters become async (`getWorkspace`,
  `hasRole`, `workspaceMemberIds`, `isWorkspaceMember`, `frameStatusesOf` and the rest), so the files that call them
  change with it.
- **Parts:** members first, then the workspace's own fields: each works alone.
- **Watch:** callers that ask in a loop get one query for the whole list.
- **Also:** deleting a workspace removes its fonts, agents, skills and folders outside its transaction.
- **Tests:** `workspaces`, `instanceSettings`.

### G. The small lists (small, one pull request each)

- **Problem:** custom agents, skills, webhooks, instance settings and backgrounds are loaded whole at start.
- **Do:** a query by scope, canvas or id where they are asked for. Their writes are stored first already.
- **Watch:** agents and skills are read on every comment, card and resident run, so measure one before and after.
- **Tests:** the server test of each.

### H. Fonts and library components (medium)

- **Problem:** the same, but a frame write reads them midway, where it cannot wait.
- **Do:** hold what a canvas's workspace has with the canvas, read when it opens and again after a change, as its
  folders are (`loadWorkspaceFolders`). A canvas outside a workspace uses its owner's own fonts (`fontsForCanvas`):
  hold those the same way.
- **Tests:** `workspaceLibrary`, `libraryPlan`, the font tests, and one for the fonts of a personal canvas.

## Order

| Wave | Packages | Why then                                                           |
| ---- | -------- | ------------------------------------------------------------------ |
| 1    | A2       | it takes billing out of `workspaces.ts`, which F then changes      |
| 2    | F, B     | the most read and the most changed; both touch `join.ts`           |
| 3    | C, G     | C after B (both change `work.ts` and `join.ts`)                    |
| 4    | H        | needs the held reads of A2, and members and workspaces read from F |

## Queries in one place

A canvas's design is behind one interface already (`CanvasBackend` in `server/canvas/canvasBackend.ts`). Everywhere else
some 60 server files import `server/db/index.ts` and write their own queries, so nothing says who may change a table.

- **Do:** each area gets one module for its rows, the only one there that imports `db`. The rest of the area, and
  other areas, call its functions.
- **Held by lint:** `boundaries/server-areas` reports any other import of `db`. The files that do it today are listed
  as exceptions, and the list only shrinks, as `POINTING_UP` does.
- **Parts:** the rule with its list first, then one area per pull request. A package above that rewrites an area's
  reads does this on the way, so no file is changed twice.

## Not in these packages

- **Design edits.** A frame's HTML is stored 400 ms after an edit, so a crash can lose the last moment of work.
  It needs its own design, because edits stream in.
