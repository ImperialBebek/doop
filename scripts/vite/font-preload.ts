import type { Plugin } from 'vite'

// The hashed font URL is only available after bundling. Preload it before the browser discovers it through CSS.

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
