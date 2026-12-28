/**
 * Custom agents: specialists a person or a workspace adds to the built-in team
 * (shared/agents.ts). One is an ordinary `AgentRole` with `custom: true`; the
 * resident agent runs it the way it runs the Copywriter, with the agent's
 * instructions as its specialty. A canvas has its workspace's custom agents,
 * or on a personal canvas its owner's, the way it has a font library.
 *
 * The handle (its role id, what people @mention) and the name (the identity it
 * works under in presence, tasks and comment threads) are fixed once it
 * exists: open work points at them. Everything else can change.
 */
import type { AgentRole } from './agents.ts'

export const MAX_CUSTOM_AGENTS = 20
export const MAX_AGENT_NAME = 32
export const MAX_AGENT_BLURB = 80
export const MAX_AGENT_BRIEF = 2000

/** a lowercase word: a letter, then letters and digits */
const HANDLE = /^[a-z][a-z0-9]{1,23}$/

/** The swatches the editor offers; any #rrggbb is accepted. */
export const CUSTOM_AGENT_COLORS = [
  '#E8432E',
  '#2743EE',
  '#8B5CF6',
  '#D98E04',
  '#0E8FA0',
  '#0E9F6E',
  '#DB2777',
  '#475569',
] as const

/** Where a custom agent lives: one workspace, or one person's own canvases. */
export type AgentScope = { workspaceId: string } | { personal: true }

export interface CustomAgent extends AgentRole {
  custom: true
  createdAt: number
}

/** A built-in agent as one team has it: its values with the team's changes
 *  applied, whether it is on, and whether anything differs from how it ships. */
export interface BuiltInAgent extends AgentRole {
  enabled: boolean
  edited: boolean
}

/** Whether a string is shaped like a custom agent's handle. Code that cannot
 *  see a canvas's agents (an automation step's parser) keeps such an id; the
 *  canvas's roster decides what it names when the work runs. */
export function isAgentHandle(id: string): boolean {
  return HANDLE.test(id)
}

/** A suggested handle for a name: its letters and digits, lowercased. */
export function handleFor(name: string): string {
  const squashed = name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .replace(/^[0-9]+/, '')
  return squashed.slice(0, 24)
}
