import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { onboardingAnswers } from '../shared/api/me'
import { skippedOnboardingSteps, type OnboardingProfile } from '../shared/onboarding'
import { answerLabelKeys } from '../src/lib/onboardingOptions'

const mocks = vi.hoisted(() => ({
  get: vi.fn<() => Promise<OnboardingProfile | null>>(),
  save: vi.fn(),
  capture: vi.fn(),
}))
vi.mock('../server/accounts/onboardingProfiles.ts', () => ({
  getOnboardingProfile: mocks.get,
  saveOnboardingProfile: mocks.save,
}))
vi.mock('../server/ops/analytics.ts', () => ({ capture: mocks.capture }))
import { onboardingRouter } from '../server/accounts/routes/onboarding.ts'

describe('the answers', () => {
  const read = (sent: unknown) => onboardingAnswers.safeParse(sent).data

  it('accepts both questions skipped, given as null or left out', () => {
    expect(read({})).toEqual({ role: null, intent: null })
    expect(read({ role: null, intent: null })).toEqual({ role: null, intent: null })
  })

  it('keeps known answers', () => {
    expect(read({ role: 'vibe_coder', intent: 'landing_page' })).toEqual({
      role: 'vibe_coder',
      intent: 'landing_page',
    })
  })

  it('refuses a value the questionnaire does not offer', () => {
    expect(read({ role: 'ceo' })).toBeUndefined()
    expect(read({ intent: 42 })).toBeUndefined()
    expect(read(null)).toBeUndefined()
    expect(read([])).toBeUndefined()
    expect(read('role=designer')).toBeUndefined()
  })

  it('names the skipped steps', () => {
    expect(skippedOnboardingSteps({ role: null, intent: null })).toEqual(['role', 'intent'])
    expect(skippedOnboardingSteps({ role: 'designer', intent: null })).toEqual(['intent'])
  })
})

describe('what the answers drive', () => {
  it('lists the picked labels in question order', () => {
    expect(answerLabelKeys({ role: 'marketer', intent: 'email' })).toEqual([
      'onboarding.roleMarketer',
      'onboarding.intentEmail',
    ])
    expect(answerLabelKeys({ role: null, intent: null })).toEqual([])
  })
})

describe('/api/me/onboarding', () => {
  let server: Server
  let origin: string
  beforeAll(async () => {
    const app = express()
    app.use(express.json())
    app.use((req, _res, next) => {
      req.user = { id: 'alice' } as typeof req.user
      next()
    })
    app.use('/api/me/onboarding', onboardingRouter)
    await new Promise<void>((resolve, reject) => {
      server = app.listen(0, '127.0.0.1', (error) => (error ? reject(error) : resolve()))
    })
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/me/onboarding`
  })
  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.get.mockResolvedValue(null)
    mocks.save.mockImplementation(async (_userId: string, answers: object) => ({ ...answers, completedAt: 1 }))
  })

  const put = (body: unknown) =>
    fetch(origin, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

  it('says when the account still has to be asked', async () => {
    const res = await fetch(origin)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ profile: null })
  })

  it('saves the answers and tells PostHog, as an event and on the person', async () => {
    const res = await put({ role: 'vibe_coder', intent: null })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ profile: { role: 'vibe_coder', intent: null, completedAt: 1 } })
    expect(mocks.save).toHaveBeenCalledExactlyOnceWith('alice', { role: 'vibe_coder', intent: null })
    expect(mocks.capture).toHaveBeenCalledExactlyOnceWith('alice', 'onboarding_completed', {
      role: 'vibe_coder',
      intent: null,
      skipped_steps: ['intent'],
      updated: false,
      $set: { onboarding_role: 'vibe_coder', onboarding_intent: null },
    })
  })

  it('marks a second pass from Settings as an update', async () => {
    mocks.get.mockResolvedValue({ role: 'designer', intent: null, completedAt: 1 })
    expect((await put({ role: 'engineer' })).status).toBe(200)
    expect(mocks.capture.mock.calls[0]?.[2]).toMatchObject({ role: 'engineer', updated: true })
  })

  it('refuses answers the questionnaire does not offer', async () => {
    const res = await put({ role: 'wizard' })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'those answers are not ones the questionnaire offers' })
    expect(mocks.save).not.toHaveBeenCalled()
    expect(mocks.capture).not.toHaveBeenCalled()
  })
})
