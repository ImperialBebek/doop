import WebSocket from 'ws'

const origin = new URL(process.argv[2] ?? 'https://doop.design')
const local = ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)
if ((origin.protocol !== 'https:' && !(local && origin.protocol === 'http:')) || origin.href !== origin.origin + '/') {
  throw new Error('Pass a server origin without credentials or a path.')
}

const socket = new WebSocket(new URL('/ws', origin), {
  headers: { Origin: origin.origin, 'X-Doop-Client': 'android', Accept: 'application/json' },
  maxPayload: 128,
})
const timer = setTimeout(() => finish(false, 'Timed out waiting for room limits'), 12_000)
let done = false
let version

function finish(ok, reason) {
  if (done) return
  done = true
  clearTimeout(timer)
  console.log(origin.origin, ok ? 'PASS' : 'FAIL', reason)
  process.exitCode = ok ? 0 : 1
  socket.terminate()
}

socket.on('error', (error) => finish(false, error.message))
socket.on('close', () => finish(false, 'Connection closed before confirming room limits'))
socket.once('upgrade', (response) => {
  version = response.headers['doop-room-limits']
})
socket.once('open', () => {
  if (version !== undefined) return finish(version === '1', 'Doop-Room-Limits = ' + version)
  console.log('No upgrade header. Checking the same socket before joining.')
  socket.send(JSON.stringify({ type: 'room:limits' }))
})
socket.once('message', (data) => {
  try {
    if (!Buffer.isBuffer(data)) return finish(false, 'Expected a text message')
    const message = JSON.parse(data.toString('utf8'))
    if (message.type === 'room:limits' && message.version === 1) return finish(true, 'Confirmed room:limits v1')
  } catch {
    return finish(false, 'Invalid room limits response')
  }
  finish(false, 'Unsupported room limits response')
})
