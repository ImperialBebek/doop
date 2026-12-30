import { execFile } from 'node:child_process'
import { setTimeout as wait } from 'node:timers/promises'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const minute = 60_000
const limit = 5_000
const threshold = 10
type Source = 'HTTP' | 'process'
type Snapshot = { last?: number; truncated: boolean }
type Report = (text: string) => void

function unexpectedExit(message: string) {
  if (/^\[stall\] event loop blocked .*ending the process/.test(message)) return true
  if (!message.startsWith('[exit] server ')) return false
  if (/\bstop requested: 1\b/.test(message)) return false
  const status = /\b(?:status|code)[:= ]+(\d+)\b/.exec(message)?.[1]
  if (status !== undefined) return Number(status) !== 0 && Number(status) !== 143
  return /\bSIG(?!TERM\b)[A-Z]+\b/.test(message)
}

// Each read covers three minutes, including a complete rolling minute before a late record.
// Retain only event times. Paths, user identifiers and operation labels never enter a report.
export function snapshot(source: Source, output: string, now: number): Snapshot {
  const lines = output.split('\n').filter((line) => line.trim())
  const requests = new Set<string>()
  const times: number[] = []
  let last: number | undefined
  for (const line of lines) {
    const row = JSON.parse(line) as Record<string, unknown>
    const at = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : NaN
    if (!Number.isFinite(at) || at > now + 5_000) throw new Error('Invalid log time')
    if (at < now - 3 * minute) continue
    if (source === 'process') {
      if (typeof row.message !== 'string') throw new Error('Invalid process log')
      if (unexpectedExit(row.message)) last = Math.max(last ?? at, at)
      continue
    }
    const { httpStatus, path, requestId } = row
    if (typeof httpStatus !== 'number' || typeof path !== 'string' || typeof requestId !== 'string' || !requestId)
      throw new Error('Invalid HTTP log')
    if (httpStatus < 500 || httpStatus >= 600 || !/^\/(?:mcp|api)(?:[/?]|$)/.test(path)) continue
    if (!requests.has(requestId)) times.push(at)
    requests.add(requestId)
  }
  times.sort((a, b) => a - b)
  for (let i = threshold - 1; i < times.length; i++) {
    const at = times[i]!
    if (at - times[i - threshold + 1]! < minute) last = at
  }
  return { last, truncated: lines.length >= limit }
}

const incident = {
  HTTP: 'At least ' + threshold + ' API or MCP requests returned 5xx within 60 seconds',
  process: 'An unexpected server exit or a watchdog shutdown was logged',
}

export function logObserver(source: Source, report: Report) {
  let seen = -Infinity
  let quietSince: number | undefined
  let failed = 0
  return (sample: Snapshot | undefined, now: number) => {
    const at = sample?.last
    if (at !== undefined && at > seen) {
      if (quietSince === undefined) report(incident[source] + ' at ' + new Date(at).toISOString())
      seen = at
      quietSince = now
    }
    // A truncated result can prove an incident but cannot prove recovery.
    if (!sample || sample.truncated) {
      if (++failed === 3) report('Railway ' + source + ' logs unavailable or incomplete for three polls')
      if (quietSince !== undefined) quietSince = now
      return
    }
    if (failed >= 3) report('Railway ' + source + ' log reads restored')
    if (failed && quietSince !== undefined) quietSince = now
    failed = 0
    if (quietSince !== undefined && now - quietSince >= 2 * minute) {
      report(source === 'HTTP' ? 'No new 5xx spike for two minutes' : 'No new unexpected exit for two minutes')
      quietSince = undefined
    }
  }
}

export function healthObserver(report: Report) {
  let missed = 0
  let healthy = 0
  return (ok: boolean) => {
    if (!ok) {
      healthy = 0
      if (++missed === 3) report('Three consecutive /healthz probes failed')
    } else if (missed < 3 || ++healthy >= 2) {
      if (missed >= 3) report('/healthz is answering again')
      missed = 0
      healthy = 0
    }
  }
}

export async function probe(url: URL): Promise<boolean> {
  try {
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(3_000) })
    if (!response.ok) {
      await response.body?.cancel()
      return false
    }
    const body = (await response.json()) as { ok?: unknown }
    return body?.ok === true
  } catch {
    return false
  }
}

function required(key: string) {
  const value = process.env[key]?.trim()
  if (!value) throw new Error('Set ' + key)
  return value
}

function address(key: string) {
  const url = URL.parse(required(key))
  if (!url || url.protocol !== 'https:' || url.username || url.password) throw new Error('Expected HTTPS for ' + key)
  return url
}

export function destination(args: string[]) {
  if (args.some((arg) => arg !== '--watch' && arg !== '--notify'))
    throw new Error('Use --watch and optionally --notify')
  if (!args.includes('--notify')) return
  if (!args.includes('--watch')) throw new Error('Notifications require --watch')
  return address('DOOP_MONITOR_WEBHOOK')
}

// A slow or unreachable notification destination cannot hold up health or log checks.
export function reporter(webhook?: URL): Report {
  const pending: string[] = []
  async function deliver(url: URL) {
    while (pending.length) {
      try {
        const response = await fetch(url, {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(5_000),
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: pending[0] }),
        })
        await response.body?.cancel()
        if (response.ok) {
          pending.shift()
          continue
        }
      } catch {
        // Transport errors can contain the webhook URL.
      }
      console.error('Monitor notification failed. Retrying in 20 seconds.')
      await wait(20_000)
    }
  }
  return (message) => {
    const text = 'Doop · ' + message
    console.log(new Date().toISOString(), text)
    if (!webhook) return
    if (pending.length >= 64) {
      console.error('Monitor delivery queue full. Notification recorded locally only.')
      return
    }
    pending.push(text)
    if (pending.length === 1) void deliver(webhook)
  }
}

async function monitor() {
  const args = process.argv.slice(2)
  const webhook = destination(args)
  const watch = args.includes('--watch')
  const health = new URL('/healthz', address('DOOP_MONITOR_ORIGIN'))
  const target = [
    '--project',
    required('DOOP_MONITOR_PROJECT'),
    '--environment',
    required('DOOP_MONITOR_ENVIRONMENT'),
    '--service',
    required('DOOP_MONITOR_SERVICE'),
  ]
  const env = { ...process.env }
  delete env.DOOP_MONITOR_WEBHOOK
  const report = reporter(webhook)
  const observeHealth = healthObserver(report)
  console.log(webhook ? 'Monitor notifications enabled' : 'Monitor dry run. Notifications disabled.')

  async function every(ms: number, check: () => Promise<void>) {
    do {
      const started = Date.now()
      await check()
      if (watch) await wait(Math.max(0, ms - (Date.now() - started)))
    } while (watch)
  }

  function logs(source: Source) {
    const observe = logObserver(source, report)
    const filter =
      source === 'HTTP'
        ? ['--http', '--filter', '@httpStatus:500..599']
        : ['--deployment', '--filter', '"[exit]" OR "ending the process"']
    const command = ['logs', ...target, ...filter, '--since', '3m', '--lines', String(limit), '--json']
    return every(20_000, async () => {
      let sample: Snapshot | undefined
      try {
        const { stdout } = await execute('railway', command, {
          env,
          timeout: 12_000,
          killSignal: 'SIGKILL',
          maxBuffer: 16 * 1024 * 1024,
        })
        sample = snapshot(source, stdout, Date.now())
      } catch {
        // Neither command output nor the parser's input belongs in monitor logs.
      }
      if (!sample || sample.truncated) console.error('Incomplete Railway ' + source + ' logs')
      else if (!watch) console.log(source + ' logs read')
      if (!watch && (!sample || sample.truncated || sample.last !== undefined)) process.exitCode = 1
      observe(sample, Date.now())
    })
  }

  await Promise.all([
    logs('HTTP'),
    logs('process'),
    every(10_000, async () => {
      const ok = await probe(health)
      observeHealth(ok)
      if (!watch) {
        console.log(ok ? '/healthz passed' : '/healthz failed')
        if (!ok) process.exitCode = 1
      }
    }),
  ])
}

if (import.meta.main) await monitor()
