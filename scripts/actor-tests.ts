import { globSync, readFileSync } from 'node:fs'
import path from 'node:path'

/* Which test files `bun run test:actors` runs when none is named: every one that names a
   DURABLE_ACTORS_* setting. A test that needs the local actor runtime skips itself without one,
   and the gate it does that with (`process.env.DURABLE_ACTORS_CONTROL_PLANE_URL`) is what puts its
   file here, so no list or file name has to be kept in step with it. A file that names a setting
   for another reason (to blank it, say) runs here too, which costs its time and nothing else. */

/** What every setting of the runtime starts with. */
export const ACTOR_SETTING = 'DURABLE_ACTORS_'

/** The test files under `root` that name a setting of the actor runtime, relative to it. A gate
 *  in a helper would leave the files that import it out unseen, so a helper that names one is
 *  refused. */
export function actorTestFiles(root: string): string[] {
  const naming = globSync('{tests,addons/tests}/**/*.{ts,tsx}', { cwd: root })
    .filter((file) => readFileSync(path.join(root, file), 'utf8').includes(ACTOR_SETTING))
    // Windows answers with backslashes
    .map((file) => file.replaceAll(path.sep, '/'))
    .sort()
  const helpers = naming.filter((file) => !/\.test\.tsx?$/.test(file))
  if (helpers.length > 0)
    throw new Error(
      `${helpers.join(', ')} names a ${ACTOR_SETTING}* setting and is not a test file. \`bun run test:actors\` finds the ` +
        'tests that need the actor runtime by that name in the test file itself, so read the setting there.',
    )
  return naming
}
