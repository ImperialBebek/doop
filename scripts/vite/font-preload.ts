import type { Plugin } from 'vite'

/**
 * Preloads the one font file every page draws its first text in, Inter's latin
 * cut (src/fonts.css), from the built index.html. Without it the browser learns
 * of the file only once the stylesheet is parsed and a rule matches, a round
 * trip later, and the page paints its first text in the fallback face.
 *
 * The file is a Vite asset with a content hash in its name, so the link is
 * written into the HTML after the bundle exists, pointing at the name the build
 * gave it. A build whose index.html cannot find the file fails rather than
 * shipping without the preload. The dev server is left alone: it serves the
 * file from node_modules and nothing there is measured.
 */

const PRELOADED_FONT = 'inter-latin-wght-normal.woff2'

export function fontPreload(): Plugin {
  let base = '/'
  return {
    name: 'doop:font-preload',
    apply: 'build',
    configResolved(config) {
      base = config.base
    },
    transformIndexHtml: {
      order: 'post',
      handler(_html, { path, bundle }) {
        const file = Object.values(bundle ?? {}).find(
          (output) => output.type === 'asset' && output.names.includes(PRELOADED_FONT),
        )
        if (!file) {
          /* other pages built from this config (the test fixtures, Storybook) may not load the fonts */
          if (path === '/index.html') throw new Error(`fontPreload: ${PRELOADED_FONT} is not in the bundle`)
          return
        }
        return [
          {
            tag: 'link',
            attrs: {
              rel: 'preload',
              href: `${base}${file.fileName}`,
              as: 'font',
              type: 'font/woff2',
              crossorigin: true,
            },
            injectTo: 'head',
          },
        ]
      },
    },
  }
}
