/** canvases whose frames live on actors, loaded or not */
const onActors = new Set<string>()

export function isActorCanvas(canvasId: string): boolean {
  return onActors.has(canvasId)
}

export function setActorCanvas(canvasId: string, onActor: boolean) {
  if (onActor) onActors.add(canvasId)
  else onActors.delete(canvasId)
}

/** Revoking access works from the set known at the start of the request. */
export function actorCanvasIds(): Set<string> {
  return new Set(onActors)
}
