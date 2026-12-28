# Database first: the packages

Owner: kgoedecke. Read against `origin/main` at `39558b10`. A is merged, E is in progress.

Today many changes go to memory first and to Postgres afterwards, in the background. The server can answer "saved"
before anything is stored, and a write that fails for good is only logged: the change is gone at the next restart.
Six packages turn that around. Postgres holds the truth, a change is stored before it is answered, and requests read
it from Postgres.

`accessWrite` (`server/workspaces/accessReads.ts`) already works this way for who may open what. Every package follows it.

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
- The matching `reference/` page describes the new way. `queueRowWrite` loses the package's callers.
- All checks green, `addons / combined` included: the add-ons may use what the package changes.

## Overlap with work in progress

Two branches that are not merged change the same code (read on 2026-12-25):

- `kgoedecke/rows-before-answer` stores the rows of every operation with its commit, before the answer: comments,
  decisions, tasks, feedback, tokens, guidelines, library listings, activity and the canvas row. That is all of D and
  the first rule for B and C. The lists in memory stay, so B and C are then only about reading from Postgres. If that
  branch is not merged, B, C and D stand as written.
- `kgoedecke/api-contract` rewrites the routes in `workspaces/routes/folders.ts` and `workspaces/workspaces.ts`. E changes the
  first as little as it can; F waits for the branch.

## Packages

### A. Billing, and the shared pattern (small) - done

- **Problem:** `setSeatsBought` and `setCustomer` (`server/workspaces/workspaces.ts`) change memory and send one write that nobody
  awaits or retries. A lost seat count comes back wrong after a restart. A lost customer id makes the next checkout
  create a second Stripe customer. A refused seat change sends two writes with no order between them.
- **Do:** await both writes, in order. The checkout, seats, sync and portal routes, `applySubscriptionNow` and the
  Stripe webhook read the workspace's billing fields from Postgres; the "is this event older" check and the update run
  on the locked row. `ensureCustomer` passes Stripe an idempotency key made from the workspace id, the email and the
  name: Stripe refuses a key that comes back with other details, so the id alone would block a checkout after a rename.
- **Also:** turn `AccessNotSaved` and its error handler into a general "not saved" error and helper that the other
  packages use. Access keeps its own code in the answer.
- **Files:** `server/workspaces/workspaces.ts` (billing part), `server/workspaces/billing.ts`, `server/workspaces/accessReads.ts`,
  `server/http/middleware/errors.ts`, the MCP and resident tool error paths.
- **Tests:** `billing.server.test.ts`.

### B. Comments and design memory (medium)

- **Problem:** `commentLog.ts` and `memory.ts` hold a canvas's comments, decisions and proposals while it is open.
  Their saves are given up on after four tries.
- **Do:** read and write them in Postgres and delete the lists, their loading and their eviction. `work.ts` (what the
  resident agent picks up next) becomes async here.
- **Files:** `server/canvas/actions/commentLog.ts`, `comments.ts`, `annotations.ts`, `memory.ts`, `work.ts`,
  `server/realtime/join.ts`, `server/agents/mcp/tools/collaboration.ts`, the comment and decision parts of
  `server/db/persist.ts`.
- **Tests:** `canvasCommentsRoute`, `commentsOnDemand`, `decisions.browser`.

### C. Agent tasks and feedback (large)

- **Problem:** the same for `taskLog.ts`: a board card or a reply to an agent can be lost, and claims are settled in
  memory.
- **Do:** as in B. Claiming a card or a reply is one `UPDATE … WHERE`. `resumeUntil` (`tasks.ts`) is keyed by the task
  object today and needs the task's id.
- **Watch:** `set_status` runs often. Measure a tool call before and after.
- **Files:** `server/canvas/actions/taskLog.ts`, `tasks.ts`, `cards.ts`, `feedback.ts`, `work.ts`, `server/agents/resident.ts`,
  `server/agents/mcp/feedback.ts`, `server/canvas/routes/cards.ts`, `server/realtime/join.ts`, the task part of `persist.ts`.
- **Tests:** `tasksOnDemand`.

### D. Tokens, style guides, library listings and the canvas row (medium)

- **Problem:** the same background saves, for parts of the canvas itself.
- **Do:** store before answering. These stay in memory while the canvas is open: the renderer reads them for every
  frame it draws, in some 25 files. They are part of the open document, as its frames are.
- **Watch:** a token rename rewrites frames too, inside a canvas write (`reference/canvas-writes.md`). A canvas kept in
  an actor stores its tokens there and does not change.
- **Files:** `server/canvas/actions/tokens.ts`, `guidelines.ts`, `server/canvas/components/componentLibrary.ts`, `server/canvas/canvasWrites.ts`, `server/canvas/store.ts`, the matching
  parts of `persist.ts`.
- **Tests:** `designTokens`, `guides`, `community`.

### E. Folders and groups (medium)

- **Problem:** `folders.ts` loads every folder, group and grant at start. Access is read from Postgres already, so there
  are two answers to the same question.
- **Do:** replace the five maps with queries and delete `hydrateFolders`. Renames are stored before they answer.
- **Files:** `server/workspaces/folders.ts`, `server/workspaces/routes/folders.ts`, `server/canvas/canvasPlacement.ts`, `server/agents/mcp/tools/folders.ts`,
  `server/agents/mcp/tools/canvases.ts`, `server/bootstrap.ts`.
- **Tests:** `folders`.

### F. Workspaces, members and invites (large)

- **Problem:** as in E, for `workspaces.ts`.
- **Do:** as in E. The getters become async (`getWorkspace`, `hasRole`, `workspaceMemberIds`, `planFor`,
  `frameStatusesOf` and the rest), so about 20 files that call them change with it.
- **Watch:** callers that ask in a loop get one query for the whole list.
- **Files:** `server/workspaces/workspaces.ts` and the callers of its getters.
- **Tests:** `workspaces`, `instanceSettings`.

## Order

| Wave | Packages | Starts when                                                                   |
| ---- | -------- | ----------------------------------------------------------------------------- |
| 1    | A        | done                                                                          |
| 2    | E        | now                                                                           |
| 3    | B        | `rows-before-answer` is merged or dropped; D too, if it is dropped            |
| 4    | C, F     | C after B (both change `work.ts` and `join.ts`), F after E and `api-contract` |

`persist.ts` is touched by B, C and D, each in its own part.

## Not in these packages

- **Design edits.** A frame's HTML is still stored 400 ms after an edit, so a crash can lose the last moment of work.
  It needs its own design, because edits stream in.
- **What belongs in memory:** open canvases, cursors, presence and running streams.
- **Other lists loaded at start:** webhooks, skills, custom agents, fonts, library components, instance settings. The
  same treatment fits them once E and F have shown the way.
