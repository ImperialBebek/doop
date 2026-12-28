import { expectTypeOf, it } from 'vitest'
import type {
  FrameAnchorInput,
  NextWork,
  RepoImportInput,
  RestoredFrame,
  addElementComment,
  addRepoCards,
  nextWork,
  planRepoCards,
  restoreFrameVersion,
} from '../server/canvas/actions.ts'
import type { ResolvedMentions } from '../shared/personMentions.ts'

it('keeps the public action types aligned with the functions that use them', () => {
  expectTypeOf<typeof nextWork>().returns.resolves.toEqualTypeOf<NextWork | undefined>()
  expectTypeOf<typeof planRepoCards>().parameter(1).toEqualTypeOf<RepoImportInput>()
  expectTypeOf<typeof addRepoCards>().parameter(1).toEqualTypeOf<RepoImportInput>()
  expectTypeOf<typeof addElementComment>()
    .parameter(1)
    .toEqualTypeOf<FrameAnchorInput & { text: string; mentions?: ResolvedMentions }>()
  expectTypeOf<typeof restoreFrameVersion>().returns.toEqualTypeOf<RestoredFrame | undefined>()
})
