import { z } from 'zod'
import type { AgentRunners } from '../agentRunner.ts'
import { IMAGE_DESCRIPTION_MODES, type ImageDescriptionPreference } from '../imageDescriptions.ts'
import {
  CLAUDE_EFFORTS,
  CLI_AGENTS,
  isClaudeModel,
  isCliModel,
  MAX_CLI_MODELS,
  type CliAgentId,
  type CliAgentPreference,
  type LocalAgentJob,
  type LocalAgentPreference,
  type LocalProvider,
} from '../localAgent.ts'
import { anyText, worded } from './fields.ts'
import type { ModelAccountKind, ModelAccounts } from './modelAccounts.ts'
import { json, type RouteTable } from './route.ts'

/* What the agents run on for one person: the free tasks, the connection their work goes to, the
   agents on their own computer and the credentials other agents connect with. */

/** The Doop Agent's free-task meter for the signed-in user. */
export interface Allowance {
  used: number
  limit: number
  /** connected an agent of their own over MCP — unmetered */
  connected: boolean
  /** connected a model account the Doop Agent itself can run on */
  byoModel: boolean
  byoKind?: ModelAccountKind | LocalProvider | 'gemini-cloud'
  /** the default account's email, so the UI can name what is connected */
  byoEmail?: string
  /** a custom provider's name, when that is the default */
  byoName?: string
  /** the agent is running on this user's own account right now — connecting
   *  takes effect immediately, it does not wait for the free tasks to run out */
  onOwnAccount: boolean
}

/** One image-model registry entry's availability for this user. */
export interface ImageModelStatus {
  id: string
  available: boolean
  selected: boolean
  /** the custom provider that would draw it, when one does */
  via?: string
}

export interface ImageModels {
  models: ImageModelStatus[]
  /** false when the server has switched custom providers off */
  customProviders: boolean
}

/** An account-scoped bearer credential for /mcp (headless agents). The
 *  secret exists only on the create response — the list shows `start`. */
export interface AgentKeyInfo {
  id: string
  name: string
  /** the secret's first characters — enough to recognise, never to use */
  start: string
  createdAt: number
  lastUsedAt: number | null
}

/** An MCP client this person authorized over OAuth (Claude Code, Cursor…)
 *  that still holds a live token. */
export interface McpConnectionInfo {
  clientId: string
  /** the OAuth client's registered name ("Claude Code (doop)", "Cursor") */
  name: string
  /** when the person first authorized it (their approval, else the oldest token row still kept) */
  connectedAt: number
  /** when it last called /mcp or refreshed its token */
  lastUsedAt: number
}

/** A CLI agent as the account has it set, and whether a desktop that can run it is polling. */
export type CliAgentStatus = CliAgentPreference & { online: boolean }

const device = z.object({ deviceId: z.uuid() })

export const agentSettingRoutes = {
  'GET /api/agent-allowance': { answer: json<Allowance>(), failure: 'allowance unavailable' },
  /** the connections the composer may send a task to, and the default */
  'GET /api/agent-runners': { answer: json<AgentRunners>(), failure: 'runners unavailable' },
  /** which connection comments, @mentions and automations run on: one that is connected and on */
  'PUT /api/agent-runners/default': {
    body: z.object({ provider: z.string('unknown connection') }),
    answer: json<ModelAccounts>(),
    failure: 'could not change the default',
  },

  /** the model `generate_image` draws with. One the account cannot run is listed, but not picked */
  'GET /api/image-model': { answer: json<ImageModels>(), failure: 'image models unavailable' },
  'PUT /api/image-model': {
    body: z.object({ model: anyText }),
    answer: json<ImageModels>(),
    failure: 'could not change the image model',
  },

  /** who describes uploaded images, and on whose account */
  'GET /api/image-descriptions': { answer: json<ImageDescriptionPreference>() },
  'PUT /api/image-descriptions': {
    body: worded('Invalid image description mode', z.object({ mode: z.enum(IMAGE_DESCRIPTION_MODES) })),
    answer: json<ImageDescriptionPreference>(),
  },

  'GET /api/agent-keys': { answer: json<AgentKeyInfo[]>() },
  'POST /api/agent-keys': {
    body: z.object({ name: anyText }),
    answer: json<AgentKeyInfo & { secret: string }>(),
  },
  'DELETE /api/agent-keys/:id': { answer: json<{ ok: true }>() },

  'GET /api/mcp-connections': { answer: json<McpConnectionInfo[]>() },
  'DELETE /api/mcp-connections/:clientId': { answer: json<{ ok: true }>() },

  /* the Claude Plan: Claude Code on the person's own computer, run by the desktop app */
  'GET /api/local-agent': { answer: json<LocalAgentPreference & { online: boolean }>() },
  'PUT /api/local-agent': {
    body: worded(
      'Invalid local agent preference',
      z.object({
        enabled: z.boolean(),
        /** an alias or a pinned claude-* id: the shell checks it again before it is a CLI argument */
        model: z.string().max(120).refine(isClaudeModel),
        effort: z.enum(CLAUDE_EFFORTS).optional(),
      }),
    ),
    answer: json<LocalAgentPreference>(),
  },
  'GET /api/local-agent/cli': { answer: json<Record<CliAgentId, CliAgentStatus>>() },
  /* Only what is sent changes, so a write of one setting (the list the CLI gave
     the desktop, say) never puts back an older value of another. */
  'PUT /api/local-agent/cli/:agent': {
    body: worded(
      'Invalid agent preference',
      z.object({
        enabled: z.boolean().optional(),
        model: z.string().max(200).refine(isCliModel).optional(),
        models: z.array(z.string().max(200)).max(MAX_CLI_MODELS).optional(),
      }),
    ),
    answer: json<CliAgentStatus>(),
  },

  /* what the desktop app does with it: ask for work, hand in what came of it, and stop. A POST
     asks, since that claims the run, which an admin viewing as someone else may not */
  'POST /api/local-agent/poll': {
    body: worded(
      'Invalid device',
      device.extend({
        /** what this desktop can run right now; a page from before CLI agents names none and runs Claude Code */
        agents: z
          .array(z.enum(['claude', ...CLI_AGENTS]))
          .max(8)
          .default(['claude']),
      }),
    ),
    answer: json<{ job: LocalAgentJob | null; enabled: boolean }>(),
  },
  'POST /api/local-agent/finish/:id': {
    body: worded(
      'Invalid result',
      device.extend({ success: z.boolean(), text: z.string().max(100_000), limitReached: z.boolean().optional() }),
    ),
    answer: json<{ ok: true }>(),
  },
  'POST /api/local-agent/stop': { answer: json<{ ok: true }>() },
} satisfies RouteTable
