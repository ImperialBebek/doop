import type { ModelAccountKind, ModelAccountStatus } from '../../../shared/api/modelAccounts.ts'
import { effortFor } from '../openaiAgent.ts'
import { isAccountEffort, isSignedOut, takesReasoningEffort, type ModelAccount } from './account.ts'
import { lechatMenu } from './lechatMenu.ts'
import { accountModelFor, isKnownAccountModel, lechatEffortFor, lechatModelFor } from './models.ts'
import { getAccount, savePick } from './rows.ts'

export function statusOf(account: ModelAccount): ModelAccountStatus {
  return {
    kind: account.kind,
    enabled: account.enabled,
    ...(account.email ? { email: account.email } : {}),
    ...(account.plan ? { plan: account.plan } : {}),
    model: accountModelFor(account),
    ...(takesReasoningEffort(account.kind)
      ? { effort: account.kind === 'mistral-sub' ? lechatEffortFor(account) : effortFor(account) }
      : {}),
    connectedAt: account.connectedAt,
    ...(isSignedOut(account) ? { signedOut: true as const } : {}),
    ...(account.custom
      ? {
          custom: {
            ...account.custom,
            headerNames: Object.keys(account.headers ?? {}),
            hasKey: Boolean(account.apiKey),
          },
        }
      : {}),
  }
}

export async function setAccountModel(userId: string, kind: ModelAccountKind, model: string): Promise<void> {
  const account = await getAccount(userId, kind)
  if (!account) throw new Error('that account is not connected')
  if (kind === 'mistral-sub') await lechatMenu(account)
  if (!isKnownAccountModel(account, model)) throw new Error('unknown model')
  await savePick(account, { model })
}

export async function setAccountEffort(userId: string, kind: ModelAccountKind, effort: string): Promise<void> {
  const account = await getAccount(userId, kind)
  if (!account) throw new Error('that account is not connected')
  if (!takesReasoningEffort(account.kind)) throw new Error('only OpenAI and Le Chat accounts take a reasoning effort')
  if (!isAccountEffort(kind, effort)) throw new Error('unknown reasoning effort')
  if (kind === 'mistral-sub') {
    await lechatMenu(account)
    if (!lechatModelFor(account)?.efforts?.includes(effort)) throw new Error('unsupported reasoning effort')
  }
  await savePick(account, { reasoningEffort: effort })
}

export async function setAccountEnabled(userId: string, kind: ModelAccountKind, enabled: boolean): Promise<void> {
  const account = await getAccount(userId, kind)
  if (!account) throw new Error('that account is not connected')
  await savePick(account, { enabled })
}
