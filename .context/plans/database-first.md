# Database first: what is left

Owner: kgoedecke.

Every change is stored before it is answered, a request reads Postgres, and the server loads no table at start
([the server rules](../TECHSTACK.md#server-rules-that-bite), [canvas-writes.md](../reference/canvas-writes.md)). What
stays in memory is the open canvases with what they use, cursors and presence, and short, bounded caches.

## Columns and tables to drop

An insert names every column in `schema.ts`, used or not, so dropping one breaks the server that still runs during a
deploy, and a rollback. It takes two releases: first out of `schema.ts`, with a migration that leaves the column in the
database, then `DROP COLUMN`. A column without a default needs one in the first step. A table goes the same way, since
the older server still reads it.

| Column or table                                            | Now                             |
| ---------------------------------------------------------- | ------------------------------- |
| `components.history`                                       | out of `schema.ts` since `0093` |
| the old billing columns of `workspaces` (listed in `0095`) | out of `schema.ts` since `0095` |
| the tables `feedback` and `memory_proposals`               | out of `schema.ts` since `0100` |
| `decisions.distilled_at`                                   | out of `schema.ts` since `0100` |

## Not planned here

A frame's HTML is stored 400 ms after an edit, so a crash can lose the last moment of work. It needs its own design,
because edits stream in.
