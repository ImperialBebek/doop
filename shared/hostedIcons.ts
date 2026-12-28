/**
 * Iconify hotlinks pointed at Doop's copies of the icons (server/assets/iconProxy.ts serves them at
 * `<origin>/icons/iconify/<prefix>/<name>.svg`). Viewers' browsers loading a canvas full of
 * hotlinked icons burst api.iconify.design, which answers with 429 and leaves icons blank until
 * a reload, so every frame write saves the Doop form, and component templates are read in it.
 */

/* the slash form and Iconify's colon form (`mdi:home.svg`); a query stays as written */
const HOTLINK = /https:\/\/api\.iconify\.design\/([a-z0-9-]+)[/:]([a-z0-9-]+\.svg)/g

/** `html` with its Iconify hotlinks pointed at the copies on `origin`. */
export function hostIconLinks(html: string, origin: string): string {
  return html.includes('api.iconify.design')
    ? html.replace(HOTLINK, (_link, prefix: string, file: string) => `${origin}/icons/iconify/${prefix}/${file}`)
    : html
}
