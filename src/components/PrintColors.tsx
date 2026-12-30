import { useEffect, useState } from 'react'
import type { Cmyk } from '../../shared/cmyk'
import { api } from '../lib/api'
import { useStore } from '../lib/store'
import { useT } from '../lib/i18n'
import { Input } from './ui/input'

/**
 * The print export's color list: every solid color the chosen frames use, each
 * with the inks it prints with. Typing inks puts the color in the canvas's print
 * color map (shared/printColors.ts), so it prints exactly that, here and in every
 * later export, with no token; left empty, it is converted through the profile.
 */

type Loaded = Awaited<ReturnType<typeof api.printColors>>

const INKS = ['c', 'm', 'y', 'k'] as const

export type InkWrite = (signal: AbortSignal) => Promise<boolean>

export function PrintColors({
  canvasId,
  frameIds,
  queueSave,
}: {
  canvasId: string
  frameIds: readonly string[]
  queueSave?: (hex: string, write: InkWrite) => Promise<boolean>
}) {
  const t = useT()
  const key = frameIds.join(',')
  const [loaded, setLoaded] = useState<{ key: string; data: Loaded } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const live = useStore((s) => s.canvas?.printColors)
  useEffect(() => {
    let alive = true
    api.printColors(canvasId, key ? key.split(',') : []).then(
      (data) => alive && setLoaded({ key, data }),
      () => alive && setError(t('panels.exportPrintColorsFailed')),
    )
    return () => {
      alive = false
    }
  }, [canvasId, key, t])

  const data = loaded?.key === key ? loaded.data : null
  const map = live ?? data?.printColors ?? []

  function save(hex: string, cmyk: Cmyk | null) {
    // A click on Download blurs the last ink field. Finish its write before fetching the PDF.
    if (!queueSave) return Promise.resolve(false)
    return queueSave(hex, async (signal) => {
      const store = useStore.getState()
      if (store.canvas?.id !== canvasId) return false
      const next = (store.canvas.printColors ?? map).filter((entry) => entry.hex !== hex)
      if (cmyk) next.push({ hex, cmyk })
      try {
        const saved = await api.setPrintColors(canvasId, next, signal)
        if (signal.aborted) return false
        if (useStore.getState().canvas?.id === canvasId) store.setPrintColorsLocal(saved.printColors)
        return true
      } catch {
        return false
      }
    })
  }

  if (!data)
    return <p className="mt-3 px-0.5 text-caption text-ink-faint">{error ?? t('panels.exportPrintColorsLoading')}</p>
  return (
    <section className="mt-5" aria-label={t('panels.exportPrintColors')}>
      <h3 className="text-lead font-medium text-ink">{t('panels.exportPrintColors')}</h3>
      {queueSave && <p className="mt-1 text-caption text-ink-soft">{t('panels.exportPrintColorsHint')}</p>}
      {data.colors.length === 0 ? (
        <p className="mt-2 px-0.5 text-caption text-ink-faint">{t('panels.exportPrintColorsNone')}</p>
      ) : (
        <div className="mt-2 space-y-1 p-px">
          {data.colors.map(({ hex }) => {
            const mapped = map.find((color) => color.hex === hex)
            return (
              <div
                key={hex}
                role="group"
                aria-label={hex}
                className="flex max-w-[408px] flex-wrap items-center gap-x-2.5 gap-y-1.5 py-1 sm:gap-x-4"
              >
                <span className="flex items-center gap-1.5 sm:gap-2">
                  <span className="size-4 shrink-0 rounded-tag shadow-ring" style={{ background: hex }} />
                  <span className="font-mono text-caption text-ink">{hex}</span>
                </span>
                <InkFields disabled={!queueSave} cmyk={mapped?.cmyk ?? null} onCommit={(cmyk) => save(hex, cmyk)} />
              </div>
            )
          })}
        </div>
      )}
      {error && <p className="mt-2 px-0.5 text-caption text-accent-ink">{error}</p>}
    </section>
  )
}

/** Four ink fields; all empty means "convert this color". Commits when focus leaves the row. */
function InkFields({
  cmyk,
  onCommit,
  disabled,
}: {
  disabled: boolean
  cmyk: Cmyk | null
  onCommit: (cmyk: Cmyk | null) => Promise<boolean>
}) {
  const t = useT()
  const [draft, setDraft] = useState<Record<keyof Cmyk, string> | null>(null)
  const values = draft ?? {
    c: String(cmyk?.c ?? ''),
    m: String(cmyk?.m ?? ''),
    y: String(cmyk?.y ?? ''),
    k: String(cmyk?.k ?? ''),
  }

  async function commit() {
    if (!draft) return
    const ink = (key: keyof Cmyk) => Math.min(100, Math.max(0, Number(draft[key]) || 0))
    const empty = INKS.every((key) => draft[key] === '')
    const saved = await onCommit(empty ? null : { c: ink('c'), m: ink('m'), y: ink('y'), k: ink('k') })
    // A reply only acknowledges the draft it sent. Edits made while saving stay in the same focused input.
    if (saved) setDraft((current) => (current === draft ? null : current))
  }
  return (
    <span
      className="grid min-w-[204px] flex-1 grid-cols-4 gap-1 sm:gap-1.5"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) void commit()
      }}
    >
      {INKS.map((ink) => (
        <label
          key={ink}
          className="flex h-8 min-w-0 items-center gap-0.5 rounded-control bg-paper-deep px-1 focus-within:ring-1 focus-within:ring-ink-faint sm:gap-1 sm:px-2"
        >
          <span className="font-mono text-caption text-ink-faint uppercase">{ink}</span>
          <Input
            type="number"
            disabled={disabled}
            variant="bare"
            inputSize="sm"
            min={0}
            max={100}
            className="min-w-0 flex-1 [appearance:textfield] text-right font-mono tabular-nums desktop:text-caption [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
            placeholder="–"
            aria-label={t('panels.exportPrintInk', { ink: ink.toUpperCase() })}
            value={values[ink]}
            onChange={(e) => setDraft({ ...values, [ink]: e.target.value })}
            onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
          />
        </label>
      ))}
    </span>
  )
}
