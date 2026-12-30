import type { ComponentDef, ComponentSnapshot } from '../../shared/components.ts'
import type { DesignToken } from '../../shared/designTokens.ts'
import { frameRowFields, type FrameRowSource } from '../../shared/frameFields.ts'

/* A frame, a component, one of its earlier revisions and a design token as rows of their
   tables: what a save writes (server/db/writes/) and what moving a canvas back from its
   actor writes (server/canvas/canvasMoves.ts). */

/** A frame's row, with `html` as its HTML (at rest, or '' when the actor holds it). The
 *  fields follow shared/frameFields.ts `frameRowFields`, as an actor's own rows do. */
export function frameRow(frame: FrameRowSource, html: string) {
  return { ...frameRowFields(frame), html }
}

export function componentRow(canvasId: string, def: ComponentDef) {
  return {
    canvasId,
    id: def.id,
    name: def.name,
    description: def.description,
    template: def.template,
    css: def.css,
    rawCss: def.rawCss,
    head: def.head,
    props: def.props,
    slots: def.slots,
    rev: def.rev,
    renderRev: def.renderRev ?? null,
    mainFrameId: def.mainFrameId,
    code: def.code ?? null,
    source: def.source ?? null,
    communityOrigin: def.communityOrigin ?? null,
    status: def.status ?? ('active' as const),
    deletedAt: def.deletedAt ?? null,
    deletedBy: def.deletedBy ?? null,
    createdAt: def.createdAt,
    updatedAt: def.updatedAt,
    updatedBy: def.updatedBy,
  }
}

/** A component of an actor canvas as its row: what lists ask of it. What it renders from is its actor's
 *  alone, like a frame's HTML. */
export function actorComponentRow(canvasId: string, def: ComponentDef) {
  const actorKeeps = { template: '', css: '', rawCss: '', head: [], props: [], slots: [], code: null }
  return { ...componentRow(canvasId, def), ...actorKeeps }
}

export function revisionRows(canvasId: string, componentId: string, history: readonly ComponentSnapshot[]) {
  return history.map((entry) => ({
    canvasId,
    componentId,
    rev: entry.rev,
    renderRev: entry.renderRev ?? null,
    template: entry.template,
    rawCss: entry.rawCss,
    head: entry.head,
    props: entry.props,
    savedAt: entry.savedAt,
    savedBy: entry.savedBy,
  }))
}

export function tokenRow(canvasId: string, token: DesignToken) {
  return {
    canvasId,
    name: token.name,
    type: token.type,
    value: token.value,
    themes: token.themes && Object.keys(token.themes).length ? token.themes : null,
    description: token.description ?? null,
    order: token.order,
    updatedAt: token.updatedAt,
    updatedBy: token.updatedBy,
  }
}
