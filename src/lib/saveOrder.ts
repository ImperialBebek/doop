/* The saves of one frame are sent as they are made, without waiting for each other, and most name no version: the
   last to arrive stands. One the server was too busy for is sent again, by then after saves made later. It must not
   put its older values over theirs, so it goes again with only the fields no later save has taken. */

interface Save {
  fields: object
  state: 'pending' | 'saved' | 'failed'
  answer?: Promise<unknown>
}

/** by frame id, in the order they were made: each save on its way, and those made after it */
const saves = new Map<string, Save[]>()

/** Save `fields` of a frame through `repeat`, which calls what it is given each time the save is to be sent. Where
 *  later saves have taken all of the fields, nothing is sent and the last of them is the answer. A save made
 *  `against` a version goes whole every time: the server refuses it once a later one has landed. */
export function saveInOrder<Fields extends object, Saved>(
  frameId: string,
  fields: Fields,
  against: number | undefined,
  repeat: (send: () => Promise<Saved>) => Promise<Saved>,
  send: (fields: Partial<Fields>) => Promise<Saved>,
): Promise<Saved> {
  const made = saves.get(frameId) ?? []
  saves.set(frameId, made)
  const save: Save = { fields, state: 'pending' }
  made.push(save)
  const answer = repeat(() => {
    if (against !== undefined) return send(fields)
    const later = made.slice(made.indexOf(save) + 1).filter(({ state }) => state !== 'failed')
    const left = Object.entries(fields).filter(([name]) => !later.some((other) => name in other.fields))
    const last = left.length ? undefined : later.at(-1)
    return last ? (last.answer as Promise<Saved>) : send(Object.fromEntries(left) as Partial<Fields>)
  })
  const settle = (state: 'saved' | 'failed') => {
    save.state = state
    while (made[0] && made[0].state !== 'pending') made.shift()
    if (!made.length && saves.get(frameId) === made) saves.delete(frameId)
  }
  save.answer = answer
  answer.then(
    () => settle('saved'),
    () => settle('failed'),
  )
  return answer
}

const placements = new Map<string, Promise<void>>()

export function reserveFrameSave(frameId: string, patch: object) {
  if (placements.has(frameId) || 'x' in patch || 'y' in patch || 'pageId' in patch) return reservePlacement([frameId])
}

export function reservePlacement(ids: string[]) {
  const waiting = new Set(ids.map((id) => placements.get(id)).filter((p) => p !== undefined))
  let release!: () => void
  const done = new Promise<void>((resolve) => {
    release = resolve
  })
  for (const id of ids) placements.set(id, done)
  return {
    ready: waiting.size ? Promise.all(waiting) : undefined,
    finish: () => {
      for (const id of ids) if (placements.get(id) === done) placements.delete(id)
      release()
    },
  }
}
