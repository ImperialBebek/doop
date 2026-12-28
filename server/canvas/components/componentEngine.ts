import { setEngineParsers } from '../../../shared/componentEngine.ts'
import { parse, parseFragment } from '../workBudget.ts'

/* The component engine itself is shared/componentEngine.ts: pure string-and-tree work that
   a canvas actor can run too. On the server every parse it makes is charged to the
   operation in whose context it runs (server/canvas/workBudget.ts). */
setEngineParsers({ parse, parseFragment })

export * from '../../../shared/componentEngine.ts'
