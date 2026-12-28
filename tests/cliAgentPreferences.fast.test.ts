import { describe, expect, it } from 'vitest'
import { normalizeCliAgentPreference } from '../server/models/cliAgentPreferences.ts'
import { cliAgentOf, isCliModel, localAgentKindOf } from '../shared/localAgent.ts'

describe('CLI agent preferences', () => {
  it('keeps only model ids, once each, and never lists the default', () => {
    expect(
      normalizeCliAgentPreference({
        enabled: true,
        model: 'anthropic/claude-sonnet-5',
        models: ['anthropic/claude-sonnet-5', 'anthropic/claude-sonnet-5', 'default', '--config', 7, 'a b'],
      }),
    ).toEqual({ enabled: true, model: 'anthropic/claude-sonnet-5', models: ['anthropic/claude-sonnet-5'] })
  })

  it('puts a model that is no id on the CLI default', () => {
    expect(normalizeCliAgentPreference({ enabled: false, model: '-m evil', models: null })).toEqual({
      enabled: false,
      model: 'default',
      models: [],
    })
  })

  it('takes a model id only in the shape a CLI argument may have', () => {
    expect(isCliModel('openrouter/anthropic/claude-sonnet-5:beta')).toBe(true)
    expect(isCliModel('default')).toBe(true)
    expect(isCliModel('-flag')).toBe(false)
    expect(isCliModel('a'.repeat(201))).toBe(false)
    expect(isCliModel('with space')).toBe(false)
  })

  it('tells the desktop connections from the accounts', () => {
    expect(localAgentKindOf('claude-local')).toBe('claude')
    expect(localAgentKindOf('opencode-local')).toBe('opencode')
    expect(localAgentKindOf('chatgpt')).toBeUndefined()
    expect(cliAgentOf('claude-local')).toBeUndefined()
    expect(cliAgentOf('opencode-local')).toBe('opencode')
  })
})
