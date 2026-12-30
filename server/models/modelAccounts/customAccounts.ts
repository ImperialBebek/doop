import { randomBytes } from 'node:crypto'
import { and, eq, like, sql } from 'drizzle-orm'
import {
  CUSTOM_PROVIDER_PREFIX,
  MAX_CUSTOM_PROVIDERS,
  type CustomProviderConfig,
  type CustomProviderKind,
} from '../../../shared/customProvider.ts'
import { db } from '../../db/index.ts'
import { modelAccounts } from '../../db/schema.ts'

/** Undefined keeps the stored value. */
interface CustomProviderSecrets {
  apiKey?: string
  headers?: Record<string, string>
}

function newCustomKind(): CustomProviderKind {
  return `${CUSTOM_PROVIDER_PREFIX}${randomBytes(9).toString('hex')}`
}

/** Generate the provider ID here so the caller cannot choose which account to replace. */
export async function connectCustomProvider(
  userId: string,
  config: CustomProviderConfig,
  secrets: CustomProviderSecrets,
): Promise<CustomProviderKind> {
  const kind = newCustomKind()
  const now = Date.now()
  /* Serialize the count and insert so concurrent connections cannot exceed the per-user limit. */
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`custom-providers:${userId}`}))`)
    const existing = await tx
      .select({ kind: modelAccounts.kind })
      .from(modelAccounts)
      .where(and(eq(modelAccounts.userId, userId), like(modelAccounts.kind, `${CUSTOM_PROVIDER_PREFIX}%`)))
    if (existing.length >= MAX_CUSTOM_PROVIDERS) {
      throw new Error(`You can connect at most ${MAX_CUSTOM_PROVIDERS} custom providers`)
    }
    await tx.insert(modelAccounts).values({
      userId,
      kind,
      apiKey: secrets.apiKey || null,
      custom: config,
      customHeaders: secrets.headers && Object.keys(secrets.headers).length ? JSON.stringify(secrets.headers) : null,
      model: config.models[0]?.id ?? null,
      enabled: true,
      connectedAt: now,
      updatedAt: now,
    })
  })
  return kind
}

export async function updateCustomProvider(
  userId: string,
  kind: CustomProviderKind,
  config: CustomProviderConfig,
  secrets: CustomProviderSecrets,
): Promise<void> {
  const written = await db
    .update(modelAccounts)
    .set({
      custom: config,
      ...(secrets.apiKey !== undefined ? { apiKey: secrets.apiKey || null } : {}),
      ...(secrets.headers !== undefined
        ? { customHeaders: Object.keys(secrets.headers).length ? JSON.stringify(secrets.headers) : null }
        : {}),
      updatedAt: Date.now(),
    })
    .where(and(eq(modelAccounts.userId, userId), eq(modelAccounts.kind, kind)))
    .returning({ userId: modelAccounts.userId })
  if (!written.length) throw new Error('that provider is not connected')
}
