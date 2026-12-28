# Skills

Behaviour notes, read on demand (not auto-imported). Each entry says how the feature works now: when a change
alters it, edit the entry in place rather than appending, and leave dates and PR numbers to git. Index of every
page: [INDEX.md](INDEX.md).

A skill is a named set of instructions a workspace, or a person for their personal canvases, writes once and reuses on
any of its canvases. Writing `/handle` in a request (`/brand-check tighten the hero`) gives the agent that does the work
that skill's instructions for the run. Agents are _who_ does the work, skills are _how_: any agent on the canvas's team
can be asked for any of its skills.

## The skill and its handle

- A skill (`shared/skills.ts`) is a `handle`, a one-line `description` and a markdown `body`, in the same `AgentScope`
  as custom agents. The shapes and limits are in `shared/api/skills.ts`: a handle is 2 to 32 lowercase letters, digits
  and hyphens starting with a letter, unique in its scope and fixed once created, because queued work may name it; a
  description is 1 to 120 characters on one plain line; a body is 20 to 8000 characters. A scope holds at most 50
  (`MAX_SKILLS`).
- `skillHandlesIn(text)` finds every `/handle` that starts the text or follows whitespace or `(`, and that ends at
  whitespace, the end of the text, or punctuation that itself ends there. So `/c/abc`, `/brand.html` and
  `https://x.com/brand` are never skills. These are candidates only: a handle the canvas's scope doesn't have stays as
  text and changes nothing.
- The handle is read from the text on the server when the run starts, instead of the composer sending skill ids. That
  way cards, comments and automations all get skills without a field of their own.
- Text only: a skill carries no files, scripts or assets. Skills are not shared between workspaces and keep no versions.
  An agent can't pick a skill by itself, and MCP has no tools for them.

## Storage and API

- Table `skills` (`server/workspaces/skills.ts`), `scope` keyed `ws:<id>` or `user:<id>` as in `custom_agents`, with a
  unique index on scope and handle. Every resident run reads them, so they are mirrored in memory at boot. A write goes
  to the database before the mirror, and one scope's writes run one at a time and check again there that the person may
  still make them. It copies the shape of `customAgents.ts` on purpose: two small modules read more plainly than one
  generic one.
- `skillsForCanvas(canvas)` gives the workspace's skills, or the owner's on a personal canvas. Deleting a workspace or
  an account deletes its skills.
- `/api/skills` (`server/workspaces/routes/skills.ts`): `GET`, `POST`, and `PATCH` and `DELETE` on `/:handle`, with
  `?workspace=<id>` for a workspace's skills, which any of its members may read and change (anyone else gets a 403), and
  without it for the signed-in person's own. A change is not broadcast; the menu reads the list again for each new `/`.
- `GET /api/canvases/:id/skills` (edit role) answers handles and descriptions, never a body, and `addIn`, the scope this
  viewer may add one to: a member's workspace, an owner's own on a personal canvas, else null.
- Who can use one: anyone whose words reach an agent on the canvas, link editors and Slack or Linear authors included,
  as they can already ask a custom agent. A commenter can't, since their agent mention is refused (403). A skill's text
  never goes to a canvas's viewers, neither with the canvas nor over the room.

## The run

- `requestedSkillsPrompt` (`server/agents/resident/prompts.ts`) scans the run's cards, its feedback and the task each
  follows up, and its comments with what came before them in their threads, so "make it bigger" after a `/brand-check`
  task keeps the skill. It also scans instructions a team wrote for the running agent (a custom agent's, or an edited
  built-in's), so a reviewer told to apply `/brand-check` does so on every run; the shipped briefs are never scanned.
- `skillsBlock` adds the first five the scope has (`MAX_SKILLS_PER_RUN`) as one more cached system block after the
  role's system prompt, on the API path and the harness path alike. The request keeps its `/handle`s, so the agent sees
  which part each is for. A skill is read when the run starts: one edited while work waits runs as edited, and one
  deleted meanwhile is ignored.
- A skill applies to the whole run. A run takes all of one payer's open cards, comments and follow-ups on the canvas, so
  a `/handle` on one of them reaches the others. That is accepted, because requests batched into one run are usually
  related and scoping a skill to one of them would mean labelling every block.
- An automation step's card includes earlier steps' summaries, so a summary that quotes a `/handle` applies it again.
  Repository import cards (`runRepoCards`) get no skills.

## Settings and the menu

- The Skills card (`src/components/Skills.tsx`) sits after the custom agents in Workspace → Agents and in Settings →
  Doop Agent. `?skill=new` opens its create form once the list has loaded, unless the scope is full, and the card then
  drops the parameter from the address so a reload or Back does not reopen the form.
- `useSkillMenu` (`src/components/SkillMenu.tsx`) is on every field whose text reaches a run: the composer, a new
  comment, a reply, an automation's agent step, Home's prompt box and an agent's Instructions. Typing `/` where a handle
  may start (`partialHandleAt`, the same rule as `skillHandlesIn`) lists the skills, and more letters narrow it to
  handles that contain them. With no match the menu closes, so Enter keeps doing what the field does. On a canvas with
  no skills, a bare `/` says where to add them.
- A field passes where its skills come from: `{ canvasId }` reads the canvas route, `{ scope }` reads `/api/skills`.
  Home uses the scope it will make the canvas in, and an agent's form the agent's own.
- The composer also has a Skills button that writes the `/` for people who don't know the key, and its menu ends with
  "New skill" where the viewer may add one. Only the composer offers that row, because its draft is kept per canvas in
  the store; leaving any of the other fields loses the text.
- Tests: `skills.fast.test.ts` (handles in text, the block, limits), `skills.server.test.ts` (the routes and their
  roles), `residentSkills.test.ts`, `skillMenu.test.tsx`, `skillsCard.test.tsx`, `agentInstructionsSkills.test.tsx`.
