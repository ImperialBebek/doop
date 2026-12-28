import { env } from './env.ts'
import { resumeActorCleanups } from './canvas/actor/actorBackend.ts'
import { hydrateLibraries } from './canvas/components/componentLibrary.ts'
import { store } from './canvas/store.ts'
import * as actions from './canvas/actions.ts'
import * as webhooks from './integrations/webhooks.ts'
import { hydrateFonts } from './assets/fonts.ts'
import { initAuth, syncAdmins } from './accounts/auth.ts'
import { hydrateInstanceSettings } from './accounts/instanceSettings.ts'
import * as workspaces from './workspaces/workspaces.ts'
import * as billing from './workspaces/billing.ts'
import { initDb } from './db/index.ts'
import * as persist from './db/persist.ts'
import * as backgrounds from './assets/backgrounds.ts'
import { seed } from './canvas/seed.ts'
import { serverTierInfo } from './models/agentModel.ts'
import { serverImageGenEnabled } from './agents/imageGen.ts'
import { hydrateCustomAgents } from './workspaces/customAgents.ts'
import { hydrateSkills } from './workspaces/skills.ts'
import { featureFlags } from './accounts/featureFlags.ts'

export async function bootstrap(): Promise<persist.Hydrated> {
  /* boot: connect the DB, hydrate memory, import pre-DB store.json once */
  await initDb()
  await backgrounds.initBackgrounds()
  initAuth()
  await syncAdmins() // ADMIN_EMAILS -> user.role, for accounts that already exist
  await hydrateCustomAgents() // before the logs: an interrupted claim is told apart by its agent's name
  if (env.DURABLE_ACTORS_CONTROL_PLANE_URL) await featureFlags.start() // canvas-actors: who gets an actor for the canvases they make
  await hydrateSkills()
  /* boot reads no canvas: each is read when something opens it (store.open), and leaves memory
     again once idle */
  let data = await persist.hydrate()
  /* canvas-actors: deletions a restart cut short, retried until each actor confirms */
  if (env.DURABLE_ACTORS_CONTROL_PLANE_URL)
    resumeActorCleanups().catch((error: unknown) => console.error('[canvas actors] cleanup resume failed', error))
  /* a first run: no canvas anywhere, so the pre-DB store.json is imported, or the welcome canvas made */
  const firstRun = !(await persist.anyCanvas())
  const imported = firstRun && (await persist.importLegacyJson()) !== null
  if (imported) data = await persist.hydrate()
  await workspaces.hydrateWorkspaces() // before the first request: names and settings are read from memory
  await hydrateInstanceSettings() // the sign-in policy, read on every signup
  await webhooks.hydrateWebhooks()
  await hydrateFonts() // before the first request: frame writes add the faces they use
  await hydrateLibraries() // and the workspace library components they name
  billing.reportBillingConfig()
  /* before any canvas's tasks are read: what the last process left half done ends visibly */
  await persist.settleInterruptedWork()
  /* a canvas's tasks, feedback, decisions and proposals are read when it opens, and let go when it is left alone */
  store.keepPerCanvas(actions.logsKeeper)
  if (firstRun && !imported) seed()
  /* Never-attempted queued cards get their first pickup after boot. Interrupted
     claimed cards were failed above, so they are excluded until a human
     explicitly retries them. */
  const pending = [...(await persist.canvasesWithWaitingCards())]
  pending.forEach((canvasId, i) => {
    setTimeout(
      () => {
        import('./agents/resident.ts').then((r) => r.onFeedback(canvasId)).catch(() => {})
      },
      5_000 + i * 30_000,
    )
  })
  if (pending.length) console.log(`[resident] ${pending.length} canvas(es) with new queued cards — starting after boot`)

  return data
}

export function reportAgentConfig(): void {
  /* The Doop Agent failing silently is the one "why is nothing happening?"
     a self-hoster cannot debug from the UI — board cards and @mentions just
     sit there. Say so at boot, not only when the first card is queued. */
  const tier = serverTierInfo()
  const tierNames: Record<string, string> = {
    anthropic: 'Anthropic key',
    azure: 'Azure OpenAI deployment',
    mistral: 'Mistral key',
  }
  const tierHints: Record<string, string> = {
    anthropic: 'set ANTHROPIC_API_KEY',
    azure: 'set the AZURE_OPENAI_* vars',
    mistral: 'set MISTRAL_API_KEY',
  }
  console.log(
    tier.ready
      ? `⟡ doop agent        on — free tier on this server’s ${tierNames[tier.provider] ?? tier.provider}, then each user’s own model account`
      : `⟡ doop agent        no server key — runs only for users who connect their own model account (${tierHints[tier.provider] ?? 'set the provider key'} for a free tier; agents connected over MCP work regardless)`,
  )
  console.log(
    serverImageGenEnabled()
      ? '⟡ image generation  on — each user’s connected ChatGPT/OpenAI account, else this server’s OPENAI_API_KEY'
      : '⟡ image generation  on for users with a connected ChatGPT/OpenAI account only (set OPENAI_API_KEY to cover everyone else)',
  )
}
