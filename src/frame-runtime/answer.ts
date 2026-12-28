import { postToEditor } from './channel'
import type { DocumentStamp, FrameRequests, FrameRequestType, ReqId } from './protocol'

/* What this runtime shows, as every reply and every save says it: the number
   the editor gave the last document rendered here, and how many edited
   documents have been sent since the runtime started. The editor tells an
   answer about an older document from the answer itself
   (src/lib/frameSession.ts). */
export const shown: DocumentStamp = { doc: 0, edits: 0 }

/** Answer the request named `K` with its reply's fields (protocol.ts). */
export function answer<K extends FrameRequestType>(
  type: `${K}-result`,
  reqId: ReqId | undefined,
  fields: FrameRequests[K]['reply'],
): void {
  /* TypeScript cannot follow one `K` through the spread */
  postToEditor({ type, reqId, about: { ...shown }, ...fields } as EditorReply)
}
type EditorReply = Parameters<typeof postToEditor>[0]
