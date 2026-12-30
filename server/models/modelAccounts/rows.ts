import { and, asc, eq, getTableColumns, isNull, sql } from 'drizzle-orm'
import type { ModelAccountKind } from '../../../shared/api/modelAccounts.ts'
import { db } from '../../db/index.ts'
import { modelAccounts } from '../../db/schema.ts'
import { capture } from '../../ops/analytics.ts'
import { ModelConfigurationError } from '../openaiAgent.ts'
import { baseAccount, toAccount, type ModelAccount } from './account.ts'
import { clearLechatCatalog, forgetLechatMenu } from './lechatCatalog.ts'

/** Includes disabled accounts, oldest first. */
export async function getAccounts(userId: string): Promise<ModelAccount[]> {
  const rows = await db
    .select()
    .from(modelAccounts)
    .where(eq(modelAccounts.userId, userId))
    .orderBy(asc(modelAccounts.connectedAt))
  return rows.map(toAccount).filter((account): account is ModelAccount => account !== null)
}

/** A disabled account is still connected. */
export async function getAccount(userId: string, kind: ModelAccountKind): Promise<ModelAccount | null> {
  const [row] = await db
    .select()
    .from(modelAccounts)
    .where(and(eq(modelAccounts.userId, userId), eq(modelAccounts.kind, kind)))
  return row ? toAccount(row) : null
}

/** Read both forms together so a conditional write matches the exact credential being refreshed. */
export async function getSealedAccount(userId: string, kind: 'mistral-sub') {
  const [row] = await db
    .select({
      ...getTableColumns(modelAccounts),
      sealedRefreshToken: sql<string | null>`${modelAccounts.refreshToken}`,
    })
    .from(modelAccounts)
    .where(and(eq(modelAccounts.userId, userId), eq(modelAccounts.kind, kind)))
  return row ? { ...baseAccount(row, kind), sealedRefreshToken: row.sealedRefreshToken } : null
}

/** A reconnect can change the organization or workspace while a model choice is being validated. */
function mistralConnectionWhere(account: Pick<ModelAccount, 'connectedAt' | 'accountId' | 'plan'>) {
  return and(
    eq(modelAccounts.connectedAt, account.connectedAt),
    account.accountId ? eq(modelAccounts.accountId, account.accountId) : isNull(modelAccounts.accountId),
    account.plan ? eq(modelAccounts.plan, account.plan) : isNull(modelAccounts.plan),
  )
}

/** A whole-row update could overwrite a concurrent token refresh or another preference change. */
export async function savePick(
  account: Pick<ModelAccount, 'userId' | 'kind' | 'connectedAt' | 'accountId' | 'plan'>,
  pick: { model: string } | { reasoningEffort: string } | { enabled: boolean },
): Promise<void> {
  const written = await db
    .update(modelAccounts)
    .set({ ...pick, updatedAt: Date.now() })
    .where(
      and(
        eq(modelAccounts.userId, account.userId),
        eq(modelAccounts.kind, account.kind),
        account.kind === 'mistral-sub' ? mistralConnectionWhere(account) : undefined,
      ),
    )
    .returning({ userId: modelAccounts.userId })
  if (!written.length) throw new Error('the connected account changed — pick again')
}

export async function save(account: Omit<ModelAccount, 'connectedAt' | 'enabled'>): Promise<void> {
  const now = Date.now()
  const row = {
    userId: account.userId,
    kind: account.kind,
    accountId: account.accountId ?? null,
    email: account.email ?? null,
    plan: account.plan ?? null,
    accessToken: account.accessToken ?? null,
    refreshToken: account.refreshToken ?? null,
    expiresAt: account.expiresAt ?? null,
    apiKey: account.apiKey ?? null,
    model: account.model ?? null,
    reasoningEffort: account.effort ?? null,
    enabled: true,
    connectedAt: now,
    updatedAt: now,
  }
  await db
    .insert(modelAccounts)
    .values(row)
    .onConflictDoUpdate({
      target: [modelAccounts.userId, modelAccounts.kind],
      set: {
        enabled: true,
        /* Each sign-in needs its own catalog and token snapshots. */
        ...(account.kind === 'mistral-sub' ? { connectedAt: now } : {}),
        accountId: row.accountId,
        email: row.email,
        plan: row.plan,
        accessToken: row.accessToken,
        refreshToken: row.refreshToken,
        expiresAt: row.expiresAt,
        apiKey: row.apiKey,
        model: row.model,
        reasoningEffort: row.reasoningEffort,
        updatedAt: row.updatedAt,
      },
    })
  capture(row.userId, 'agent_connected', { kind: row.kind })
  if (account.kind === 'mistral-sub') clearLechatCatalog(account.userId)
}

export async function disconnect(userId: string, kind: ModelAccountKind): Promise<void> {
  await db.delete(modelAccounts).where(and(eq(modelAccounts.userId, userId), eq(modelAccounts.kind, kind)))
  if (kind === 'mistral-sub') clearLechatCatalog(userId)
}

export interface RefreshedTokens {
  accessToken: string
  refreshToken: string
  expiresAt: number
  accountId?: string
  plan?: string
}

/** Update only token columns on an existing row. An upsert could undo a disconnect or a concurrent model change. */
export async function saveRefreshedTokens(
  userId: string,
  kind: ModelAccountKind,
  tokens: RefreshedTokens,
  source?: ModelAccount & { sealedRefreshToken: string | null },
): Promise<void> {
  const update = db
    .update(modelAccounts)
    .set({
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: tokens.expiresAt,
      ...(tokens.accountId ? { accountId: tokens.accountId } : {}),
      ...(tokens.plan ? { plan: tokens.plan } : {}),
      updatedAt: Date.now(),
    })
    .where(
      and(
        eq(modelAccounts.userId, userId),
        eq(modelAccounts.kind, kind),
        source ? mistralConnectionWhere(source) : undefined,
        /* sealedText encrypts with a fresh IV on every write: compare the
           exact stored ciphertext, bypassing its parameter encoder. */
        source ? sql`${modelAccounts.refreshToken} = ${source.sealedRefreshToken}` : undefined,
      ),
    )
  if (source) {
    const written = await update.returning({ userId: modelAccounts.userId })
    if (!written.length) throw new ModelConfigurationError('Your Le Chat connection changed. Retry this task.')
  } else {
    await update
  }
}

/** Clear only the rejected credentials. A concurrent reconnect must keep its new tokens. */
export async function signOut(refused: ModelAccount, sealedRefreshToken?: string | null): Promise<void> {
  await db
    .update(modelAccounts)
    .set({ accessToken: null, refreshToken: null, expiresAt: null, updatedAt: Date.now() })
    .where(
      and(
        eq(modelAccounts.userId, refused.userId),
        eq(modelAccounts.kind, refused.kind),
        refused.kind === 'mistral-sub'
          ? and(mistralConnectionWhere(refused), sql`${modelAccounts.refreshToken} = ${sealedRefreshToken}`)
          : refused.expiresAt == null
            ? isNull(modelAccounts.expiresAt)
            : eq(modelAccounts.expiresAt, refused.expiresAt),
      ),
    )
  if (refused.kind === 'mistral-sub') forgetLechatMenu(refused)
}
