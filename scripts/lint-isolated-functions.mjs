import globals from 'globals'

/* Isolated functions, as an oxlint JS plugin (`jsPlugins` in oxlint.config.ts; .context/CODESTYLE.md#isolated-functions).
   A function handed to a browser page is sent as its source text and runs there alone, so it may use what it
   declares itself, its arguments, the language's globals and the browser's, and nothing else from its file.

   This is eslint-plugin-unicorn's `isolated-functions` (MIT, Sindre Sorhus), which ESLint ran here until it was
   removed, written out for the one configuration this repo used and with its messages kept. The package itself
   cannot be loaded: it needs ESLint beside it, and reads the allowed globals from ESLint's `languageOptions`, which
   oxlint leaves empty. A function is isolated when it

   - follows a comment that opens with `@isolated`, alone or as `@isolated - why`
   - is written at a call of `evaluate`, `evaluateHandle`, `evaluateOnNewDocument`, `waitForFunction`, `$eval` or
     `$$eval`, on anything
   - is the first argument of `page.evaluate` or `browser.execute`, an argument of `makeSynchronous` or `workerize`,
     or the `func` of `chrome.scripting.executeScript` / `browser.scripting.executeScript`

   One thing is left out: a `global` comment declares nothing here, as in oxlint's `no-undef`.

   tests/portedLintRules.fast.test.ts runs it through oxlint. */

const FUNCTION_TYPES = ['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']
const MARKER = '@isolated'
const ISOLATING_FUNCTIONS = ['makeSynchronous', 'workerize']
const SCRIPTING_OBJECTS = ['browser', 'chrome']

/* the selector ESLint was given; it is named in the message, so it is kept as it was written */
const PAGE_CALL_SELECTOR =
  'CallExpression[callee.property.name=/^(evaluate|evaluateHandle|evaluateOnNewDocument|waitForFunction|\\$eval|\\$\\$eval)$/] > :function'
const PAGE_CALL = /^(evaluate|evaluateHandle|evaluateOnNewDocument|waitForFunction|\$eval|\$\$eval)$/

/* what an isolated function may name without declaring it: the language's globals and the browser's, each true
   when it may also be assigned */
const BROWSER = globals.browser
const BUILTIN = globals.builtin

function configuredGlobal(name) {
  if (Object.hasOwn(BROWSER, name)) return BROWSER[name]
  if (Object.hasOwn(BUILTIN, name)) return BUILTIN[name]
  return undefined
}

/** `object.method(…)`, both plain names. */
function isMethodCall(node, object, method) {
  const callee = node.callee
  return (
    node.type === 'CallExpression' &&
    callee.type === 'MemberExpression' &&
    !callee.computed &&
    callee.property.type === 'Identifier' &&
    callee.property.name === method &&
    callee.object.type === 'Identifier' &&
    callee.object.name === object
  )
}

function staticString(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis[0].value.cooked
  return undefined
}

function propertyName(property) {
  return !property.computed && property.key.type === 'Identifier' ? property.key.name : staticString(property.key)
}

/** Why the first argument of a call is isolated, when the call is one known to send it elsewhere. */
function firstArgumentReason(node) {
  const call = node.parent
  if (call.type !== 'CallExpression' || call.arguments[0] !== node) return undefined
  if (isMethodCall(call, 'browser', 'execute')) return 'callee of method named "browser.execute"'
  if (isMethodCall(call, 'page', 'evaluate')) return 'callee of method named "page.evaluate"'
  return undefined
}

/** `chrome.scripting.executeScript({ func })` and the same on `browser`. */
function executeScriptReason(node) {
  const property = node.parent
  if (property.type !== 'Property' || property.kind !== 'init' || propertyName(property) !== 'func') return undefined
  const call = property.parent.parent
  if (property.parent.type !== 'ObjectExpression' || call?.type !== 'CallExpression') return undefined
  if (call.arguments[0] !== property.parent) return undefined
  const callee = call.callee
  if (callee.type !== 'MemberExpression' || callee.computed || callee.property.type !== 'Identifier') return undefined
  if (callee.property.name !== 'executeScript') return undefined
  const scripting = callee.object
  if (scripting.type !== 'MemberExpression' || scripting.computed || scripting.property.type !== 'Identifier') {
    return undefined
  }
  if (scripting.property.name !== 'scripting' || scripting.object.type !== 'Identifier') return undefined
  if (!SCRIPTING_OBJECTS.includes(scripting.object.name)) return undefined
  return `property "func" passed to "${scripting.object.name}.scripting.executeScript"`
}

/** A function written at a call of one of the page methods, as the selector reads it: any direct child of the call. */
function pageCallReason(node) {
  const call = node.parent
  if (call.type !== 'CallExpression' || !call.arguments.includes(node)) return undefined
  const name = call.callee.property?.name
  return typeof name === 'string' && PAGE_CALL.test(name)
    ? `matches selector ${JSON.stringify(PAGE_CALL_SELECTOR)}`
    : undefined
}

const isolatedFunctions = {
  meta: {
    type: 'problem',
    docs: { description: 'Prevent usage of variables from outside the scope of isolated functions.' },
    schema: [],
    messages: {
      'externally-scoped-variable':
        'Variable {{name}} not defined in scope of isolated function. Function is isolated because: {{reason}}.',
      super: 'Unexpected `super` in isolated function. Function is isolated because: {{reason}}.',
      'this-expression': 'Unexpected `this` in isolated function. Function is isolated because: {{reason}}.',
    },
  },
  create(context) {
    const { sourceCode } = context

    /** Whether a name the function does not declare is a global it may use: undefined when not, else whether it
     *  may be assigned. A name the file declares is the file's, whatever the browser calls by it. */
    function allowedGlobal(reference) {
      const { name } = reference.identifier
      const variable = reference.resolved
      if (variable && (variable.scope.type !== 'global' || variable.defs.length > 0)) return undefined
      return configuredGlobal(name)
    }

    /** `this` and `super` reached from the function: its own body, and through arrow functions, class heritage
     *  and computed class keys, which do not bind their own. */
    function* contextProblems(node, reason, root) {
      if (node.type === 'Super' || node.type === 'ThisExpression') {
        yield { node, messageId: node.type === 'Super' ? 'super' : 'this-expression', data: { reason } }
        return
      }
      if (node !== root) {
        if (FUNCTION_TYPES.includes(node.type) && node.type !== 'ArrowFunctionExpression') return
        if (node.type === 'ClassDeclaration' || node.type === 'ClassExpression') {
          if (node.superClass) yield* contextProblems(node.superClass, reason, root)
          for (const element of node.body.body) {
            if (element.computed) yield* contextProblems(element.key, reason, root)
          }
          return
        }
      }
      for (const key of sourceCode.visitorKeys[node.type] ?? []) {
        const value = node[key]
        for (const child of Array.isArray(value) ? value : [value]) {
          if (child?.type) yield* contextProblems(child, reason, root)
        }
      }
    }

    function report(node, reason) {
      /* every name the function reads or writes and does not declare */
      for (const reference of sourceCode.getScope(node).through) {
        const { identifier } = reference
        if (identifier.parent.type === 'TSTypeReference' || identifier.parent.type === 'TSTypeQuery') continue
        const writable = allowedGlobal(reference)
        let why = reason
        if (writable !== undefined) {
          if (reference.isReadOnly() || writable) continue
          why += ' (global variable is not writable)'
        }
        context.report({
          node: identifier,
          messageId: 'externally-scoped-variable',
          data: { name: identifier.name, reason: why },
        })
      }
      for (const problem of contextProblems(node, reason, node)) context.report(problem)
    }

    const isComment = (token) => token?.type === 'Block' || token?.type === 'Line'

    /* a comment on a declaration, export, property or method covers the function that is its value */
    function commentAppliesThrough(node, parent) {
      if (!parent) return false
      if (
        ['VariableDeclarator', 'VariableDeclaration', 'ExportNamedDeclaration', 'ExportDefaultDeclaration'].includes(
          parent.type,
        )
      ) {
        return true
      }
      return (parent.type === 'Property' || parent.type === 'MethodDefinition') && parent.value === node
    }

    function commentBefore(node) {
      let previous = sourceCode.getTokenBefore(node, { includeComments: true })
      let commented = node
      while (!isComment(previous) && commentAppliesThrough(commented, commented.parent)) {
        commented = commented.parent
        previous = sourceCode.getTokenBefore(commented, { includeComments: true })
      }
      return isComment(previous) ? previous.value : undefined
    }

    function markerReason(node) {
      /* a doc comment arrives as `* @isolated`, or `*\n * @isolated` over several lines */
      const comment = commentBefore(node)
        ?.replace(/(?:\*\s*)*/, '')
        .trim()
        .toLowerCase()
      if (!comment) return undefined
      const marked = comment === MARKER || comment.startsWith(`${MARKER} - `) || comment.startsWith(`${MARKER} -- `)
      return marked ? `follows comment ${JSON.stringify(MARKER)}` : undefined
    }

    function namedCallReason(node) {
      const call = node.parent
      if (call.type !== 'CallExpression' || !call.arguments.includes(node)) return undefined
      if (call.callee.type !== 'Identifier' || !ISOLATING_FUNCTIONS.includes(call.callee.name)) return undefined
      return `callee of function named ${JSON.stringify(call.callee.name)}`
    }

    function check(node) {
      const reason =
        markerReason(node) ??
        namedCallReason(node) ??
        firstArgumentReason(node) ??
        executeScriptReason(node) ??
        pageCallReason(node)
      if (reason) report(node, reason)
    }

    return {
      'FunctionDeclaration:exit': check,
      'FunctionExpression:exit': check,
      'ArrowFunctionExpression:exit': check,
    }
  },
}

export default {
  meta: { name: 'doop' },
  rules: { 'isolated-functions': isolatedFunctions },
}
