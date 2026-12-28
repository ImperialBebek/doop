/**
 * Per-user feature flags (server/accounts/featureFlags.ts), by account email.
 *
 * Runs against the database this process is configured for: DATABASE_URL, or
 * the local PGlite under ./data when unset (stop `bun run dev` first: PGlite
 * takes one process at a time). A running server picks changes up within 30
 * seconds.
 *
 *   bun run flags list      [flag]
 *   bun run flags enable    <flag> <email>...
 *   bun run flags disable   <flag> <email>...
 *   bun run flags move-back <email>...
 *
 * canvas-actors: canvases these people make from now on (new ones and their
 * copies of any canvas) keep their frames in a canvas actor; it needs
 * DURABLE_ACTORS_CONTROL_PLANE_URL and DURABLE_ACTORS_API_KEY on the server. Canvases that already
 * exist never move. Turning the flag off moves nothing back.
 *
 * move-back turns canvas-actors off for these people and copies every canvas
 * they made on an actor back into the Postgres frames table, as the actor
 * holds it now (it needs the Durable Actors variables too). Stop the server first and
 * start it afterwards: a running one keeps writing those canvases to their
 * actors, and it reads where each canvas lives only at boot.
 */

import { actorCanvasesOf, moveCanvasToPostgres } from '../server/canvas/canvasMoves.ts'
import { initDb } from '../server/db/index.ts'
import { env } from '../server/env.ts'
import {
  CANVAS_ACTORS,
  FEATURE_FLAGS,
  featureFlags,
  isFeatureFlag,
  usersByEmail,
  type FeatureFlag,
} from '../server/accounts/featureFlags.ts'

/* the database pool would keep the process alive */
await main(process.argv.slice(2))
  .catch((error: unknown) => {
    console.error(error)
    process.exitCode = 1
  })
  .finally(() => process.exit())

async function main([command, flag, ...emails]: string[]) {
  if (command === 'list') {
    await initDb()
    for (const name of flag ? [parseFlag(flag)] : FEATURE_FLAGS) {
      const holders = await featureFlags.list(name)
      console.log(`${name}: ${holders.length ? holders.join(', ') : 'nobody'}`)
    }
    return
  }
  if (command === 'move-back') return moveBack([flag, ...emails].filter((email): email is string => !!email))
  if ((command !== 'enable' && command !== 'disable') || !flag || !emails.length) return usage()
  const name = parseFlag(flag)
  await initDb()
  const found =
    command === 'enable' ? await featureFlags.enable(name, emails) : await featureFlags.disable(name, emails)
  const missing = emails.filter((email) => !found.includes(email.trim().toLowerCase()))
  console.log(`${command}d ${name} for ${found.length ? found.join(', ') : 'nobody'}`)
  if (missing.length) {
    console.error(`no account for ${missing.join(', ')}`)
    process.exitCode = 1
  }
}

async function moveBack(emails: string[]) {
  if (!emails.length) return usage()
  if (env.DATABASE_URL && !env.DURABLE_ACTORS_CONTROL_PLANE_URL?.trim())
    throw new Error(
      'Set DURABLE_ACTORS_CONTROL_PLANE_URL to the runtime holding these canvases before moving them back.',
    )
  await initDb()
  /* first, so no canvas of theirs moves to an actor again */
  await featureFlags.disable(CANVAS_ACTORS, emails)
  const users = await usersByEmail(emails)
  for (const canvas of await actorCanvasesOf(users.map((user) => user.id))) {
    const moved = await moveCanvasToPostgres(canvas.id)
    console.log(
      `moved ${canvas.name} (${canvas.id}): ${moved.frames} frames, ${moved.components} components and its tokens`,
    )
  }
  console.log('Start the server again: it serves these canvases from Postgres from now on.')
}

function parseFlag(flag: string): FeatureFlag {
  if (isFeatureFlag(flag)) return flag
  console.error(`unknown flag "${flag}"; known: ${FEATURE_FLAGS.join(', ')}`)
  process.exit(1)
}

function usage() {
  console.error(
    'usage: bun run flags list [flag] | enable <flag> <email>... | disable <flag> <email>... | move-back <email>...',
  )
  process.exitCode = 1
}
