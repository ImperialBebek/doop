/* Fast test files, as an oxlint JS plugin (`jsPlugins` in oxlint.config.ts, on tests/**\/*.fast.test.{ts,tsx}).
   A file named *.fast.test.ts runs in vitest's unit-fast project (vite.config.ts) with `isolate: false`: a worker
   imports the modules once and runs file after file on them. So such a file must leave nothing behind that the next
   file would run on, and must not need a fresh module graph of its own:

   - `vi.mock`, `vi.doMock`, `vi.hoisted` and `vi.resetModules` change which module an import gets. vitest clears
     its mock registry between files but keeps the modules it evaluated, so a module imported while one file's mock
     was active keeps that mock in every later file.
   - `vi.stubGlobal`, `vi.stubEnv` and `vi.useFakeTimers` change the process every file in the worker shares.
   - an environment name after `@vitest-environment` (or `@jest-environment`) asks for a DOM environment, which a
     shared worker does not set up per file. vitest looks for it anywhere in the file's text, a string included, so
     the rule does too, with vitest's own pattern.

   The fix is the file's name: without `.fast` it runs in the isolated unit project, where all of these are fine.

   tests/fastTestsLint.fast.test.ts runs it through oxlint. */

const ISOLATED_APIS = new Set(['mock', 'doMock', 'hoisted', 'resetModules', 'stubGlobal', 'stubEnv', 'useFakeTimers'])
/* `vitest` is the same object as `vi` */
const VI_NAMES = new Set(['vi', 'vitest'])
/* what vitest matches in a test file's source to pick its environment (vitest/dist/chunks/index.*.js) */
const ENVIRONMENT = /@(?:vitest|jest)-environment\s+([\w-]+)\b/

const FIX = 'Use it in an isolated test file: drop `.fast` from the file name.'

const noIsolatedApis = {
  meta: {
    type: 'problem',
    docs: { description: 'Keep *.fast.test.ts files to what runs safely without isolation.' },
    schema: [],
  },
  create(context) {
    return {
      Program() {
        /* vitest takes the first match only, and so the file has one environment: one report is enough */
        const { sourceCode } = context
        const match = ENVIRONMENT.exec(sourceCode.text)
        if (!match) return
        const start = sourceCode.getLocFromIndex(match.index)
        const end = sourceCode.getLocFromIndex(match.index + match[0].length)
        context.report({
          loc: { start, end },
          message: `A *.fast.test.ts file runs without isolation, in Node only, so it cannot ask for the ${match[1]} environment. ${FIX}`,
        })
      },
      MemberExpression(node) {
        if (node.object.type !== 'Identifier' || !VI_NAMES.has(node.object.name)) return
        const name = node.computed ? node.property.value : node.property.name
        if (typeof name !== 'string' || !ISOLATED_APIS.has(name)) return
        context.report({
          node,
          message: `A *.fast.test.ts file shares its worker's modules and globals with the files run after it, so it cannot call \`${node.object.name}.${name}\`. ${FIX}`,
        })
      },
    }
  },
}

export default {
  meta: { name: 'fast-tests' },
  rules: { 'no-isolated-apis': noIsolatedApis },
}
