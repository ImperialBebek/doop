import {
  findComponent,
  stateAtRev,
  type ComponentDef,
  type ComponentIssue,
  type InstanceOverrides,
} from '../components.ts'

export type Revision = Pick<ComponentDef, 'id' | 'name' | 'template' | 'props' | 'rev' | 'renderRev'>

export interface EngineContext {
  /** Exact IDs include deleted components. Names prefer a live definition. */
  find(ref: string): ComponentDef | undefined
  atRev(id: string, rev: number): Revision | undefined
  issues: ComponentIssue[]
  /** Existing assignments survive a change to an enum's options. */
  enumValues?: 'stored' | ((instanceId: string, componentId: string, prop: string) => string | undefined)
  /** On storage reads, preserve the original source in a placeholder if rendering fails. */
  lost?(use: string, ref: string, why: string): string
}

export function contextOfDefs(defs: () => readonly ComponentDef[]): EngineContext {
  return {
    find(ref) {
      return findComponent(defs(), ref)
    },
    atRev(id, rev) {
      const def = defs().find((candidate) => candidate.id === id)
      const state = def && stateAtRev(def, rev)
      if (!def || !state) return undefined
      return state === def ? def : { id, name: def.name, ...state }
    },
    issues: [],
  }
}

/** A missing nested component must preserve the whole outer reference for a later retry. */
export class UnrenderableUse extends Error {
  readonly ref: string
  readonly why: string

  constructor(ref: string, why: string) {
    super(`component “${ref}” cannot be rendered: ${why}`)
    this.ref = ref
    this.why = why

    this.name = 'UnrenderableUse'
  }
}

export interface InstanceState {
  instanceId: string
  componentId: string
  rev: number
  overrides: InstanceOverrides
}
