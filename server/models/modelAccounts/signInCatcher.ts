import http from 'node:http'
import { env } from '../../env.ts'
import { completeChatgptAuth } from './chatgptSignIn.ts'
import { completeMistralSubAuth } from './mistralSignIn.ts'
import { PENDING_TTL_MS, userIdForState, type SignInProvider } from './pendingSignIns.ts'

/* Provider errors can contain untrusted text. */
function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
}

function page(title: string, body: string): string {
  return `<!doctype html><meta charset="utf-8"><title>${escapeHtml(title)}</title><body style="margin:0;display:grid;place-items:center;height:100vh;font:16px/1.6 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#faf9f7;color:#121217"><div style="max-width:26rem;padding:2rem;text-align:center"><h1 style="font-size:1.35rem;margin:0 0 .5rem">${escapeHtml(title)}</h1><p style="margin:0;color:#5b5b63">${escapeHtml(body)}</p></div>`
}

interface Callback {
  provider: SignInProvider
  /** The loopback port registered with the provider. */
  port: number
  account: string
  company: string
  complete: (userId: string, redirect: string) => Promise<void>
}

/** Bind only to loopback. If another sign-in owns the port, fall back to pasting the redirect URL. */
function signInCatcher({ provider, port, account, company, complete }: Callback): () => Promise<boolean> {
  let running: { server: http.Server; timer: NodeJS.Timeout } | null = null

  function stop() {
    if (!running) return
    clearTimeout(running.timer)
    running.server.close()
    running = null
  }

  async function answer(url: URL): Promise<[status: number, title: string, body: string]> {
    const state = url.searchParams.get('state')
    if (!state || !url.searchParams.get('code')) {
      const error = url.searchParams.get('error')
      if (!error) return [400, 'Nothing to do here', `This page only handles the ${account} sign-in redirect.`]
      const reason = url.searchParams.get('error_description') || error
      return [
        400,
        'Connection refused',
        `${company} reported: ${reason}. You can close this tab and try again in Doop.`,
      ]
    }
    const userId = userIdForState(state, provider)
    if (!userId) return [400, 'That sign-in expired', 'Start the connection again from Doop.']
    try {
      await complete(userId, url.toString())
    } catch (err) {
      return [400, "That didn't work", err instanceof Error ? err.message : 'Try connecting again from Doop.']
    }
    return [200, `${account} connected`, 'You can close this tab — Doop already knows. Back to designing.']
  }

  return () => {
    if (running) return Promise.resolve(true)
    return new Promise((resolve) => {
      const server = http.createServer((req, res) => {
        void answer(new URL(req.url || '/', `http://127.0.0.1:${port}`)).then(([status, title, body]) => {
          res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' })
          res.end(page(title, body))
          if (status === 200) stop()
        })
      })
      server.on('error', () => resolve(false))
      server.listen(port, '127.0.0.1', () => {
        running = { server, timer: setTimeout(stop, PENDING_TTL_MS).unref() }
        resolve(true)
      })
    })
  }
}

export const startCallbackCatcher = signInCatcher({
  provider: 'chatgpt',
  port: env.CHATGPT_OAUTH_CALLBACK_PORT,
  account: 'ChatGPT',
  company: 'OpenAI',
  complete: completeChatgptAuth,
})

export const startMistralCallbackCatcher = signInCatcher({
  provider: 'mistral-sub',
  port: env.MISTRAL_OAUTH_CALLBACK_PORT,
  account: 'Le Chat',
  company: 'Mistral',
  complete: completeMistralSubAuth,
})
