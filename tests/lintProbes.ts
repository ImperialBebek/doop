/**
 * Probe files for the lint rules that came over from ESLint (.context/LINT.md): undefined names in
 * plain JavaScript, `process.env` in the server, isolated functions and the component layer. Each probe is a path
 * laid out like the repo, its source, and every report expected in it as `line: message`. ESLint reported exactly
 * these on exactly these files before it was removed, so a probe that changes its answer is a change in coverage.
 * Two things differ from ESLint's run, both marked where they are probed: a disable comment names a rule as oxlint
 * knows it (`eslint-js/no-restricted-syntax`, `doop/isolated-functions`), and a `global` comment declares nothing.
 */
export type LintProbe = [file: string, source: string, reports: string[]]

const undef = (line: number, name: string) => `${line}: '${name}' is not defined.`

const ENV = 'Read environment variables through `env` from server/env.ts, which validates them at boot.'
const env = (line: number) => `${line}: ${ENV}`

const SELECTOR =
  'matches selector "CallExpression[callee.property.name=/^(evaluate|evaluateHandle|evaluateOnNewDocument|waitForFunction|\\\\$eval|\\\\$\\\\$eval)$/] > :function"'
const PAGE_EVALUATE = 'callee of method named "page.evaluate"'
const MARKED = 'follows comment "@isolated"'
const thisIn = (line: number) =>
  `${line}: Unexpected \`this\` in isolated function. Function is isolated because: ${MARKED}.`
const outside = (line: number, name: string, reason: string) =>
  `${line}: Variable ${name} not defined in scope of isolated function. Function is isolated because: ${reason}.`

const RAW =
  'Compose the primitives in src/components/ui (Button, IconButton, Pressable, Input, SearchField, Textarea, Select…) instead of a raw element.'
const SCALE =
  'Use the named type scale (text-micro … text-display) and corner shapes (rounded-row/control/pill/card/panel) from .context/DESIGN.md, not an arbitrary size.'
const STOCK_TYPE =
  "Use the named type scale (text-micro … text-display) from .context/DESIGN.md, not Tailwind's stock sizes: text-xs is text-label or text-caption, text-sm is text-body or text-copy, text-lg is text-lead or text-heading."
const STOCK_RADIUS =
  "Use the named corner shapes (rounded-row/control/pill/card/panel) from .context/DESIGN.md, not Tailwind's stock radii (rounded, rounded-sm/md/lg/xl)."
const LINE =
  'Each step of the type scale carries its own line height and tracking; drop leading-[…] and tracking-[…] (a leading modifier such as text-body/4 is the one adjustment, per .context/DESIGN.md).'
const WEIGHT =
  'Use 400 for text and font-medium for labels, buttons and emphasis; font-semibold is for card and modal headings only, and nothing goes heavier (.context/DESIGN.md).'
const COLOR =
  'Use a color token (bg-line, text-ink-soft, bg-brand, bg-success, border-line…) from .context/DESIGN.md, not a hex value: tokens flip with the theme.'
const ROLE =
  'Use Pressable (or Button / IconButton) from src/components/ui instead of role="button" or role="link" on a plain element: it brings the keyboard handling and the focus ring.'

/* ---- undefined names in plain JavaScript ---- */

/* one name a line: what every plain-JS file knows (the language's own globals), then what none does */
const BUILTINS = `export const known = [
  globalThis,
  Promise,
  Map,
  WeakRef,
  AggregateError,
  FinalizationRegistry,
  SharedArrayBuffer,
  Atomics,
  BigInt,
  Intl,
  Reflect,
  Proxy,
  Symbol,
  JSON,
  Math,
  escape,
  encodeURIComponent,
  Iterator,
  Float16Array,
  undefined,
  NaN,
  Infinity,
]
export const unknown = [
  structuredClone,
  queueMicrotask,
  performance,
  navigator,
  require,
  module,
  __dirname,
]
`
const BUILTIN_REPORTS = [
  undef(26, 'structuredClone'),
  undef(27, 'queueMicrotask'),
  undef(28, 'performance'),
  undef(29, 'navigator'),
  undef(30, 'require'),
  undef(31, 'module'),
  undef(32, '__dirname'),
]

/* the names each folder's scripts are given, one a line, then two no folder has */
const NODE_SCRIPT = `process.exitCode = 0
console.log(Buffer.from('a'), new URL('https://doop.design'))
await fetch('https://doop.design')
clearTimeout(setTimeout(() => {}, 1))
clearInterval(setInterval(() => {}, 1))
window.close()
document.title = 'x'
`
const NODE_SCRIPT_REPORTS = [undef(6, 'window'), undef(7, 'document')]

const PUBLIC_SCRIPT = `window.doop = { document, location, history, localStorage, fetch, console }
clearTimeout(setTimeout(function () {}, 1))
matchMedia('(min-width: 1px)')
new URL(location.href)
JSON.stringify([new Date(), Math.PI, new FileReader(), Promise.resolve(), new MutationObserver(function () {})])
navigator.userAgent
process.exit(1)
setInterval(function () {}, 1)
`
const PUBLIC_REPORTS = [undef(6, 'navigator'), undef(7, 'process'), undef(8, 'setInterval')]

const EXTENSION_SCRIPT = `chrome.runtime.sendMessage({})
window.close()
document.title = navigator.userAgent
export const is = (x) =>
  x instanceof Node ||
  x instanceof Element ||
  x instanceof HTMLImageElement ||
  x instanceof HTMLInputElement ||
  x instanceof HTMLTextAreaElement
getComputedStyle(document.body)
new TextEncoder()
console.log(1)
fetch('/x')
process.exit(1)
`
const EXTENSION_REPORTS = [undef(12, 'console'), undef(13, 'fetch'), undef(14, 'process')]

const UNDEF_SHAPES = `import { known } from './known.js'
const local = 1
export function f(param) {
  return known + local + param + arguments.length
}
export const kind = typeof neverDeclared
missing()
written = 1
export const read = alsoMissing.property
export { later }
var later = hoisted()
function hoisted() {
  return 1
}
`
const UNDEF_SHAPE_REPORTS = [undef(7, 'missing'), undef(8, 'written'), undef(9, 'alsoMissing')]

export const NO_UNDEF_PROBES: LintProbe[] = [
  ['tools/builtins.mjs', BUILTINS, BUILTIN_REPORTS],
  ['tools/shapes.js', UNDEF_SHAPES, UNDEF_SHAPE_REPORTS],
  /* a CommonJS file has require, module and exports */
  [
    'tools/common.cjs',
    "const path = require('node:path')\nmodule.exports = { path }\nexports.x = 1\nconsole.log(1)\n",
    [undef(4, 'console')],
  ],
  /* a `global` comment declares nothing (ESLint read it, and reported only line 3): a file's globals are listed in
     .oxlintrc.json */
  [
    'tools/declared.js',
    '/* global DOMParser */\nnew DOMParser()\nnew XMLSerializer()\n',
    [undef(2, 'DOMParser'), undef(3, 'XMLSerializer')],
  ],
  [
    'android/app/src/main/assets/SelectionDOM.js',
    'new DOMParser()\nnew XMLSerializer()\n',
    [undef(2, 'XMLSerializer')],
  ],
  ['ios/Doop/SelectionDOM.js', 'new DOMParser()\nnew XMLSerializer()\n', [undef(2, 'XMLSerializer')]],
  /* and switch the rule off, for the whole file or a line */
  ['tools/off.mjs', '/* eslint-disable no-undef */\nmissing()\n', []],
  ['tools/offLine.mjs', '// eslint-disable-next-line no-undef\nmissing()\nmissing()\n', [undef(3, 'missing')]],
  /* no folder's globals reach a file outside it */
  [
    'plain.js',
    NODE_SCRIPT,
    [
      undef(1, 'process'),
      undef(2, 'console'),
      undef(2, 'Buffer'),
      undef(2, 'URL'),
      undef(3, 'fetch'),
      undef(4, 'clearTimeout'),
      undef(4, 'setTimeout'),
      undef(5, 'clearInterval'),
      undef(5, 'setInterval'),
      ...NODE_SCRIPT_REPORTS,
    ],
  ],
  ['server/worker.mjs', "console.log('x')\n", [undef(1, 'console')]],
  ['android/app/src/main/assets/Probe.js', 'window.x = 1\n', [undef(1, 'window')]],
  ['scripts/probe.mjs', NODE_SCRIPT, NODE_SCRIPT_REPORTS],
  ['scripts/nested/probe.js', NODE_SCRIPT, NODE_SCRIPT_REPORTS],
  ['ios/scripts/probe.mjs', NODE_SCRIPT, NODE_SCRIPT_REPORTS],
  ['desktop/scripts/probe.mjs', NODE_SCRIPT, NODE_SCRIPT_REPORTS],
  ['public/probe.js', PUBLIC_SCRIPT, PUBLIC_REPORTS],
  ['public/nested/probe.js', PUBLIC_SCRIPT, PUBLIC_REPORTS],
  ['chrome-extension/probe.js', EXTENSION_SCRIPT, EXTENSION_REPORTS],
  /* TypeScript has its own check for this */
  ['scripts/typed.ts', 'missing()\n', []],
  ['src/lib/typed.ts', 'missing()\n', []],
  /* built output is not linted */
  ['dist/probe.js', 'missing()\n', []],
  ['public/cli/probe.js', 'missing()\n', []],
  ['cli/dist/probe.js', 'missing()\n', []],
  ['vscode-extension/out/probe.js', 'missing()\n', []],
  ['vscode-extension/dist/probe.js', 'missing()\n', []],
  ['storybook-static/probe.js', 'missing()\n', []],
  ['desktop/src-tauri/target/probe.js', 'missing()\n', []],
  ['desktop/src-tauri-chromium/target/probe.js', 'missing()\n', []],
]

/* ---- process.env in the server ---- */

const ENV_READS = `export const a = process.env.PORT
export const { HOME } = process.env
export const all = process.env
export const b = process?.env.PORT
export const c = typeof process.env
export const d = process['env']
export const e = globalThis.process.env
export const f = process.argv
export const g = import.meta.env
const proc = { env: {} }
export const h = proc.env
export function i(process: { env: string }) {
  return process.env
}
`
const ENV_READ_REPORTS = [env(1), env(2), env(3), env(4), env(5), env(13)]

export const PROCESS_ENV_PROBES: LintProbe[] = [
  ['server/reads.ts', ENV_READS, ENV_READ_REPORTS],
  ['server/db/nested/reads.ts', ENV_READS, ENV_READ_REPORTS],
  /* the three files that may */
  ['server/env.ts', ENV_READS, []],
  ['server/models/geminiCloudWorker.ts', ENV_READS, []],
  ['server/models/geminiCloudWorkerMain.ts', ENV_READS, []],
  /* only those three, by path */
  ['server/nested/env.ts', ENV_READS, ENV_READ_REPORTS],
  /* and only the server's TypeScript */
  [
    'server/reads.mjs',
    "export const a = process.env.PORT\nexport const b = process.env['HOME']\n",
    [undef(1, 'process'), undef(2, 'process')],
  ],
  ['shared/reads.ts', ENV_READS, []],
  ['cli/reads.ts', ENV_READS, []],
  ['src/lib/reads.ts', ENV_READS, []],
  ['scripts/reads.ts', ENV_READS, []],
  ['tests/reads.ts', ENV_READS, []],
  /* a line can be let through */
  [
    'server/allowed.ts',
    '// eslint-disable-next-line eslint-js/no-restricted-syntax\nexport const a = process.env.PORT\nexport const b = process.env.HOME\n',
    [env(3)],
  ],
]

/* ---- isolated functions ---- */

const ISOLATED_CALLS = `import type { Page } from 'puppeteer-core'
import { helper, type Shape } from './helper.ts'

const LIMIT = 3
declare const page: Page
declare const frame: Page

export async function run(local: number) {
  await page.evaluate(() => helper())
  await page.evaluate((n) => n + LIMIT, 1)
  await page.evaluate(() => local)
  await frame.evaluate(function () {
    return LIMIT
  })
  await frame.evaluateHandle(() => LIMIT)
  await frame.evaluateOnNewDocument(() => LIMIT)
  await frame.waitForFunction(() => LIMIT)
  await frame.$eval('a', (el) => el.id + LIMIT)
  await frame.$$eval('a', (els) => els.length + LIMIT)
  await frame.evaluate((n) => n, () => LIMIT)
  await frame.evaluate(() => process.pid)
  await frame.evaluate(function () {
    return this
  })
  await page.evaluate(function () {
    return this
  })
}

export async function fine(local: number) {
  await page.evaluate(() => document.title + window.innerWidth + navigator.userAgent)
  await page.evaluate((n) => {
    const twice = (x: number) => x * 2
    const shape = { n } as unknown as Shape
    console.log(shape, new Promise(() => {}), setTimeout, JSON, Math.max(1, 2), typeof helper)
    return twice(n)
  }, local)
  await page.evaluate(helper)
  await frame.goto(String(LIMIT))
  await frame.click(String(local))
  const notACall = { evaluate: () => LIMIT }
  return [notACall, (() => LIMIT)(), [1].map((n) => n + LIMIT)]
}
`
const ISOLATED_CALL_REPORTS = [
  outside(9, 'helper', PAGE_EVALUATE),
  outside(10, 'LIMIT', PAGE_EVALUATE),
  outside(11, 'local', PAGE_EVALUATE),
  outside(13, 'LIMIT', SELECTOR),
  outside(15, 'LIMIT', SELECTOR),
  outside(16, 'LIMIT', SELECTOR),
  outside(17, 'LIMIT', SELECTOR),
  outside(18, 'LIMIT', SELECTOR),
  outside(19, 'LIMIT', SELECTOR),
  outside(20, 'LIMIT', SELECTOR),
  outside(21, 'process', SELECTOR),
  `23: Unexpected \`this\` in isolated function. Function is isolated because: ${SELECTOR}.`,
  `26: Unexpected \`this\` in isolated function. Function is isolated because: ${PAGE_EVALUATE}.`,
  /* `typeof` reads the name too */
  outside(35, 'helper', PAGE_EVALUATE),
]

const ISOLATED_MARKS = `const LIMIT = 3

/** @isolated - runs in the page */
export function a() {
  return LIMIT
}

/**
 * @isolated - runs in the page,
 * over two lines
 */
export const b = () => LIMIT

/** @isolated */
function c() {
  return LIMIT
}

// @isolated
const d = function () {
  return LIMIT
}

export const handlers = {
  /** @isolated - a method's value */
  e: () => LIMIT,
}

/** @isolated - uses only its arguments and the page */
export function ok(n: number) {
  return n + document.body.childElementCount
}

/** Not isolated: the marker has to open the comment (@isolated). */
export function f() {
  return LIMIT
}

/** @isolated: a colon is not the separator */
export function g() {
  return LIMIT
}

export const used = [c, d]
`
const ISOLATED_MARK_REPORTS = [
  outside(5, 'LIMIT', MARKED),
  outside(12, 'LIMIT', MARKED),
  outside(16, 'LIMIT', MARKED),
  outside(21, 'LIMIT', MARKED),
  outside(26, 'LIMIT', MARKED),
]

/* the calls the rule knows without being told, and what an isolated function may not reach */
const ISOLATED_REACH = `declare function makeSynchronous<T>(fn: () => T): () => T
declare function workerize<T>(fn: () => T): () => T
declare const browser: { execute(fn: () => unknown, other?: () => unknown): void; scripting: Scripting }
declare const chrome: { scripting: Scripting }
declare const other: { scripting: Scripting; evaluate: number }
interface Scripting {
  executeScript(options: { func: () => unknown; target?: () => unknown }): void
}
declare namespace Shapes {
  type Box = { n: number }
}
const LIMIT = 3
const name = 'shadows a browser global'

export const a = makeSynchronous(() => LIMIT)
export const b = workerize(() => LIMIT)
browser.execute(() => LIMIT)
browser.execute(
  () => 1,
  () => LIMIT,
)
chrome.scripting.executeScript({ func: () => LIMIT })
browser.scripting.executeScript({ func: () => LIMIT, target: () => LIMIT })
other.scripting.executeScript({ func: () => LIMIT })

/** @isolated - what it may not reach */
export function reach(this: unknown, n: number) {
  location = 'https://doop.design' as unknown as Location
  onload = null
  document = null as unknown as Document
  const arrow = () => this
  function own(this: unknown) {
    return this
  }
  class Local extends (this as never) {
    [String(this)] = 1
    method() {
      return [this, super.toString()]
    }
  }
  const box = { n } as Shapes.Box
  const typed: typeof LIMIT = 3
  return [arrow, own, Local, box, typed, name, other.evaluate]
}
`
const ISOLATED_REACH_REPORTS = [
  outside(15, 'LIMIT', 'callee of function named "makeSynchronous"'),
  outside(16, 'LIMIT', 'callee of function named "workerize"'),
  outside(17, 'LIMIT', 'callee of method named "browser.execute"'),
  outside(22, 'LIMIT', 'property "func" passed to "chrome.scripting.executeScript"'),
  outside(23, 'LIMIT', 'property "func" passed to "browser.scripting.executeScript"'),
  /* a global the browser lets a page assign (`location`, `onload`) may be assigned; any other may only be read */
  outside(30, 'document', `${MARKED} (global variable is not writable)`),
  /* `this` is the caller's in an arrow function, a class's heritage and its computed keys */
  thisIn(31),
  thisIn(35),
  thisIn(36),
  /* a namespace is a value of the file; a type is not */
  outside(41, 'Shapes', MARKED),
  outside(43, 'name', MARKED),
  outside(43, 'other', MARKED),
]

export const ISOLATED_PROBES: LintProbe[] = [
  ['server/isolatedReach.ts', ISOLATED_REACH, ISOLATED_REACH_REPORTS],
  [
    'server/isolatedSuper.ts',
    'declare const page: { evaluate(fn: () => unknown): void }\nclass Base {\n  x = 1\n}\nexport class Child extends Base {\n  run() {\n    page.evaluate(() => super.x)\n  }\n}\n',
    [`7: Unexpected \`super\` in isolated function. Function is isolated because: ${PAGE_EVALUATE}.`],
  ],
  /* a `global` comment declares nothing, as in plain JavaScript (ESLint read it, and reported nothing here) */
  [
    'server/isolatedGlobal.ts',
    '/* global fromThePage */\n/** @isolated - names a global of its own */\nexport const a = () => fromThePage\n',
    [outside(3, 'fromThePage', MARKED)],
  ],
  ['server/isolatedCalls.ts', ISOLATED_CALLS, ISOLATED_CALL_REPORTS],
  ['server/integrations/storybook/isolatedCalls.ts', ISOLATED_CALLS, ISOLATED_CALL_REPORTS],
  ['shared/isolatedCalls.ts', ISOLATED_CALLS, ISOLATED_CALL_REPORTS],
  ['cli/isolatedCalls.ts', ISOLATED_CALLS, ISOLATED_CALL_REPORTS],
  ['server/isolatedMarks.ts', ISOLATED_MARKS, ISOLATED_MARK_REPORTS],
  ['shared/isolatedMarks.ts', ISOLATED_MARKS, ISOLATED_MARK_REPORTS],
  ['cli/doop/isolatedMarks.ts', ISOLATED_MARKS, ISOLATED_MARK_REPORTS],
  /* only those three folders, and only their TypeScript */
  ['src/lib/isolatedCalls.ts', ISOLATED_CALLS, []],
  ['src/lib/isolatedMarks.ts', ISOLATED_MARKS, []],
  ['tests/isolatedCalls.ts', ISOLATED_CALLS, []],
  ['scripts/isolatedMarks.ts', ISOLATED_MARKS, []],
  [
    'server/isolatedOff.ts',
    'declare const page: { evaluate(fn: () => number): Promise<number> }\nconst LIMIT = 3\n// eslint-disable-next-line doop/isolated-functions\nexport const a = page.evaluate(() => LIMIT)\nexport const b = page.evaluate(() => LIMIT)\n',
    [outside(5, 'LIMIT', PAGE_EVALUATE)],
  ],
]

/* ---- the component layer ---- */

/** A screen whose third line is `jsx`. */
function screen(jsx: string): string {
  return `export const Probe = ({ on }: { on: boolean }) => (\n  <div>\n    ${jsx}\n  </div>\n)\n`
}

/** [what it shows, the JSX, the messages reported on it] */
const COMPONENT_LAYER_CASES: [name: string, jsx: string, messages: string[]][] = [
  ['raw button', '<button />', [RAW]],
  ['raw input', '<input />', [RAW]],
  ['raw select', '<select />', [RAW]],
  ['raw textarea', '<textarea />', [RAW]],
  ['raw button with children', '<button type="button">x</button>', [RAW]],
  ['stock type size', '<p className="text-sm" />', [STOCK_TYPE]],
  ['stock type size behind a variant', '<p className="md:text-2xl" />', [STOCK_TYPE]],
  ['stock type size in a template literal', '<p className={`x ${on ? "text-lg" : ""}`} />', [STOCK_TYPE]],
  ['stock type size in a template chunk', '<p className={`text-xs ${on ? "a" : "b"}`} />', [STOCK_TYPE]],
  ['stock type size after !', '<p className="!text-base" />', [STOCK_TYPE]],
  ['stock type size behind an arbitrary variant', '<p className="[&>svg]:text-xl" />', [STOCK_TYPE]],
  ['stock type size with a leading modifier', '<p className="text-sm/5" />', [STOCK_TYPE]],
  ['stock type size in cn()', '<p className={cn("a", on && "text-xs")} />', [STOCK_TYPE]],
  ['stock type size in an object key', '<p className={cn({ "text-sm": on })} />', [STOCK_TYPE]],
  ['stock type size outside a class name', '<p title="text-sm" />', [STOCK_TYPE]],
  ['two stock sizes in one string', '<p className="text-sm text-lg" />', [STOCK_TYPE]],
  ['stock radius', '<p className="rounded-lg" />', [STOCK_RADIUS]],
  ['stock side radius', '<p className="rounded-t-md" />', [STOCK_RADIUS]],
  ['stock corner radius', '<p className="rounded-tl-2xl" />', [STOCK_RADIUS]],
  ['bare rounded', '<p className="rounded" />', [STOCK_RADIUS]],
  ['bare side radius', '<p className="hover:rounded-t" />', [STOCK_RADIUS]],
  ['arbitrary leading', '<p className="leading-[1.4]" />', [LINE]],
  ['arbitrary tracking', '<p className="tracking-[0.1em]" />', [LINE]],
  ['bold', '<p className="font-bold" />', [WEIGHT]],
  ['extrabold', '<p className="font-extrabold" />', [WEIGHT]],
  ['black', '<p className="font-black" />', [WEIGHT]],
  ['arbitrary weight', '<p className="font-[650]" />', [WEIGHT]],
  ['hex background', '<p className="bg-[#fff]" />', [COLOR]],
  ['hex text color', '<p className="text-[#fff]" />', [COLOR]],
  ['hex border', '<p className="border-[#fff]" />', [COLOR]],
  ['arbitrary text size', '<p className="text-[13px]" />', [SCALE]],
  ['arbitrary radius', '<p className="rounded-[3px]" />', [SCALE]],
  ['arbitrary side radius', '<p className="rounded-tl-[3px]" />', [SCALE]],
  ['arbitrary size in a template chunk', '<p className={`${on ? "a" : "b"} text-[13px]`} />', [SCALE]],
  ['two rules in one string', '<p className="text-sm rounded-lg font-bold" />', [STOCK_TYPE, STOCK_RADIUS, WEIGHT]],
  ['role="button"', '<div role="button" />', [ROLE]],
  ['role="link"', '<span role="link" />', [ROLE]],
  ["role={'button'}", "<div role={'button'} />", [ROLE]],
  ['role={"link"}', '<a role={"link"} />', [ROLE]],
  ['role={`link`}', '<span role={`link`} />', [ROLE]],
  ['role={`button`}', '<div role={`button`} />', [ROLE]],
  /* what the rule steers people to, and its near misses */
  [
    'the named scale, shapes, tokens and other roles',
    '<p className="text-body/4 rounded-full rounded-row rounded-control text-smoke font-semibold leading-none text-left bg-brand" />' +
      '<div role="status" /><div role={"dialog"} />',
    [],
  ],
  ['a primitive', '<Button role="button" /><Input /><Select /><Textarea />', []],
  ['a custom element and a member element', '<my-button /><motion.button />', []],
  ['a computed role', '<div role={on ? "button" : undefined} /><div role={`${on}`} /><div role={`button${on}`} />', []],
  ['another attribute', '<div aria-role="button" data-role="link" />', []],
  ['text in the markup', '<p>text-sm rounded-lg font-bold</p>', []],
  [
    'near misses',
    '<p className="text-smoke text-small rounded-none rounded-pill rounded-full font-medium leading-5 tracking-tight bg-[var(--x)] border-line context-sm unrounded" />',
    [],
  ],
  ['a class after a slash', '<p title="/text-sm ./rounded" />', []],
]

const AT_LINE_3 = (messages: string[]) => messages.map((message) => `3: ${message}`)

/* outside JSX: any string or template chunk in a screen's file is read */
const SCREEN_STRINGS = `import { cva } from 'class-variance-authority'

type Size = 'text-sm' | 'big'
type Chunk = \`text-lg\`
export const size: Size = 'big'
export const chunk: Chunk = 'text-lg'
export const button = cva('rounded-control', { variants: { size: { sm: 'rounded-md', lg: \`font-bold \${size}\` } } })
export const n = 5
export const re = /text-sm/
export const Probe = () => <p className={button()} />
`
const SCREEN_STRING_REPORTS = [
  `3: ${STOCK_TYPE}`,
  `4: ${STOCK_TYPE}`,
  `6: ${STOCK_TYPE}`,
  `7: ${STOCK_RADIUS}`,
  `7: ${WEIGHT}`,
]

const RAW_SCREEN = screen('<button className="text-sm" />')
const RAW_SCREEN_REPORTS = [`3: ${RAW}`, `3: ${STOCK_TYPE}`]

export const COMPONENT_LAYER_PROBES: LintProbe[] = [
  ...COMPONENT_LAYER_CASES.map(([name, jsx, messages], index): LintProbe => [
    `src/pages/probe/${index}-${name.replace(/[^a-z]+/gi, '-').replace(/^-|-$/g, '')}.tsx`,
    screen(jsx),
    AT_LINE_3(messages),
  ]),
  ['src/pages/probe/Strings.tsx', SCREEN_STRINGS, SCREEN_STRING_REPORTS],
  /* the three folders of screens, at any depth */
  ['src/pages/Raw.tsx', RAW_SCREEN, RAW_SCREEN_REPORTS],
  ['src/components/Raw.tsx', RAW_SCREEN, RAW_SCREEN_REPORTS],
  ['src/components/canvas/deep/Raw.tsx', RAW_SCREEN, RAW_SCREEN_REPORTS],
  ['src/integrations/storybook/Raw.tsx', RAW_SCREEN, RAW_SCREEN_REPORTS],
  /* a story beside a screen is a screen; the catalogue lives in src/stories */
  ['src/components/Raw.stories.tsx', RAW_SCREEN, RAW_SCREEN_REPORTS],
  ['src/stories/Raw.stories.tsx', RAW_SCREEN, []],
  /* the primitives are where raw elements and exact values belong */
  ['src/components/ui/raw.tsx', RAW_SCREEN, []],
  ['src/components/ui/nested/raw.tsx', RAW_SCREEN, []],
  /* nothing else is a screen */
  ['src/lib/Raw.tsx', RAW_SCREEN, []],
  ['src/hooks/Raw.tsx', RAW_SCREEN, []],
  ['src/Raw.tsx', RAW_SCREEN, []],
  ['src/frame-runtime/Raw.tsx', RAW_SCREEN, []],
  ['tests/Raw.tsx', RAW_SCREEN, []],
  ['src/pages/strings.ts', "export const size = 'text-sm'\n", []],
  ['src/components/strings.ts', "export const size = 'rounded-lg'\n", []],
  /* a line can be let through */
  [
    'src/pages/Allowed.tsx',
    'export const Probe = () => (\n  <div>\n    {/* eslint-disable-next-line eslint-js/no-restricted-syntax */}\n    <button />\n    <select />\n  </div>\n)\n',
    [`5: ${RAW}`],
  ],
]
