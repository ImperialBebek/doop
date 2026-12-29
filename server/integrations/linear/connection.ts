import { z } from 'zod'
import { readConnection, removeConnection, saveConnection } from '../connections.ts'
import { LinearError, linearQuery } from './client.ts'

export const getConnection = (userId: string) => readConnection(userId, 'linear')

export async function connectionStatus(userId: string) {
  const row = await getConnection(userId)
  return row ? { connected: true, accountName: row.accountName, connectedAt: row.connectedAt } : { connected: false }
}

export async function connect(userId: string, token: string) {
  const accessToken = token.trim()
  if (!/^[A-Za-z0-9_-]{20,400}$/.test(accessToken)) throw new LinearError('Enter a valid Linear personal API key.', 400)
  const { viewer, organization } = await linearQuery(
    accessToken,
    'query DoopConnection { viewer { id name } organization { id name } }',
    {},
    z.object({
      viewer: z.object({ id: z.string(), name: z.string() }),
      organization: z.object({ id: z.string(), name: z.string() }),
    }),
  )
  const accountName = `${viewer.name} · ${organization.name}`
  await saveConnection(userId, 'linear', { accessToken, accountName, accounts: [] })
}

export const disconnect = (userId: string) => removeConnection(userId, 'linear')
