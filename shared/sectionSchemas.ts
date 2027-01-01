import { z } from 'zod'
import { isTokenName } from './designTokens.ts'
import { validSectionMoves } from './sectionMoves.ts'
import { finite } from './schemaFields.ts'
import { MAX_SECTION_RADIUS } from './sectionGeometry.ts'
import { MAX_SECTIONS } from './sectionWrites.ts'

const position = finite.min(-1_000_000).max(1_000_000)
const token = z.string().refine(isTokenName)
const hex = z.string().regex(/^#[0-9a-f]{6}$/i)
export const sectionDisplayName = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .refine((s) => !s.includes('\u0000') && !/\p{Cs}/u.test(s), 'invalid display name')
export const section = z.object({
  id: z.string().regex(/^[\w-]{1,40}$/),
  name: sectionDisplayName,
  x: position,
  y: position,
  width: position.positive(),
  height: position.positive(),
  color: hex.optional(),
  colorToken: token.optional(),
  colorTokenOpacity: finite.min(0).max(100).optional(),
  fillOpacity: finite.min(0).max(100).optional(),
  stroke: hex.optional(),
  strokeToken: token.optional(),
  strokeWidth: finite.min(0).max(20).optional(),
  borderRadius: finite.min(0).max(MAX_SECTION_RADIUS).optional(),
  padding: finite.min(0).max(10_000).optional(),
})

export const handoffEdit = z.object({
  status: z.enum(['ready_for_dev', 'completed']).nullable(),
  expectedVersion: z.string().regex(/^[a-f0-9]{64}$/),
  note: z
    .string()
    .trim()
    .max(500)
    .refine((s) => !s.includes('\u0000') && !/\p{Cs}/u.test(s), 'invalid note')
    .optional(),
})

export const restoredSections = z
  .array(section)
  .max(MAX_SECTIONS)
  .refine((sections) => new Set(sections.map((s) => s.id)).size === sections.length, 'duplicate section id')

const change = z
  .object({ before: section.nullable(), after: section.nullable(), index: z.int().min(0).max(MAX_SECTIONS).optional() })
  .refine(
    ({ before, after }) => (before && after ? before.id === after.id : !!(before || after)),
    'expected one section id',
  )

const point = z.object({ x: position, y: position })

export const sectionEdit = z.object({
  frames: z
    .array(z.object({ id: z.string(), before: point, after: point }))
    .refine(validSectionMoves, 'invalid frame positions')
    .default([]),
  changes: z
    .array(change)
    .min(1)
    .max(MAX_SECTIONS)
    .refine(
      (changes) => new Set(changes.map(({ before, after }) => before?.id ?? after?.id)).size === changes.length,
      'duplicate section id',
    ),
})
