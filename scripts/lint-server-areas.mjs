/* The areas of server/ and the order they stand in, for `boundaries/server-areas` (scripts/lint-import-boundaries.mjs).
   What each area is for: docs/architecture/README.md, "Where to change the server". */

/** Above every area: what puts them together, to answer a request or to start the server. That is the routes/ folder of
 *  each area, http/middleware/ and the files LOOSE names so. */
export const TOP = '(top)'

/** Lowest first. A file imports from its own area and from those before it. */
export const AREAS = [
  'lib',
  'ops',
  'http',
  'db',
  'models',
  'workspaces',
  'assets',
  'canvas',
  'render',
  'imports',
  'integrations',
  'extensions',
  'accounts',
  'agents',
  'realtime',
  TOP,
]

/** The files server/ itself holds, and the area each counts as. A new file goes in the folder of its area. */
export const LOOSE = {
  env: 'lib',
  envOrigin: 'lib',
  optionalEnv: 'lib',
  extensions: 'extensions',
  optionalExtensions: 'extensions',
  app: TOP,
  background: TOP,
  bootstrap: TOP,
  index: TOP,
  shutdown: TOP,
  wiring: TOP,
}

/** Imports that pointed up when the areas were made: file -> what it imports from an area above it. This list only gets
 *  shorter. Lint asks for an entry back once its import is gone. */
export const POINTING_UP = {
  'assets/assets': ['canvas/events'],
  'assets/canvasFontUpload': ['canvas/store'],
  'assets/fontLibrary': ['canvas/actor/actorEditSettings'],
  'assets/imageDescriptions': ['canvas/store'],
  'canvas/actions/effects': ['agents/resident'],
  'canvas/actor/actorFrames': ['accounts/featureFlags'],
  'canvas/canvasPlacement': ['realtime/access'],
  'canvas/commentNotifications': ['accounts/notificationPrefs'],
  'db/persist/canvasDeletion': ['canvas/canvasBackend'],
  'db/persist/canvases': ['canvas/canvasBackend'],
  'db/persist/componentsAndTokens': ['canvas/canvasBackend'],
  'db/persist/frames': ['canvas/actor/actorBackend', 'canvas/canvasBackend'],
  'db/persist/frameVersions': ['canvas/canvasBackend'],
  'db/persist/readCanvas': ['canvas/actor/actorFrames', 'canvas/frames/frameHtml'],
  'db/writes/actorFrameRows': ['canvas/actor/actorFrames', 'canvas/frames/frameHtml'],
  'db/writes/canvasRow': ['canvas/frames/frameCopies', 'canvas/frames/frameSnapshot'],
  'db/writes/componentMaintenance': ['canvas/frames/storedText'],
  'db/writes/componentTransaction': [
    'canvas/actor/actorCanvasRegistry',
    'canvas/frames/browserSource',
    'canvas/frames/frameChange/run',
    'canvas/frames/frameThread',
    'canvas/workBudget',
  ],
  'db/writes/frameRow': ['assets/assets'],
  'db/writes/restingHtml': [
    'canvas/frames/frameMaps',
    'canvas/frames/frameRest',
    'canvas/frames/frameThread',
    'canvas/frames/workerOperation',
  ],
  'integrations/automations': ['accounts/auth', 'agents/resident', 'extensions'],
  'integrations/linear/jobs': ['accounts/auth', 'agents/resident'],
  'integrations/slack/jobs': ['accounts/auth', 'agents/resident'],
  'integrations/storybook/importer': ['agents/componentTools'],
  'ops/memoryLog': ['canvas/store'],
  'ops/stallWatchdog': ['canvas/workBudget'],
  'workspaces/access': ['canvas/store'],
  'workspaces/entitlements': ['canvas/store'],
  'workspaces/workspaces': ['canvas/actor/actorFrames', 'canvas/canvasRows', 'canvas/canvasSharing'],
}
