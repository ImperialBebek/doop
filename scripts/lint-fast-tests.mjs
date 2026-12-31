// Fast tests share a module cache. A module loaded under one file's mock can keep that mock in later files.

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
