/* Share-link roles, shared by the server's access gate and the editor's
   read-only mode. Spec: .context/specs/share-link-roles.md */

/** What a canvas's share link grants people who are not its owner, an
 *  invited member or a member of its workspace. */
export const LINK_ACCESS_LEVELS = ['none', 'view', 'comment', 'edit'] as const
export type LinkAccess = (typeof LINK_ACCESS_LEVELS)[number]

/** What one person may do on a canvas, from least to most. */
export type CanvasRole = 'view' | 'comment' | 'edit'

const RANK: Record<CanvasRole, number> = { view: 0, comment: 1, edit: 2 }

/** A stored or legacy value read back as a level: anything unknown is 'none'. */
export function toLinkAccess(value: unknown): LinkAccess {
  return LINK_ACCESS_LEVELS.find((level) => level === value) ?? 'none'
}

/** The level as a canvas carries it: 'none' (private) is stored as unset. */
export function storedLinkAccess(value: unknown): Exclude<LinkAccess, 'none'> | undefined {
  const level = toLinkAccess(value)
  return level === 'none' ? undefined : level
}

/** Does `role` include everything `need` allows? */
export function roleAllows(role: CanvasRole | null | undefined, need: CanvasRole): boolean {
  return !!role && RANK[role] >= RANK[need]
}

/** The more permissive of two roles; a person's grants only add up. */
export function higherRole(a: CanvasRole | null | undefined, b: CanvasRole | null | undefined): CanvasRole | null {
  if (!a) return b ?? null
  if (!b) return a
  return RANK[a] >= RANK[b] ? a : b
}

/** A role an invite to one canvas may carry. */
export function isCanvasRole(value: unknown): value is CanvasRole {
  return value === 'view' || value === 'comment' || value === 'edit'
}
