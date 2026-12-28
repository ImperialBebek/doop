import type { StorybookSourceComponent } from '../../../shared/storybookSource'
import { call } from '../../lib/api'

export const storybookApi = {
  discover: (canvasId: string, url: string) =>
    call('POST /api/canvases/:id/storybook/discover', { id: canvasId, body: { url } }),
  importComponents: (canvasId: string, url: string, components: StorybookSourceComponent[]) =>
    call('POST /api/canvases/:id/storybook/import', { id: canvasId, body: { url, components } }),
  sources: (canvasId: string) => call('GET /api/canvases/:id/storybook/sources', { id: canvasId }),
  sync: (canvasId: string, sourceId: string) =>
    call('POST /api/canvases/:id/storybook/sources/:sourceId/sync', { id: canvasId, sourceId }),
  remove: (canvasId: string, sourceId: string) =>
    call('DELETE /api/canvases/:id/storybook/sources/:sourceId', { id: canvasId, sourceId }),
  job: (canvasId: string, jobId: string) =>
    call('GET /api/canvases/:id/storybook/jobs/:jobId', { id: canvasId, jobId }),
}
