import { db } from '../../server/db/index.ts'
import { user } from '../../server/db/authSchema.ts'

/** Accounts with these ids in a unit test's embedded Postgres, for the rows that belong to them. */
export async function addPeople(...ids: string[]): Promise<void> {
  await db
    .insert(user)
    .values(ids.map((id) => ({ id, name: id, email: `${id}@doop.test` })))
    .onConflictDoNothing()
}
