import type { ModelOption } from '../../../shared/modelMenu.ts'
import type { ModelAccount } from './account.ts'

/** The connection a catalog was read for. */
type Connection = Pick<ModelAccount, 'userId'> & Partial<Pick<ModelAccount, 'accountId' | 'plan' | 'connectedAt'>>

const lechatCatalogCache = new Map<string, { userId: string; at: number; menu: ModelOption[] }>()

const LECHAT_CATALOG_TTL_MS = 30 * 60_000

export function lechatAccountKey(account: Connection): string {
  return JSON.stringify([account.userId, account.accountId, account.plan, account.connectedAt])
}

export function clearLechatCatalog(userId: string): void {
  for (const [key, entry] of lechatCatalogCache) if (entry.userId === userId) lechatCatalogCache.delete(key)
}

export function cachedLechatMenu(account: Connection): ModelOption[] | undefined {
  const hit = lechatCatalogCache.get(lechatAccountKey(account))
  return hit && Date.now() - hit.at < LECHAT_CATALOG_TTL_MS ? hit.menu : undefined
}

export function keepLechatMenu(account: Connection, menu: ModelOption[]): void {
  lechatCatalogCache.set(lechatAccountKey(account), { userId: account.userId, at: Date.now(), menu })
}

export function forgetLechatMenu(account: Connection): void {
  lechatCatalogCache.delete(lechatAccountKey(account))
}
