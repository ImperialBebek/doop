import { expectTypeOf, it } from 'vitest'
import type {
  CanvasAgent,
  FrameAnchorInput,
  NextWork,
  RepoImportInput,
  RestoredFrame,
  addElementComment,
  addRepoCards,
  agentWorkOf,
  nextWork,
  planRepoCards,
  restoreFrameVersion,
} from '../server/canvas/actions.ts'
import type { AgentTask } from '../shared/types.ts'
import type { ResolvedMentions } from '../shared/personMentions.ts'

it('keeps the public action types aligned with the functions that use them', () => {
  expectTypeOf<typeof agentWorkOf>().returns.resolves.toEqualTypeOf<
    Map<string, { agents: CanvasAgent[]; active: AgentTask[] }>
  >()
  expectTypeOf<typeof nextWork>().returns.resolves.toEqualTypeOf<NextWork | undefined>()
  expectTypeOf<typeof planRepoCards>().parameter(1).toEqualTypeOf<RepoImportInput>()
  expectTypeOf<typeof addRepoCards>().parameter(1).toEqualTypeOf<RepoImportInput>()
  expectTypeOf<typeof addElementComment>()
    .parameter(1)
    .toEqualTypeOf<FrameAnchorInput & { text: string; mentions?: ResolvedMentions }>()
  expectTypeOf<typeof restoreFrameVersion>().returns.toEqualTypeOf<RestoredFrame | undefined>()
})
