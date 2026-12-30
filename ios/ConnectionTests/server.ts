import { isRecord } from '../../shared/isRecord.ts'
const html = '<p>' + 'x'.repeat(2 * 1024 * 1024) + '</p>'
const attempts = new Map<string, number>()
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  tls: { cert: Bun.file(process.argv[2]!), key: Bun.file(process.argv[3]!) },
  fetch(request, server) {
    const path = new URL(request.url).pathname
    if (path.startsWith('/attempts/')) return Response.json(attempts.get(path.slice('/attempts/'.length)) ?? 0)
    if (server.upgrade(request)) return
    return new Response('WebSocket test fixture')
  },
  websocket: {
    // Let the oversized fixture reach the client instead of hitting the
    // server's send-buffer limit first.
    backpressureLimit: 128 * 1024 * 1024,
    message(socket, raw) {
      const message: unknown = JSON.parse(String(raw))
      if (!isRecord(message) || message.type !== 'join' || typeof message.canvasId !== 'string') return
      const id = message.canvasId
      const count = (attempts.get(id) ?? 0) + 1
      attempts.set(id, count)
      if (id === 'missing') return socket.close(4404, 'not found')
      if (id === 'malformed') {
        socket.send(JSON.stringify({ type: 'init', canvas: 'invalid' }))
        return
      }
      if (id === 'retry' && count === 1) return socket.close(1011, 'transient fixture failure')
      if (id === 'paged') {
        const format = message.frameViews
        if (!isRecord(format) || format.mode !== 'composed' || format.version !== 1 || format.ifEnabled !== true)
          return socket.close(4400)
        const frames = Array.from({ length: 1000 }, (_, i) => ({
          id: 'f' + i,
          canvasId: id,
          name: 'Frame',
          x: 240 * i,
          y: 0,
          width: 200,
          height: 300,
          updatedAt: 1,
        }))
        const pages = [
          { id: 'main', name: 'Main' },
          { id: 'other', name: 'Other' },
        ]
        socket.send(
          JSON.stringify({
            type: 'init',
            frameViews: format,
            canvas: { id, name: 'Paged', frames, pages },
          }),
        )
        return
      }
      if (id === 'comments') {
        const comment = {
          id: 'canvas-comment',
          canvasId: id,
          pageId: 'page',
          x: 10,
          y: 20,
          selector: '',
          snippet: '',
          from: 'Web',
          text: 'Canvas pin',
          at: 1,
        }
        socket.send(
          JSON.stringify({
            type: 'init',
            canvas: { id, name: 'Comments', frames: [] },
            tasks: [],
            presences: [],
            comments: [comment],
          }),
        )
        socket.send(
          JSON.stringify({
            type: 'comment',
            comment: { ...comment, id: 'reply', parentId: comment.id, text: 'Reply', at: 2 },
          }),
        )
        socket.send(JSON.stringify({ type: 'comment', comment: { ...comment, resolvedAt: 20 } }))
        socket.send(
          JSON.stringify({
            type: 'comment',
            comment: { ...comment, id: 'frame-comment', frameId: 'f', text: 'Element pin', at: 3 },
          }),
        )
        socket.send(JSON.stringify({ type: 'canvas:renamed', name: 'Still live' }))
        return
      }
      const frameHTML = id === 'oversized' ? 'x'.repeat(64 * 1024 * 1024 + 1) : html
      socket.send(
        JSON.stringify({
          type: 'init',
          canvas: {
            id,
            name: `Attempt ${count}`,
            frames: [{ id: 'f', canvasId: id, name: 'Frame', x: 0, y: 0, width: 390, height: 844, html: frameHTML }],
          },
          tasks: [],
          comments: [],
          presences: [],
        }),
      )
    },
  },
})
console.log(server.port)
