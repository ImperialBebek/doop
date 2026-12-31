import type { Page } from 'puppeteer-core'

declare global {
  interface Window {
    /** per counted component, how many commits rendered it since the count was last reset */
    renderCounts: Record<string, number>
  }
}

// Production builds minify component names. Identify each component by a ref to an element it renders.
export async function countRenders(page: Page, components: Record<string, string>): Promise<void> {
  await page.evaluateOnNewDocument((targets: Record<string, string>) => {
    type Hook = { memoizedState?: { current?: unknown } | null; next: Hook } | null
    type Fiber = { tag: number; return: Fiber | null; alternate: Fiber | null; memoizedState: Hook }
    /* FunctionComponent, ForwardRef, SimpleMemoComponent */
    const COMPONENT_TAGS = [0, 11, 15]
    const seen = new WeakSet<object>()
    window.renderCounts = Object.fromEntries(Object.keys(targets).map((name) => [name, 0]))

    function holdsRef(fiber: Fiber, el: Element): boolean {
      for (let hook = fiber.memoizedState; hook; hook = hook.next) if (hook.memoizedState?.current === el) return true
      return false
    }
    function componentOf(el: Element): Fiber | null {
      const key = Object.keys(el).find((k) => k.startsWith('__reactFiber$'))
      let fiber = key ? ((el as unknown as Record<string, Fiber>)[key]?.return ?? null) : null
      let nearest: Fiber | null = null
      for (; fiber; fiber = fiber.return) {
        if (!COMPONENT_TAGS.includes(fiber.tag)) continue
        if (holdsRef(fiber, el)) return fiber
        nearest ??= fiber
      }
      return nearest
    }

    Object.defineProperty(window, '__REACT_DEVTOOLS_GLOBAL_HOOK__', {
      value: {
        supportsFiber: true,
        renderers: new Map(),
        inject: () => 1,
        checkDCE: () => {},
        onScheduleFiberRoot: () => {},
        onCommitFiberUnmount: () => {},
        onPostCommitFiberRoot: () => {},
        onCommitFiberRoot: () => {
          for (const [name, selector] of Object.entries(targets)) {
            const el = document.querySelector(selector)
            const fiber = el && componentOf(el)
            if (!fiber) continue
            const lists = [fiber.memoizedState, fiber.alternate?.memoizedState].filter((list) => !!list)
            if (lists.some((list) => !seen.has(list))) window.renderCounts[name] = (window.renderCounts[name] ?? 0) + 1
            for (const list of lists) seen.add(list)
          }
        },
      },
    })
  }, components)
}

/** How many commits rendered the named component since the counts were last reset. */
export function renderCount(page: Page, name: string): Promise<number> {
  return page.evaluate((name) => window.renderCounts[name] ?? 0, name)
}

export async function resetRenderCounts(page: Page): Promise<void> {
  await page.evaluate(() => {
    for (const name of Object.keys(window.renderCounts)) window.renderCounts[name] = 0
  })
}
