import { LECHAT_MODELS, type ModelOption } from '../../../shared/modelMenu.ts'
import { isAccountEffort, isSignedOut, type ModelAccount } from './account.ts'
import { withFreshToken } from './freshTokens.ts'
import { cachedLechatMenu, keepLechatMenu } from './lechatCatalog.ts'
import { MISTRAL_API } from './mistralSignIn.ts'

interface CatalogEntry {
  id?: string
  label?: string
  description?: string | null
  publisher?: string | null
  recommended?: boolean
  capabilities?: { completion_chat?: boolean; function_calling?: boolean; vision?: boolean }
  parameters?: { reasoning?: unknown }
}

/** Catalogs are account-specific. Only chat models with tool support can run the agent. */
export async function lechatMenu(account: ModelAccount): Promise<ModelOption[]> {
  if (isSignedOut(account)) return LECHAT_MODELS
  const cached = cachedLechatMenu(account)
  if (cached) return cached
  try {
    const live = await withFreshToken(account)
    if (!live.accessToken || !live.accountId || !live.plan) return LECHAT_MODELS
    const res = await fetch(`${MISTRAL_API}/model-catalog?surface=vibe-code`, {
      headers: {
        Authorization: `Bearer ${live.accessToken}`,
        'x-external-organization-id': live.accountId,
        'x-external-workspace-id': live.plan,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(8_000),
    })
    if (!res.ok) return LECHAT_MODELS
    const body = (await res.json()) as { models?: CatalogEntry[] }
    const menu = (body.models ?? [])
      .filter((m) => m.id && m.label && m.capabilities?.completion_chat && m.capabilities?.function_calling)
      .map((m) => ({
        id: m.id!,
        name: m.label!,
        blurb:
          m.description ??
          (m.publisher && m.publisher !== 'mistral'
            ? `${m.publisher} model hosted on Mistral`
            : 'On your Le Chat subscription'),
        vision: Boolean(m.capabilities?.vision),
        ...(m.recommended ? { recommended: true } : {}),
        ...(Array.isArray(m.parameters?.reasoning)
          ? { efforts: m.parameters.reasoning.filter((r): r is string => isAccountEffort('mistral-sub', r)) }
          : { efforts: [] }),
      }))
    if (menu.length === 0) return LECHAT_MODELS
    keepLechatMenu(account, menu)
    return menu
  } catch {
    return LECHAT_MODELS
  }
}
