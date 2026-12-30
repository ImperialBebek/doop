import cloudflare from '@cloudflare/oxlint-config'
import { defineConfig } from 'oxlint'

export default defineConfig({
  extends: [cloudflare],
  categories: {
    correctness: 'error',
  },
  options: {
    typeAware: true,
    typeCheck: false,
    reportUnusedDisableDirectives: 'error',
  },
  env: {
    builtin: true,
  },
  ignorePatterns: [
    'dist/',
    'node_modules/',
    'desktop/src-tauri/target/',
    'desktop/src-tauri-chromium/target/',
    'public/cli/',
    'public/optional/',
    'public/*-plugin/',
    'cli/dist/',
    'vscode-extension/out/',
    'vscode-extension/dist/',
    'storybook-static/',
    'generated/',
    'actors/actor-db/migrations/',
    'data/',
  ],
  rules: {
    'typescript/no-base-to-string': 'off',
    'typescript/unbound-method': 'off',
    // A spread can snapshot a live DOM collection before the loop edits it.
    'unicorn/no-useless-spread': 'off',
    'typescript/no-meaningless-void-operator': 'off',
    'typescript/restrict-template-expressions': ['error', { allowNever: true }],
    'typescript/no-misused-spread': ['error', { allow: [{ from: 'lib', name: 'string' }] }],
    'typescript/await-thenable': ['error', { allowMixedPromiseArrays: false }],
    'no-unused-vars': [
      'error',
      {
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
        ignoreRestSiblings: true,
      },
    ],
    'typescript/no-namespace': ['error', { allowDeclarations: true }],
    eqeqeq: ['error', 'always', { null: 'ignore' }],
    'typescript/no-misused-promises': ['error', { checksVoidReturn: { attributes: false, arguments: false } }],
    // Enable these in focused changes as existing violations are resolved.
    '@nkzw/no-instanceof': 'off',
    '@nkzw/require-use-effect-arguments': 'off',
    curly: 'off',
    'import/consistent-type-specifier-style': 'off',
    'import/no-duplicates': 'off',
    'import/no-namespace': 'off',
    'jsx-a11y/click-events-have-key-events': 'off',
    'jsx-a11y/interactive-supports-focus': 'off',
    'jsx-a11y/label-has-associated-control': 'off',
    'jsx-a11y/no-autofocus': 'off',
    'jsx-a11y/no-noninteractive-element-interactions': 'off',
    'jsx-a11y/no-noninteractive-tabindex': 'off',
    'jsx-a11y/no-static-element-interactions': 'off',
    'jsx-a11y/prefer-tag-over-role': 'off',
    'no-promise-executor-return': 'off',
    'no-useless-assignment': 'off',
    'object-shorthand': 'off',
    'prefer-arrow-callback': 'off',
    'prefer-object-has-own': 'off',
    'promise/no-callback-in-promise': 'off',
    'quality/no-array-filter-map': 'off',
    'quality/no-chained-type-assertions': 'off',
    'quality/no-conditional-empty-object-spread': 'off',
    'quality/no-unknown-returns': 'off',
    'quality/no-unsafe-dictionary-type': 'off',
    'react/button-has-type': 'off',
    'typescript/array-type': 'off',
    'typescript/consistent-type-imports': 'off',
    'typescript/no-import-type-side-effects': 'off',
    'typescript/no-non-null-assertion': 'off',
    'typescript/no-unnecessary-type-assertion': 'off',
    'typescript/no-unsafe-type-assertion': 'off',
    'typescript/use-unknown-in-catch-callback-variable': 'off',
    'unicorn/catch-error-name': 'off',
    'unicorn/consistent-function-scoping': 'off',
    'unicorn/no-hex-escape': 'off',
    'unicorn/numeric-separators-style': 'off',
    'unicorn/prefer-at': 'off',
    'unicorn/prefer-dom-node-append': 'off',
    'unicorn/prefer-import-meta-properties': 'off',
    'unicorn/prefer-number-properties': 'off',
    'unicorn/prefer-set-has': 'off',
    'unicorn/prefer-single-call': 'off',
    'unicorn/prefer-string-raw': 'off',
    'unicorn/prefer-string-replace-all': 'off',
    'unicorn/prefer-structured-clone': 'off',
    'vitest/expect-expect': 'off',
    'vitest/no-conditional-expect': 'off',
    'vitest/no-standalone-expect': 'off',
    'vitest/require-mock-type-parameters': 'off',
    'vitest/require-to-throw-message': 'off',
    'vitest/valid-expect': 'off',
    'vitest/valid-title': 'off',
  },
  overrides: [
    {
      files: ['tests/**'],
      rules: {
        'typescript/no-unsafe-assignment': 'off',
        'typescript/no-unsafe-member-access': 'off',
        'typescript/no-unsafe-argument': 'off',
        'typescript/no-unsafe-call': 'off',
        'typescript/no-unsafe-return': 'off',
      },
    },
    // Functions like useLibraryComponent outside React are ordinary calls.
    { files: ['{scripts,server,shared}/**/*.{js,ts,mjs}'], rules: { 'react/rules-of-hooks': 'off' } },
    {
      files: ['tests/**/*.{ts,tsx}'],
      rules: {
        'prefer-promise-reject-errors': 'off',
        'unicorn/no-useless-promise-resolve-reject': 'off',
        'unicorn/no-array-fill-with-reference-type': 'off',
      },
    },
    {
      files: ['tests/drawingShapes.browser.test.ts', 'tests/signInCallback.test.ts'],
      rules: { 'quality/no-reflect-apply': 'off' },
    },
    { files: ['tests/errorBoundary.test.tsx'], rules: { 'react/globals': 'off' } },
    { files: ['tests/skillMenu.test.tsx'], rules: { 'jsx-a11y/control-has-associated-label': 'off' } },
    { files: ['tests/frameCopies.test.ts'], rules: { 'unicorn/no-magic-array-flat-depth': 'off' } },
    { files: ['src/stories/**/*.tsx'], rules: { 'react/no-unescaped-entities': 'off' } },
    { files: ['src/components/ui/**/*.tsx'], rules: { 'jsx-a11y/heading-has-content': 'off' } },
    { files: ['src/frame-runtime/hit.ts'], rules: { 'quality/no-unknown-type-aliases': 'off' } },
    { files: ['shared/componentEngine/useAttrs.ts'], rules: { 'oxc/no-accumulating-spread': 'off' } },
    { files: ['shared/storybookAcquire.ts'], rules: { 'unicorn/prefer-array-index-of': 'off' } },
    { files: ['shared/inlineData.ts'], rules: { 'unicorn/prefer-string-slice': 'off' } },
    {
      files: ['shared/api/fields.ts', 'shared/api/posthog.ts'],
      rules: { 'unicorn/prefer-native-coercion-functions': 'off' },
    },
    { files: ['server/http/middleware/operation.ts'], rules: { 'quality/no-reflect-get': 'off' } },
    {
      files: ['server/agents/imageGen.ts', 'server/integrations/storybook/mcpTool.ts'],
      rules: { 'typescript/return-await': 'off' },
    },
    {
      files: ['server/canvas/canvasWrites.ts', 'server/realtime/server.ts', 'src/lib/frameSession.ts', 'src/lib/ws.ts'],
      rules: { 'typescript/switch-exhaustiveness-check': 'off' },
    },
    { files: ['src/lib/actions/arrange.ts', 'src/components/Markdown.tsx'], rules: { 'array-callback-return': 'off' } },
    { files: ['cli/doop.ts'], rules: { 'unicorn/no-typeof-undefined': 'off' } },
    { files: ['tests/fixtures/paper/pricing.jsx'], globals: { track: 'readonly' } },
    // Cloudflare relaxes this in tests. Doop checks test types too.
    { files: ['**/*.{ts,tsx,mts,cts}'], rules: { 'typescript/no-explicit-any': 'error' } },
    {
      files: [
        'server/canvas/actor/actorFrames.ts',
        'server/canvas/canvasMoves.ts',
        'server/canvas/frames/writeOut.ts',
        'shared/frameWake.ts',
      ],
      rules: { 'typescript/only-throw-error': 'off' },
    },
    {
      files: ['**/*.cjs'],
      env: {
        commonjs: true,
      },
    },
    {
      files: ['chrome-extension/**/*.js'],
      globals: {
        chrome: 'readonly',
        window: 'readonly',
        document: 'readonly',
        navigator: 'readonly',
        Node: 'readonly',
        Element: 'readonly',
        getComputedStyle: 'readonly',
        HTMLImageElement: 'readonly',
        HTMLInputElement: 'readonly',
        HTMLTextAreaElement: 'readonly',
        TextEncoder: 'readonly',
      },
    },
    {
      // The selection script the iOS and Android apps run against an inert DOMParser document.
      files: ['ios/Doop/*.js', 'android/app/src/main/assets/*.js'],
      globals: {
        DOMParser: 'readonly',
      },
    },
    {
      files: [
        'scripts/**/*.{js,mjs}',
        'ios/scripts/**/*.{js,mjs}',
        'android/scripts/**/*.{js,mjs}',
        'desktop/scripts/**/*.{js,mjs}',
      ],
      globals: {
        process: 'readonly',
        console: 'readonly',
        Buffer: 'readonly',
        URL: 'readonly',
        fetch: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
        setInterval: 'readonly',
        clearInterval: 'readonly',
      },
    },
    {
      files: ['public/**/*.js'],
      rules: {
        'no-var': 'off',
        'no-unexpected-multiline': 'off',
        'unicorn/prefer-optional-catch-binding': 'off',
        'no-unused-expressions': 'off',
        'no-unused-vars': [
          'error',
          {
            caughtErrors: 'none',
          },
        ],
      },
      globals: {
        window: 'readonly',
        document: 'readonly',
        location: 'readonly',
        history: 'readonly',
        localStorage: 'readonly',
        fetch: 'readonly',
        console: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
        matchMedia: 'readonly',
        URL: 'readonly',
        JSON: 'readonly',
        Date: 'readonly',
        Math: 'readonly',
        FileReader: 'readonly',
        Promise: 'readonly',
        MutationObserver: 'readonly',
      },
    },
    {
      files: [
        'shared/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}',
        'src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}',
        'actors/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}',
        'server/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}',
      ],
      jsPlugins: ['./scripts/lint-import-boundaries.mjs', '@bensandee/eslint-plugin'],
      rules: {
        'bensandee/max-comment-lines': ['error', { maxLines: 9 }],
        'boundaries/layers': 'error',
        'boundaries/server-areas': 'error',
        'import/no-cycle': 'error',
      },
    },
    {
      files: ['server/**/*.ts'],
      excludeFiles: ['server/env.ts'],
      jsPlugins: [{ name: 'eslint-js', specifier: 'oxlint-plugin-eslint' }],
      rules: {
        'eslint-js/no-restricted-syntax': [
          'error',
          {
            selector: "MemberExpression[object.name='process'][property.name='env']",
            message: 'Read environment variables through `env` from server/env.ts, which validates them at boot.',
          },
        ],
      },
    },
    {
      // Isolated functions (.context/CODESTYLE.md#isolated-functions): what the server hands to a browser page
      // (`page.evaluate(fn)` and its kin) runs there from its source text alone, so it may use its own arguments and
      // the browser's globals, nothing else from its file. The rule checks every function written at such a call and
      // every function marked `@isolated`.
      files: ['server/**/*.ts', 'shared/**/*.ts', 'cli/**/*.ts'],
      jsPlugins: ['./scripts/lint-isolated-functions.mjs'],
      rules: {
        'doop/isolated-functions': 'error',
      },
    },
    {
      // A *.fast.test.ts file runs in the unit-fast project without isolation (vite.config.ts), so it mocks no
      // module, stubs no global or env, fakes no timers and asks for no DOM environment.
      files: ['tests/**/*.fast.test.{ts,tsx}', 'addons/tests/**/*.fast.test.{ts,tsx}'],
      jsPlugins: ['./scripts/lint-fast-tests.mjs'],
      rules: {
        'fast-tests/no-isolated-apis': 'error',
      },
    },
    {
      // How files are named (.context/CODESTYLE.md#file-names): this override and the two after it. Where two match a
      // file, the later one counts. cli/doop-storybook.ts has the name of the command it is built into.
      files: ['{server,shared,actors,cli,tests}/**', 'src/{lib,frame-runtime}/**', 'vscode-extension/src/**'],
      excludeFiles: ['cli/doop-storybook.ts'],
      rules: {
        'unicorn/filename-case': ['error', { case: 'camelCase' }],
      },
    },
    {
      // A component, page or context has the name it exports; hooks and helpers beside it are camelCase.
      files: ['src/*', 'src/{components,integrations,pages,stories}/**'],
      rules: {
        'unicorn/filename-case': ['error', { cases: { camelCase: true, pascalCase: true } }],
      },
    },
    {
      // Scripts are named like commands, and shadcn's generator names its files this way in the two src/ folders.
      files: ['scripts/**', 'ios/scripts/**', 'desktop/scripts/**', 'src/components/ui/**', 'src/hooks/**'],
      rules: {
        'unicorn/filename-case': ['error', { case: 'kebabCase' }],
      },
    },
    {
      // The component layer: a screen under src/pages, src/components or src/integrations uses the ui primitives, not
      // <button>/<input>/<select>/<textarea> or a role="button" div, sizes type and corners with the named steps (no
      // text-[Npx] / rounded-[Npx], no stock text-sm / rounded-lg, no leading-[…] / tracking-[…]), stops at
      // font-semibold, and colors with tokens, not hex. The primitives themselves (src/components/ui) are where raw
      // elements and exact values belong. Stories (src/stories) are the catalogue, not screens.
      //
      // Each class-name pattern is matched in string literals and in template-literal chunks alike (className
      // strings, cn() and cva() arguments), so it is listed twice. Its prefix `(^|[\s:!])` lets a variant (`md:`,
      // `hover:`, `[&>svg]:`) or Tailwind's `!` sit before the utility, and a stock name ends at `($|[^\w-])`:
      // whitespace, a modifier slash, a quote or the end of the string, so `text-smoke` and `rounded-full` never
      // match. esquery reads a regex up to the next slash, so the patterns avoid `/`. `text-[#…]` is a color, which
      // the hex selector reports instead of the type-scale one.
      files: ['src/pages/**/*.tsx', 'src/components/**/*.tsx', 'src/integrations/**/*.tsx'],
      excludeFiles: ['src/components/ui/**'],
      jsPlugins: [{ name: 'eslint-js', specifier: 'oxlint-plugin-eslint' }],
      rules: {
        'eslint-js/no-restricted-syntax': [
          'error',
          {
            selector: 'JSXOpeningElement[name.name=/^(button|input|select|textarea)$/]',
            message:
              'Compose the primitives in src/components/ui (Button, IconButton, Pressable, Input, SearchField, Textarea, Select…) instead of a raw element.',
          },
          {
            selector:
              "JSXOpeningElement[name.name=/^[a-z]/] > JSXAttribute[name.name='role'][value.value=/^(button|link)$/]",
            message:
              'Use Pressable (or Button / IconButton) from src/components/ui instead of role="button" or role="link" on a plain element: it brings the keyboard handling and the focus ring.',
          },
          {
            selector:
              "JSXOpeningElement[name.name=/^[a-z]/] > JSXAttribute[name.name='role'][value.expression.value=/^(button|link)$/]",
            message:
              'Use Pressable (or Button / IconButton) from src/components/ui instead of role="button" or role="link" on a plain element: it brings the keyboard handling and the focus ring.',
          },
          {
            selector:
              "JSXOpeningElement[name.name=/^[a-z]/] > JSXAttribute[name.name='role'] > JSXExpressionContainer > TemplateLiteral[expressions.length=0] > TemplateElement[value.cooked=/^(button|link)$/]",
            message:
              'Use Pressable (or Button / IconButton) from src/components/ui instead of role="button" or role="link" on a plain element: it brings the keyboard handling and the focus ring.',
          },
          {
            selector: 'Literal[value=/(^|[\\s:!])(text|rounded(-[trblse]{1,2})?)-\\[[^#]/]',
            message:
              'Use the named type scale (text-micro … text-display) and corner shapes (rounded-row/control/pill/card/panel) from .context/DESIGN.md, not an arbitrary size.',
          },
          {
            selector: 'TemplateElement[value.cooked=/(^|[\\s:!])(text|rounded(-[trblse]{1,2})?)-\\[[^#]/]',
            message:
              'Use the named type scale (text-micro … text-display) and corner shapes (rounded-row/control/pill/card/panel) from .context/DESIGN.md, not an arbitrary size.',
          },
          {
            selector: 'Literal[value=/(^|[\\s:!])text-(xs|sm|base|lg|xl|\\dxl)($|[^\\w-])/]',
            message:
              "Use the named type scale (text-micro … text-display) from .context/DESIGN.md, not Tailwind's stock sizes: text-xs is text-label or text-caption, text-sm is text-body or text-copy, text-lg is text-lead or text-heading.",
          },
          {
            selector: 'TemplateElement[value.cooked=/(^|[\\s:!])text-(xs|sm|base|lg|xl|\\dxl)($|[^\\w-])/]',
            message:
              "Use the named type scale (text-micro … text-display) from .context/DESIGN.md, not Tailwind's stock sizes: text-xs is text-label or text-caption, text-sm is text-body or text-copy, text-lg is text-lead or text-heading.",
          },
          {
            selector: 'Literal[value=/(^|[\\s:!])rounded(-[trblse]{1,2})?(-(sm|md|lg|xl|\\dxl))?($|[^\\w-])/]',
            message:
              "Use the named corner shapes (rounded-row/control/pill/card/panel) from .context/DESIGN.md, not Tailwind's stock radii (rounded, rounded-sm/md/lg/xl).",
          },
          {
            selector:
              'TemplateElement[value.cooked=/(^|[\\s:!])rounded(-[trblse]{1,2})?(-(sm|md|lg|xl|\\dxl))?($|[^\\w-])/]',
            message:
              "Use the named corner shapes (rounded-row/control/pill/card/panel) from .context/DESIGN.md, not Tailwind's stock radii (rounded, rounded-sm/md/lg/xl).",
          },
          {
            selector: 'Literal[value=/(^|[\\s:!])(leading|tracking)-\\[/]',
            message:
              'Each step of the type scale carries its own line height and tracking; drop leading-[…] and tracking-[…] (a leading modifier such as text-body/4 is the one adjustment, per .context/DESIGN.md).',
          },
          {
            selector: 'TemplateElement[value.cooked=/(^|[\\s:!])(leading|tracking)-\\[/]',
            message:
              'Each step of the type scale carries its own line height and tracking; drop leading-[…] and tracking-[…] (a leading modifier such as text-body/4 is the one adjustment, per .context/DESIGN.md).',
          },
          {
            selector: 'Literal[value=/(^|[\\s:!])font-(bold|extrabold|black|\\[)/]',
            message:
              'Use 400 for text and font-medium for labels, buttons and emphasis; font-semibold is for card and modal headings only, and nothing goes heavier (.context/DESIGN.md).',
          },
          {
            selector: 'TemplateElement[value.cooked=/(^|[\\s:!])font-(bold|extrabold|black|\\[)/]',
            message:
              'Use 400 for text and font-medium for labels, buttons and emphasis; font-semibold is for card and modal headings only, and nothing goes heavier (.context/DESIGN.md).',
          },
          {
            selector: 'Literal[value=/(^|[\\s:!])(bg|text|border)-\\[#/]',
            message:
              'Use a color token (bg-line, text-ink-soft, bg-brand, bg-success, border-line…) from .context/DESIGN.md, not a hex value: tokens flip with the theme.',
          },
          {
            selector: 'TemplateElement[value.cooked=/(^|[\\s:!])(bg|text|border)-\\[#/]',
            message:
              'Use a color token (bg-line, text-ink-soft, bg-brand, bg-success, border-line…) from .context/DESIGN.md, not a hex value: tokens flip with the theme.',
          },
        ],
      },
    },
  ],
})
