import { useRef, useState, type ReactNode } from 'react'
import type { Frame } from '../../shared/types'
import { PRO_UPLOAD_BYTES } from '../../shared/billing'
import { api, errorMessage } from '../lib/api'
import { replaceElementImage, type ElementInfo, type StylePatch } from '../lib/frameBridge'
import { imageShellBox, parseObjectViewBox } from '../lib/imageCrop'
import { isLayerLocked } from '../lib/layerEdits'
import { useStore } from '../lib/store'
import { tellEditFailed } from '../lib/tellEditFailed'
import { Button } from './ui/button'
import { ArrowRightIcon, LinkIcon, UploadIcon, XIcon } from './ui/icons'
import { Input } from './ui/input'
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from './ui/popover'
import { PropertyRow } from './ui/property-field'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select'
import { useT, type PlainMessageKey, type Translate } from '../lib/i18n'
import { cn } from '../lib/utils'

type ImageInfo = NonNullable<ElementInfo['image']>

const SIZES: { value: string; label: PlainMessageKey }[] = [
  { value: 'cover', label: 'inspector.imageSizeFill' },
  { value: 'contain', label: 'inspector.imageSizeFit' },
  { value: 'fill', label: 'inspector.imageSizeStretch' },
  { value: 'none', label: 'inspector.imageSizeOriginal' },
]

/** The sizing the dropdown shows: `crop` for a picture framed in crop mode (or sized by hand in CSS). */
function sizeMode(image: ImageInfo) {
  if (image.kind === 'img') return parseObjectViewBox(image.viewBox) ? 'crop' : image.size
  if (image.repeat !== 'no-repeat') return 'tile'
  if (image.size === '100% 100%') return 'fill'
  if (image.size === 'auto' || image.size === 'auto auto') return 'none'
  if (image.size === 'cover' || image.size === 'contain') return image.size
  return 'crop'
}

/** Verify pasted URLs before replacing the current, working image. */
async function checkImageUrl(value: string, t: Translate): Promise<string> {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error(t('inspector.imageUrlInvalid'))
  }
  if (!['https:', 'http:'].includes(url.protocol)) {
    throw new Error(t('inspector.imageUrlProtocol'))
  }
  await new Promise<void>((resolve, reject) => {
    const preview = new Image()
    const finish = (error?: Error) => {
      window.clearTimeout(timer)
      preview.onload = null
      preview.onerror = null
      if (error) reject(error)
      else resolve()
    }
    const timer = window.setTimeout(() => finish(new Error(t('inspector.imageUrlTimeout'))), 10000)
    preview.onload = () => finish()
    preview.onerror = () => finish(new Error(t('inspector.imageUrlLoadFailed')))
    preview.src = url.href
  })
  return url.href
}

export async function resolveImage(frameId: string, selector: string, resolve: () => Promise<string>, t: Translate) {
  const original = useStore.getState().canvas?.frames.find((f) => f.id === frameId)
  if (!original || isLayerLocked(original, selector)) throw new Error(t('inspector.imageNotEditable'))
  const url = await resolve()
  const current = useStore.getState().canvas?.frames.find((f) => f.id === frameId)
  // A path selector can point to a different layer after a remote edit.
  if (!current || current.html !== original.html || isLayerLocked(current, selector)) {
    throw new Error(t('inspector.imageDesignChanged'))
  }
  return url
}

function imageSizes(t: Translate, image: ImageInfo, canCrop: boolean) {
  const mode = sizeMode(image)
  return [
    ...SIZES,
    image.kind === 'img'
      ? { value: 'scale-down', label: 'inspector.imageSizeScaleDown' as const }
      : { value: 'tile', label: 'inspector.imageSizeTile' as const },
    ...((canCrop && image.src) || mode === 'crop' ? [{ value: 'crop', label: 'inspector.cropImage' as const }] : []),
  ].map(({ value, label }) => ({ value, label: t(label) }))
}

export function ImageFill({
  frame,
  selector,
  image,
  apply,
}: {
  frame: Frame
  selector: string
  image: ImageInfo
  apply: (styles: StylePatch) => void
}) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const locked = isLayerLocked(frame, selector)
  async function replace(resolve: () => Promise<string>) {
    const url = await resolveImage(frame.id, selector, resolve, t)
    if (!(await replaceElementImage(frame.id, selector, image, url))) {
      throw new Error(t('inspector.imageNotEditable'))
    }
  }

  return (
    <div className="mb-1.5">
      <ImagePicker
        canvasId={frame.canvasId}
        src={image.src}
        disabled={locked}
        open={open}
        onOpenChange={setOpen}
        onPick={replace}
      >
        <ImageSizing frame={frame} selector={selector} image={image} apply={apply} close={() => setOpen(false)} />
      </ImagePicker>
    </div>
  )
}

export function ImageSizing({
  frame,
  selector,
  image,
  apply,
  close,
  canCrop = true,
}: {
  frame: Frame
  selector: string
  image: ImageInfo
  apply: (styles: StylePatch) => void
  close: () => void
  canCrop?: boolean
}) {
  const t = useT()
  const mode = sizeMode(image)
  const sizes = imageSizes(t, image, canCrop)
  /* Crop opens crop mode on the canvas; any other sizing drops a crop and fits the box afresh. */
  function setSize(value: string) {
    if (isLayerLocked(frame, selector)) return
    if (value === 'crop') {
      if (!image.src || !canCrop) return
      close()
      useStore.getState().requestImageCrop(frame.id, selector)
    } else if (image.kind === 'img') {
      /* a pasted image's crop is its place in its shell: back over the whole of it */
      const uncrop: StylePatch = imageShellBox(frame.html, frame)
        ? { left: '0', top: '0', width: '100%', height: '100%' }
        : {}
      apply({ ...uncrop, 'object-fit': value, 'object-position': null, 'object-view-box': null })
    } else {
      apply({
        'background-size': value === 'fill' ? '100% 100%' : value === 'none' || value === 'tile' ? 'auto' : value,
        'background-repeat': value === 'tile' ? 'repeat' : 'no-repeat',
        'background-position': 'center',
      })
    }
  }

  return (
    <>
      <PropertyRow label={t('inspector.sizing')}>
        <Select value={mode} onValueChange={setSize}>
          <SelectTrigger
            aria-label={t('inspector.imageSizing')}
            size="field"
            className="w-full shadow-none! hover:shadow-none!"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="start" onEscapeKeyDown={(e) => e.stopPropagation()}>
            {sizes.map(({ value, label }) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </PropertyRow>
      {/* the menu cannot pick the sizing it already shows, so a crop reopens from here */}
      {canCrop && mode === 'crop' && image.src && (
        <Button variant="ghost" size="sm" className="mt-1.5 w-full" onClick={() => setSize('crop')}>
          {t('inspector.editCrop')}
        </Button>
      )}
    </>
  )
}

type ImageSettingsProps = {
  canvasId: string
  src: string
  disabled?: boolean
  onPick: (resolve: () => Promise<string>) => Promise<void>
  /** offers Remove image while there is one */
  onClear?: () => void
  children?: ReactNode
}

const CHECKERBOARD_STYLE = {
  backgroundImage: 'conic-gradient(var(--sub) 25%, var(--surface) 0 50%, var(--sub) 0 75%, var(--surface) 0)',
  backgroundSize: '16px 16px',
}

/** The image popover: a preview that uploads on click, optional link entry, and the caller's own settings
 *  under it. `onPick` gets a resolver that uploads or checks the source, so the caller can note
 *  what the design looked like before the slow part starts; whatever it throws is shown. */
export function ImagePicker({
  canvasId,
  src,
  label,
  disabled = false,
  className,
  open: controlledOpen,
  onOpenChange,
  onPick,
  onClear,
  children,
}: {
  /** the popover's title and the trigger's name, "Image" by default */
  label?: string
  className?: string
  open?: boolean
  onOpenChange?: (open: boolean) => void
} & ImageSettingsProps) {
  const t = useT()
  const title = label ?? t('inspector.image')
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const open = controlledOpen ?? uncontrolledOpen
  const setOpen = onOpenChange ?? setUncontrolledOpen
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="bare"
          className={cn(
            'h-8 w-full justify-start gap-2 rounded-row bg-sub px-1.5 text-label font-normal text-ink hover:bg-paper-deep data-[state=open]:bg-paper-deep',
            className,
          )}
          aria-label={label ?? t('inspector.imageFill')}
          title={t('inspector.editImageFill')}
          disabled={disabled}
        >
          <span className="size-5 flex-none overflow-hidden rounded-tag bg-surface">
            {src && <img src={src} alt="" className="size-full object-cover" />}
          </span>
          <span className="truncate">{t('inspector.image')}</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent
        side="left"
        align="end"
        sideOffset={24}
        aria-label={t('inspector.imageFillSettings')}
        onEscapeKeyDown={(event) => event.stopPropagation()}
      >
        <div className="flex h-10 items-center justify-between border-b border-line-soft px-3">
          <span className="truncate text-body font-medium">{title}</span>
          <PopoverClose asChild>
            <Button
              variant="bare"
              size="icon-sm"
              className="size-6 text-ink-faint"
              aria-label={t('inspector.closeImageSettings')}
            >
              <XIcon size="rail" />
            </Button>
          </PopoverClose>
        </div>
        <ImageSettings
          canvasId={canvasId}
          src={src}
          disabled={disabled}
          onPick={onPick}
          onClear={
            onClear &&
            (() => {
              onClear()
              setOpen(false)
            })
          }
        >
          {children}
        </ImageSettings>
      </PopoverContent>
    </Popover>
  )
}
export function ImageSettings({
  canvasId,
  src,
  disabled,
  onPick,
  onClear,
  children,
  actions,
}: ImageSettingsProps & { actions?: ReactNode }) {
  const t = useT()
  const input = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState<'upload' | 'url' | null>(null)
  const [error, setError] = useState<string | null>(null)
  // This is a new link, never the existing (possibly embedded) source.
  const [draft, setDraft] = useState<string | null>(null)

  async function pick(source: File | string) {
    if (busy || disabled) return
    setError(null)
    if (typeof source !== 'string' && source.size > PRO_UPLOAD_BYTES) {
      setError(t('inspector.imageTooLarge'))
      return
    }
    setBusy(typeof source === 'string' ? 'url' : 'upload')
    try {
      await onPick(async () =>
        typeof source === 'string' ? checkImageUrl(source, t) : (await api.uploadAsset(canvasId, source)).url,
      )
      setDraft(null)
    } catch (err) {
      const message = errorMessage(err, err instanceof Error ? err.message : t('inspector.imageReplaceFailed'))
      setError(message)
      tellEditFailed(t('inspector.imageReplaceFailed'), { error: err, canvasId, says: message })
    } finally {
      setBusy(null)
    }
  }

  const link =
    draft === null ? (
      <Button
        variant="bare"
        size="sm"
        className={cn('h-7 w-full gap-1.5 bg-sub font-normal text-ink', actions && 'h-[26px]')}
        disabled={!!busy || disabled}
        onClick={() => setDraft('')}
      >
        <LinkIcon size="rail" />
        {t('inspector.useImageLink')}
      </Button>
    ) : (
      <form
        className="flex items-center gap-1.5"
        onSubmit={(event) => {
          event.preventDefault()
          if (draft.trim()) void pick(draft.trim())
        }}
      >
        <Input
          autoFocus
          inputSize="sm"
          aria-label={t('inspector.imageUrl')}
          value={draft}
          onChange={(event) => {
            const value = event.target.value
            const embedded = /^\s*data:/i.test(value)
            setDraft(embedded ? '' : value)
            setError(embedded ? t('inspector.imageUrlProtocol') : null)
          }}
          disabled={!!busy || disabled}
          spellCheck={false}
          placeholder="https://…"
        />
        <Button
          type="submit"
          variant="bare"
          size="icon-sm"
          className="size-8 flex-none rounded-row bg-sub"
          aria-label={t('inspector.applyImageUrl')}
          title={t('inspector.applyImageUrl')}
          disabled={!!busy || disabled || !draft.trim()}
        >
          <ArrowRightIcon size="rail" />
        </Button>
        <Button
          variant="bare"
          size="icon-sm"
          className="size-6 flex-none text-ink-soft"
          aria-label={t('common.cancel')}
          disabled={!!busy}
          onClick={() => {
            setDraft(null)
            setError(null)
          }}
        >
          <XIcon size="rail" />
        </Button>
      </form>
    )

  return (
    <>
      <Input
        ref={input}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml"
        aria-label={t('inspector.chooseReplacementImage')}
        className="hidden"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0]
          event.currentTarget.value = ''
          if (file) void pick(file)
        }}
      />
      <div className="space-y-3 p-3">
        {actions && (
          <fieldset className="flex min-w-0 items-center gap-1.5" disabled={!!busy || disabled}>
            <div className="min-w-0 flex-1">{link}</div>
            {actions}
          </fieldset>
        )}
        <Button
          variant="bare"
          className="group relative flex h-44 w-full overflow-hidden rounded-control bg-sub p-0"
          style={CHECKERBOARD_STYLE}
          aria-label={t('inspector.uploadImage')}
          aria-busy={!!busy || undefined}
          disabled={!!busy || disabled}
          onClick={() => input.current?.click()}
        >
          {src && <img src={src} alt={t('inspector.currentImage')} className="size-full object-contain" />}
          <span
            className={`absolute inset-0 flex items-center justify-center bg-ink/15 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100 [@media(hover:none)]:opacity-100 ${busy || !src ? 'opacity-100' : 'opacity-0'}`}
          >
            <span className="flex h-7 items-center gap-1.5 rounded-row bg-surface px-2.5 text-label font-normal text-ink">
              <UploadIcon size="rail" />
              {busy === 'upload'
                ? t('inspector.uploading')
                : busy === 'url'
                  ? t('inspector.loading')
                  : t('inspector.uploadImage')}
            </span>
          </span>
        </Button>
        {!actions && link}
        {onClear && src && (
          <Button
            variant="bare"
            className="h-7 w-full rounded-row bg-sub text-label font-normal text-ink hover:bg-paper-deep"
            disabled={!!busy || disabled}
            onClick={() => {
              onClear()
            }}
          >
            {t('inspector.removeImage')}
          </Button>
        )}
        {children && (
          <fieldset disabled={!!busy || disabled} className="disabled:opacity-50">
            {children}
          </fieldset>
        )}
        {error && (
          <p role="alert" className="text-caption text-accent-ink">
            {error}
          </p>
        )}
      </div>
    </>
  )
}
