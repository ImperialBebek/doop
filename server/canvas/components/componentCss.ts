/* What a main takes along from its frame is worked out in shared/componentCss.ts, beside the
   engine, so a canvas actor can run it too. Importing the engine through the server's entry
   first puts the work budget in front of its parses (server/canvas/components/componentEngine.ts). */
import './componentEngine.ts'

export * from '../../../shared/componentCss.ts'
