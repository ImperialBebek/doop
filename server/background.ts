import { env } from './env.ts'
import * as actions from './canvas/actions.ts'
import { fillActorComponentRows } from './canvas/actor/actorComponentRows.ts'
import { startLocalAgentExpiry } from './models/localAgentRuns.ts'
import { startScheduler } from './integrations/automations.ts'
import { startMcpTokenPrune } from './accounts/mcpTokens.ts'
import { extensions } from './extensions.ts'
import { startStallWatchdog } from './ops/stallWatchdog.ts'
import { startMemoryLog } from './ops/memoryLog.ts'
import { outsideOperation } from './db/writes/journal.ts'
import { db, dbPool } from './db/index.ts'
import { resealSecrets } from './db/secretBackfill.ts'
import { encryptionConfigured } from './ops/secretBox.ts'
import type * as persist from './db/persist.ts'

export function startBackfills(data: persist.Hydrated): void {
  /* comments anchored before element ids: stamped now, while serving, so a
     slow or failing row can never keep the server from coming up */
  if (data.legacyComments.length > 0) {
    outsideOperation('boot backfill: each frame is stamped and stored before its comments name the ids', () =>
      actions.backfillElementIds(data.legacyComments),
    )
      .then(({ stamped, lost, failed }) =>
        console.log(
          `[comments] element ids: ${stamped} comment(s) re-anchored, ${lost} lost their element, ${failed} left for the next boot`,
        ),
      )
      .catch((err: unknown) => console.error('[comments] element id backfill failed:', err))
  }
  /* Until this is through, a workspace's library list misses actor canvases that have no component rows yet. */
  if (env.DURABLE_ACTORS_CONTROL_PLANE_URL)
    fillActorComponentRows()
      .then(({ filled, failed }) => {
        if (filled || failed)
          console.log(`[canvas actors] components of ${filled} canvas(es) filed, ${failed} left for the next boot`)
      })
      .catch((err: unknown) => console.error('[canvas actors] filing components failed:', err))
  /* credentials stored before encryption (or under a rotated-out key) are
     sealed now; reads open either form, so serving need not wait for it */
  if (encryptionConfigured()) {
    resealSecrets(db)
      .then(({ resealed, failed }) => {
        if (resealed || failed)
          console.log(`[secrets] ${resealed} credential(s) sealed, ${failed} left for the next boot`)
      })
      .catch((err: unknown) => console.error('[secrets] reseal failed:', err))
  } else {
    console.warn('⟡ secrets           SECRETS_ENCRYPTION_KEYS unset — user credentials are stored unencrypted')
  }
}

export function startBackgroundJobs(sockets: () => number): void {
  /* from here on a blocked event loop is noticed from outside it (server/ops/stallWatchdog.ts) */
  startStallWatchdog()
  /* and what it holds against what it has loaded, and how busy it was, every few minutes (production) */
  startMemoryLog(env.MEMORY_LOG_MS, { pool: dbPool(), sockets })
  /* automations fire from here: one tick a minute over the due rows */
  startScheduler()
  actions.startFramePlayback()
  startLocalAgentExpiry()
  startMcpTokenPrune()
  for (const extension of extensions) extension.startWorker?.()
}
