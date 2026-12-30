import { useEffect, useState } from 'react'
import type { ModelAccountKind, ModelCatalog } from '../../../shared/api/modelAccounts'
import { api } from '../../lib/api'
import { useStore } from '../../lib/store'

/** Return null for an outdated catalog so the picker can fall back to its curated menu. */
export function useAgentModels(kind: ModelAccountKind | undefined, wanted: boolean): ModelCatalog | null {
  const generation = useStore((state) => state.allowanceVersion)
  const [loaded, setLoaded] = useState<{ kind: ModelAccountKind; generation: number; catalog: ModelCatalog }>()
  useEffect(() => {
    if (!kind || !wanted) return
    let stale = false
    api.agentModels(kind).then(
      (catalog) => {
        if (!stale) setLoaded({ kind, generation, catalog })
      },
      () => {},
    )
    return () => {
      stale = true
    }
  }, [kind, wanted, generation])
  return loaded && loaded.kind === kind && loaded.generation === generation ? loaded.catalog : null
}

/** Rotating a key can change the available models without changing the account kind. */
export function useAgentCatalogs(
  kinds: readonly ModelAccountKind[],
  generation: number,
): Partial<Record<ModelAccountKind, ModelCatalog>> {
  const key = kinds.join(',')
  const [loaded, setLoaded] = useState<{
    key: string
    generation: number
    catalogs: Partial<Record<ModelAccountKind, ModelCatalog>>
  }>()
  useEffect(() => {
    if (!key) return
    let stale = false
    const wanted = key.split(',') as ModelAccountKind[]
    void Promise.all(
      wanted.map((kind) =>
        api.agentModels(kind).then(
          (catalog) => [kind, catalog] as const,
          () => undefined,
        ),
      ),
    ).then((entries) => {
      if (stale) return
      const catalogs: Partial<Record<ModelAccountKind, ModelCatalog>> = {}
      for (const entry of entries) if (entry) catalogs[entry[0]] = entry[1]
      setLoaded({ key, generation, catalogs })
    })
    return () => {
      stale = true
    }
  }, [key, generation])
  return loaded && loaded.key === key && loaded.generation === generation ? loaded.catalogs : {}
}
