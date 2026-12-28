/**
 * The CLI agents the desktop app runs tasks on over ACP (OpenCode): what this
 * computer has installed and agreed to (`native`, from the shell), and what
 * the account has switched on (`preferences`, from the server). The job loop
 * that carries the tasks out is the Claude Plan's (localAgent.ts).
 */
import { create } from 'zustand'
import type { CliAgentStatus } from '../../shared/api/agentSettings'
import { api } from './api'
import { useStore } from './store'
import { CLI_AGENTS, type CliAgentId } from '../../shared/localAgent'

/** One agent on this computer, as the shell's `cli_agent_status` answers. */
export interface CliNativeStatus {
  installed: boolean
  /** this Doop account agreed, on this computer, to the agent running its tasks */
  enabled: boolean
  /** The desktop cannot safely run this CLI. Older shells also set this when the version is unreadable. */
  outdated?: boolean
  /** No minimum exists for a newer major the desktop does not support. */
  minVersion?: string | null
  cliPath?: string
  cliVersion?: string | null
  /** the model ids its CLI lists, when the status was asked for them */
  models?: string[]
}

type Bridge = {
  __DOOP_CLI_AGENTS__?: string[]
  __TAURI__?: { core: { invoke: <T>(command: string, args?: Record<string, unknown>) => Promise<T> } }
}
const bridge = globalThis as Bridge

/** This desktop app can run the agent at all; a browser, or an app from before it, cannot. */
export const shellRunsCliAgent = (agent: CliAgentId) => bridge.__DOOP_CLI_AGENTS__?.includes(agent) === true

function invokeShell<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  if (!bridge.__TAURI__) return Promise.reject(new Error('Update the Doop desktop app to use this agent.'))
  return bridge.__TAURI__.core.invoke<T>(command, args)
}

export const useCliAgents = create<{
  preferences: Record<CliAgentId, CliAgentStatus> | null
  native: Partial<Record<CliAgentId, CliNativeStatus>>
}>(() => ({ preferences: null, native: {} }))

export function resetCliAgents() {
  useCliAgents.setState({ preferences: null, native: {} })
}

async function readNative(userId: string, agent: CliAgentId, options: { models?: boolean; fresh?: boolean } = {}) {
  if (!shellRunsCliAgent(agent)) return undefined
  const native = await invokeShell<CliNativeStatus>('cli_agent_status', { userId, agent, ...options })
  useCliAgents.setState((state) => ({ native: { ...state.native, [agent]: native } }))
  return native
}

/** Reads the account's settings and, in the desktop app, each agent on this computer. */
export async function refreshCliAgents(userId: string, options: { fresh?: boolean } = {}) {
  const [preferences] = await Promise.all([
    api.cliAgents(),
    ...CLI_AGENTS.map((agent) => readNative(userId, agent, options)),
  ])
  useCliAgents.setState({ preferences })
  return useCliAgents.getState()
}

function savePreference(agent: CliAgentId, saved: CliAgentStatus) {
  useCliAgents.setState((state) => ({
    preferences: state.preferences ? { ...state.preferences, [agent]: saved } : state.preferences,
  }))
  useStore.getState().allowanceChanged()
}

const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((id, index) => id === b[index])

/**
 * Asks the agent's CLI for its models and stores the list with the account
 * when it changed, so every browser's menu matches what this computer runs.
 * Only for an agent that is connected here and switched on.
 */
export async function syncCliAgentModels(userId: string, agent: CliAgentId) {
  const current = useCliAgents.getState().preferences?.[agent]
  if (!current?.enabled || !useCliAgents.getState().native[agent]?.enabled) return
  const native = await readNative(userId, agent, { models: true })
  /* an empty list is a CLI that did not answer, not a CLI without models */
  if (!native?.models?.length || sameList(native.models, current.models)) return
  /* the list alone: the person may have switched the agent off or picked another model meanwhile */
  savePreference(agent, await api.setCliAgent(agent, { models: native.models }))
}

/** Connects the agent on this computer (the shell asks the person first) and switches it on. */
export async function connectCliAgent(userId: string, agent: CliAgentId) {
  await invokeShell('cli_agent_connect', { userId, agent, enabled: true })
  const native = await readNative(userId, agent, { models: true })
  savePreference(
    agent,
    await api.setCliAgent(agent, { enabled: true, ...(native?.models?.length ? { models: native.models } : {}) }),
  )
}

/** Switches the agent on or off, or picks its model; the connection on this computer stays. */
export async function setCliAgent(agent: CliAgentId, change: { enabled?: boolean; model?: string }) {
  savePreference(agent, await api.setCliAgent(agent, change))
}

/** Switches the agent off for the account and, in the desktop app, forgets this computer's agreement. */
export async function disconnectCliAgent(userId: string, agent: CliAgentId) {
  await setCliAgent(agent, { enabled: false })
  if (!shellRunsCliAgent(agent)) return
  await invokeShell('cli_agent_stop')
  await invokeShell('cli_agent_connect', { userId, agent, enabled: false })
  await readNative(userId, agent)
}

/**
 * The agents this computer can carry a task out on. Whether the account has
 * one switched on is the server's to say at each poll: the copy here goes
 * stale as soon as it is switched on from another browser.
 */
export function readyCliAgents(): CliAgentId[] {
  const { native } = useCliAgents.getState()
  return CLI_AGENTS.filter((agent) => {
    const here = native[agent]
    return !!here?.installed && here.enabled && !here.outdated
  })
}

export function runCliAgentJob<T>(userId: string, job: unknown): Promise<T> {
  return invokeShell<T>('cli_agent_run', { userId, job })
}

export function stopCliAgentJob(): Promise<void> {
  /* a shell without CLI agents has nothing of theirs to stop */
  if (!bridge.__DOOP_CLI_AGENTS__?.length) return Promise.resolve()
  return invokeShell<void>('cli_agent_stop')
}
