import { bleedSheet } from './bleed'
import { restoreCropBgInClone } from './cropVisibility'
import { isScriptMadeStyle } from './designHead'
import { replayScript } from './replay'
import { clearTimeout, setTimeout } from './timers'
import { stillSheet, vCursorSheet, vOutlineSheet, vSheet } from './sheets'
import { serializeText } from './paragraphs'

/* The document as the design wrote it: the runtime's own marks, tags and
   sheets taken out of a copy, for the editor's save path and for an image
   export of what the person sees. */

/* strip the runtime's own marks from a clone of the document */
function cleanClone(root: HTMLElement): HTMLElement {
  serializeText(root)
  // Remove only our pending loader's clone, preserving design-owned attributes.
  if (replayScript && replayScript.parentNode === document.documentElement) {
    const replayIndex = Array.prototype.indexOf.call(document.documentElement.childNodes, replayScript)
    ;(root.childNodes[replayIndex] as ChildNode).remove()
  }
  const boot = root.querySelector('script[data-v-boot]')
  if (boot && boot.parentNode) boot.parentNode.removeChild(boot)
  const es = root.querySelector('style[data-v-edit]')
  if (es && es.parentNode) es.parentNode.removeChild(es)
  for (const ran of root.querySelectorAll('[data-v-ran]')) ran.removeAttribute('data-v-ran')
  for (const marked of root.querySelectorAll('[data-v-active],[data-v-hover]')) {
    marked.removeAttribute('contenteditable')
    marked.removeAttribute('data-v-active')
    marked.removeAttribute('data-v-hover')
  }
  root.querySelectorAll('[data-v-path-hidden]').forEach((el) => {
    el.removeAttribute('data-v-path-hidden')
  })
  restoreCropBgInClone(root)
  root.querySelectorAll('[data-v-crop-hidden]').forEach((el) => {
    el.removeAttribute('data-v-crop-hidden')
  })
  root.querySelectorAll('[data-v-crop-bg-hidden]').forEach((el) => {
    el.removeAttribute('data-v-crop-bg-hidden')
  })
  root.querySelectorAll('[data-v-proto-flash]').forEach((el) => {
    el.removeAttribute('data-v-proto-flash')
  })
  root.style.removeProperty('zoom') // crisp-render zoom is ours, not the design's
  if (!root.getAttribute('style')) root.removeAttribute('style')
  return root
}

/** A copy of the document as it is saved. */
export function savedDocument(): HTMLElement {
  const root = document.documentElement.cloneNode(true) as HTMLElement
  dropScriptMadeStyles(root)
  return cleanClone(root)
}

/* A style a design script wrote into the head is what that script makes
   when the page loads, not part of the design: saved, it would come back as
   a stale copy beside the one the script makes again (Tailwind's Play CDN
   writes its whole generated stylesheet). The clone's head lines up with
   the live one node for node, so the live head says which to drop. */
function dropScriptMadeStyles(root: HTMLElement): void {
  const head = root.querySelector('head')
  if (!head) return
  const live = document.head.childNodes
  const drop: ChildNode[] = []
  for (let i = 0; i < live.length; i++) if (isScriptMadeStyle(live[i]!)) drop.push(head.childNodes[i]!)
  for (const node of drop) node.remove()
}

function rulesText(sheet: CSSStyleSheet): string | null {
  try {
    const out: string[] = []
    for (const rule of sheet.cssRules) out.push(rule.cssText)
    return out.join('\n')
  } catch {
    return null // a cross-origin sheet keeps its rules to itself
  }
}

/* the runtime's own adopted sheets, which an export leaves out */
function isOwnSheet(sheet: CSSStyleSheet): boolean {
  return (
    sheet === vSheet ||
    sheet === vOutlineSheet ||
    sheet === vCursorSheet ||
    sheet === bleedSheet ||
    sheet === stillSheet
  )
}

/* The document for an image export: what the engine shows that a copy of
   the HTML loses is captured onto the clone first — the pixels of every
   <canvas>, the source the browser picked for each <img>, and the rules
   of every stylesheet as the CSSOM holds them (insertRule, adopted
   sheets), and an image at an object URL as its bytes, which only this
   document can read. Images still loading are waited for first, since
   they have no picked source yet. Resolves null when a canvas will not
   give up its pixels (tainted) or a blob cannot be read, so the parent
   lets the server render instead. Live and clone are walked by the same
   selectors, so they pair by index. */
export function exportSnapshot(): Promise<string | null> {
  return imagesSettled().then(snapshotNow)
}

/* For each image, the source its last load or error event was dispatched
   for. Chromium marks an image complete a task before it fires `load`, so
   between the two an image reads as settled while the design's own load
   handler (one that adds the next image, say) has not run yet. Recorded by
   a capturing listener on the document, which runs ahead of every listener
   on the image itself; keyed by source, since an image whose `src` changes
   (Replace image, a design's script) loads again. */
const dispatchedFor = new WeakMap<HTMLImageElement, string>()

function sourceOf(img: HTMLImageElement): string {
  return img.currentSrc || img.src
}

/* Set up by main.ts before any design markup arrives, so every image's
   event is seen. */
export function installImageEvents(): void {
  const seen = (event: Event): void => {
    if (event.target instanceof HTMLImageElement) dispatchedFor.set(event.target, sourceOf(event.target))
  }
  document.addEventListener('load', seen, true)
  document.addEventListener('error', seen, true)
}

/* How long an image the browser calls complete may take to fire its event
   before the export stops waiting for it: one loaded off the document and
   added afterwards fired its event where the listener could not see it. */
const EVENT_GRACE_MS = 1000

/* An image the export must wait for: still loading, or loaded with its event
   (and so the design's handlers) still to come. An image with no source
   fires nothing; a lazy one may be waiting to be scrolled to. */
function stillPending(img: HTMLImageElement): boolean {
  if (img.loading === 'lazy') return false
  if (!img.complete) return true
  if (!img.hasAttribute('src') && !img.hasAttribute('srcset')) return false
  return dispatchedFor.get(img) !== sourceOf(img)
}

/* Resolves once no image is still on its way. Until an image's bytes are
   in, the browser reports no source for it (`currentSrc` is empty), so a
   snapshot taken then carried a srcset image with no src at all, and an
   object URL as the bare `blob:` address, which the parent cannot fetch. An
   image that failed has settled too: the parent finds that out for itself. */
function imagesSettled(): Promise<unknown> {
  const waits: Promise<void>[] = []
  for (const img of document.querySelectorAll('img')) {
    if (!stillPending(img)) continue
    waits.push(
      new Promise((resolve) => {
        let grace: number | null = null
        const settled = (): void => {
          img.removeEventListener('load', settled)
          img.removeEventListener('error', settled)
          clearTimeout(grace)
          resolve()
        }
        img.addEventListener('load', settled)
        img.addEventListener('error', settled)
        /* complete already: its event is due, but never wait on it for good */
        if (img.complete)
          grace = setTimeout(() => {
            /* counted as fired, so the next look does not wait on it again */
            dispatchedFor.set(img, sourceOf(img))
            settled()
          }, EVENT_GRACE_MS)
      }),
    )
  }
  /* a design's own load handler may have added another image: look again */
  return waits.length ? Promise.all(waits).then(imagesSettled) : Promise.resolve()
}

function snapshotNow(): Promise<string | null> {
  const live = document.documentElement
  const root = live.cloneNode(true) as HTMLElement
  const reads: Promise<void>[] = []
  const imgs = live.querySelectorAll('img')
  const imgClones = root.querySelectorAll('img')
  for (let i = 0; i < imgs.length; i++) {
    const clone = imgClones[i]!
    const src = imgs[i]!.currentSrc
    if (src) clone.setAttribute('src', src)
    clone.removeAttribute('srcset')
    clone.removeAttribute('sizes')
    /* an object URL names bytes only this document can reach. Chromium
       leaves currentSrc empty until the image has loaded, so one still
       loading (a script has just made it) is known by its src. */
    const objectUrl = src || imgs[i]!.src
    if (objectUrl.indexOf('blob:') === 0) reads.push(readBlobUrl(objectUrl, clone))
  }
  root.querySelectorAll('picture > source').forEach((source) => {
    source.remove()
  })
  const canvases = live.querySelectorAll('canvas')
  const canvasClones = root.querySelectorAll('canvas')
  for (let c = 0; c < canvases.length; c++) {
    const painted = document.createElement('img')
    try {
      painted.setAttribute('src', canvases[c]!.toDataURL())
    } catch {
      return Promise.resolve(null)
    }
    for (const attr of canvasClones[c]!.attributes) painted.setAttribute(attr.name, attr.value)
    canvasClones[c]!.replaceWith(painted)
  }
  const styles = live.querySelectorAll('style')
  const styleClones = root.querySelectorAll('style')
  const links = live.querySelectorAll('link')
  const linkClones = root.querySelectorAll('link')
  for (const sheet of document.styleSheets) {
    const owner = sheet.ownerNode
    const text = owner ? rulesText(sheet) : null
    if (text === null) continue
    if (owner!.nodeName === 'STYLE') {
      const styleClone = styleClones[Array.prototype.indexOf.call(styles, owner)]
      if (styleClone) styleClone.textContent = text
    } else if (owner!.nodeName === 'LINK') {
      const linkClone = linkClones[Array.prototype.indexOf.call(links, owner)]
      if (!linkClone) continue
      const inlined = document.createElement('style')
      const media = (owner as HTMLLinkElement).media
      if (media) inlined.setAttribute('media', media)
      inlined.textContent = text
      linkClone.replaceWith(inlined)
    }
  }
  for (const sheet of document.adoptedStyleSheets || []) {
    if (isOwnSheet(sheet)) continue // the runtime's own
    const adoptedText = rulesText(sheet)
    if (adoptedText === null) continue
    const adoptedStyle = document.createElement('style')
    adoptedStyle.textContent = adoptedText
    ;(root.querySelector('head') || root).appendChild(adoptedStyle)
  }
  /* cleaned now, while live and clone still match (a replay retry could
     add its loader to the live document during the reads); the reads only
     set src on image clones the cleaning leaves alone */
  cleanClone(root)
  return Promise.all(reads).then(
    () => '<!doctype html>\n' + root.outerHTML,
    () => null,
  )
}

function readBlobUrl(src: string, clone: Element): Promise<void> {
  return fetch(src)
    .then((res) => res.blob())
    .then(
      (blob) =>
        new Promise<void>((resolve, reject) => {
          const reader = new FileReader()
          reader.onload = () => {
            clone.setAttribute('src', reader.result as string)
            resolve()
          }
          reader.onerror = () => {
            reject(reader.error ?? new Error('the image could not be read'))
          }
          reader.readAsDataURL(blob)
        }),
    )
}
