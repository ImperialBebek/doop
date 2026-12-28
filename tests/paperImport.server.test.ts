import { execFile } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server as HttpServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { crc32, deflateSync } from 'node:zlib'
import type { Browser } from 'puppeteer-core'
import sharp from 'sharp'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { findBrowserPath, launchBrowser } from '../server/render/screenshot.ts'
import { jsxDocument } from '../shared/jsxToHtml.ts'
import { Client, startServer, type Server } from './harness.ts'
import { reactMarkup } from './support/jsxOracle.ts'

/*
 * `doop import paper`, end to end and to the pixel: the built CLI reads artboards from an MCP
 * server standing in for Paper (tests/fixtures/paper/fakePaper.mjs), lands them as frames on a
 * real server, and each frame as Doop's renderer draws it is compared, pixel by pixel, with the
 * same JSX rendered by React in the same Chromium.
 */

const run = promisify(execFile)
const FIXTURES = join(process.cwd(), 'tests/fixtures/paper')
/** The stand-in Paper file's tokens that its designs name; on the canvas they are the canvas's. */
const TOKENS = '<style>:root{--color-accent:#7C8CFF;--radius-card:16px}</style>'

/** A PNG of a diagonal gradient, so a picture that is scaled, cropped or missing shows. */
function gradientPng(size: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data])
    const framed = Buffer.alloc(body.length + 8)
    framed.writeUInt32BE(data.length, 0)
    body.copy(framed, 4)
    framed.writeUInt32BE(crc32(body), body.length + 4)
    return framed
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(size, 0)
  header.writeUInt32BE(size, 4)
  header.set([8, 2, 0, 0, 0], 8)
  const rows = Buffer.alloc(size * (size * 3 + 1))
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) rows.set([(x * 255) / size, (y * 255) / size, 160], y * (size * 3 + 1) + 1 + x * 3)
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

interface Difference {
  width: number
  height: number
  otherWidth: number
  otherHeight: number
  differing: number
  first: string | null
}

describe.skipIf(!findBrowserPath())('importing from Paper', () => {
  let server: Server
  let pictures: HttpServer
  let picture = ''
  let browser: Browser
  let home = ''
  let work = ''

  async function doop(args: string[], env: Record<string, string> = { PAPER_FILE: 'fixture' }): Promise<string> {
    return (await doopSays(args, env)).stdout
  }

  async function doopSays(args: string[], env: Record<string, string>): Promise<{ stdout: string; stderr: string }> {
    return run('node', [join(process.cwd(), 'public/cli/doop.mjs'), ...args], {
      cwd: work,
      env: {
        ...process.env,
        DOOP_CONFIG_DIR: home,
        DOOP_SERVER: server.base,
        DOOP_AGENT_NAME: 'Importer',
        PAPER_MCP: `node "${join(FIXTURES, 'fakePaper.mjs')}"`,
        PAPER_PICTURE: picture,
        ...env,
      },
      timeout: 120_000,
    })
  }

  /** The design as React renders it, drawn by the same Chromium at the artboard's size. */
  async function reactPixels(jsx: string, width: number, height: number): Promise<Buffer> {
    const page = await browser.newPage()
    try {
      await page.setViewport({ width, height, deviceScaleFactor: 1 })
      await page.setContent(jsxDocument(reactMarkup(jsx)).replace('</head>', `${TOKENS}</head>`), { waitUntil: 'load' })
      await page.evaluate(() => document.fonts.ready.then(() => undefined))
      return Buffer.from(await page.screenshot({ type: 'png' }))
    } finally {
      await page.close()
    }
  }

  /** Counts the pixels two PNGs disagree on, decoded by the browser. */
  async function compare(one: Buffer, other: Buffer): Promise<Difference> {
    const page = await browser.newPage()
    try {
      return await page.evaluate(
        async (a, b) => {
          const read = async (base64: string) => {
            const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${base64}`)).blob())
            const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
            const context = canvas.getContext('2d')!
            context.drawImage(bitmap, 0, 0)
            return context.getImageData(0, 0, bitmap.width, bitmap.height)
          }
          const [left, right] = [await read(a), await read(b)]
          let differing = 0
          let first: string | null = null
          if (left.width === right.width && left.height === right.height)
            for (let i = 0; i < left.data.length; i += 4) {
              if (
                left.data[i] === right.data[i] &&
                left.data[i + 1] === right.data[i + 1] &&
                left.data[i + 2] === right.data[i + 2] &&
                left.data[i + 3] === right.data[i + 3]
              )
                continue
              differing += 1
              first ??= `${(i / 4) % left.width},${Math.floor(i / 4 / left.width)}`
            }
          return {
            width: left.width,
            height: left.height,
            otherWidth: right.width,
            otherHeight: right.height,
            differing,
            first,
          }
        },
        one.toString('base64'),
        other.toString('base64'),
      )
    } finally {
      await page.close()
    }
  }

  beforeAll(async () => {
    await run('node', ['scripts/build-doop-cli.mjs'])
    // Match the card’s 16px background to avoid platform-dependent downsampling.
    const png = gradientPng(16)
    const avif = await sharp(png).avif().toBuffer()
    pictures = createServer((request, response) => {
      if (request.url === '/photo.avif') return response.writeHead(200, { 'Content-Type': 'image/avif' }).end(avif)
      if (request.url === '/invalid.avif') return response.writeHead(200, { 'Content-Type': 'image/avif' }).end('bad')
      response.writeHead(200, { 'Content-Type': 'image/png' }).end(png)
    })
    await new Promise<void>((resolve) => pictures.listen(0, '127.0.0.1', resolve))
    picture = `http://127.0.0.1:${(pictures.address() as AddressInfo).port}/photo.png`
    server = await startServer()
    const owner = await new Client(server).signUp('paper-import@test.dev', 'Importer')
    const { secret } = (await (await owner.post('/api/agent-keys', { name: 'CLI' })).json()) as { secret: string }
    home = mkdtempSync(join(tmpdir(), 'doop-paper-home-'))
    work = mkdtempSync(join(tmpdir(), 'doop-paper-work-'))
    await doop(['login', '--key', secret])
    await doop(['link', '--create', 'From Paper'])
    browser = await launchBrowser()
  }, 180_000)

  afterAll(async () => {
    await browser?.close()
    pictures?.close()
    for (const dir of [home, work]) if (dir) rmSync(dir, { recursive: true, force: true })
    await server?.stop()
  })

  it('lands every artboard as a frame that renders pixel for pixel as the design does', async () => {
    const { data } = JSON.parse(await doop(['import', 'paper', '--all', '--json'])) as {
      data: {
        imported: { name: string; width: number; height: number; frame: string; assets: number }[]
        tokens: number
      }
    }
    /* the two tokens the designs name are the canvas's now; the one nothing names stayed in Paper */
    expect(data.tokens).toBe(2)
    expect(await doop(['tokens', 'pull', '--format', 'css'])).not.toContain('--color-unused')
    const designs = readdirSync(FIXTURES).filter((file) => file.endsWith('.jsx'))
    expect(data.imported.map((entry) => entry.name).sort()).toEqual(
      designs.map((file) => file.replace('.jsx', '')).sort(),
    )

    for (const entry of data.imported) {
      const jsx = readFileSync(join(FIXTURES, `${entry.name}.jsx`), 'utf8').replaceAll('__PICTURE__', picture)
      const shot = join(work, `${entry.name}.png`)
      await doop(['export', entry.frame, '--format', 'png', '--scale', '1', '-o', shot])
      const difference = await compare(await reactPixels(jsx, entry.width, entry.height), readFileSync(shot))
      expect(difference, entry.name).toEqual({
        width: entry.width,
        height: entry.height,
        otherWidth: entry.width,
        otherHeight: entry.height,
        differing: 0,
        first: null,
      })
    }

    /* the comparison is not blind: one color changed in the design is seen */
    const hero = readFileSync(join(FIXTURES, 'hero.jsx'), 'utf8')
    const changed = await compare(
      await reactPixels(hero, 1440, 900),
      await reactPixels(hero.replace("color: '#C2410C', opacity: 0.9", "color: '#C2410D', opacity: 0.9"), 1440, 900),
    )
    expect(changed.differing).toBeGreaterThan(0)

    /* the picture is Doop's own copy now, not the address Paper served it from */
    const card = data.imported.find((entry) => entry.name === 'card')
    expect(card?.assets).toBe(1)
    const html = await doop(['call', 'get_frame', `frame_id=${card?.frame}`])
    expect(html).not.toContain(picture)
    expect(html).toMatch(/src=\\?"[^"]*\/a\//)
  }, 180_000)

  it('imports only the artboards named, and says which exist when one does not', async () => {
    const one = JSON.parse(await doop(['import', 'paper', 'hero', '--json'])) as { data: { imported: unknown[] } }
    expect(one.data.imported).toHaveLength(1)
    await expect(doop(['import', 'paper', 'nope'])).rejects.toMatchObject({
      code: 5,
      stderr: expect.stringContaining('it has: card, hero, pricing'),
    })
  })

  it('hosts an AVIF picture and still reports an unsupported upload', async () => {
    const source = picture.replace('photo.png', 'photo.avif')
    const args = ['import', 'paper', 'card', '--json']
    const { data } = JSON.parse(await doop(args, { PAPER_FILE: 'fixture', PAPER_PICTURE: source })) as {
      data: { imported: { frame: string; assets: number }[] }
    }
    const [card] = data.imported
    expect(card?.assets).toBe(1)
    const html = await doop(['call', 'get_frame', `frame_id=${card?.frame}`])
    expect(html).not.toContain(source)
    const path = html.match(/\/a\/[\w-]+\.avif/)?.[0]
    expect(path).toBeDefined()
    const copy = await fetch(server.base + path)
    expect(copy.headers.get('content-type')).toBe('image/avif')
    expect(await copy.arrayBuffer()).toEqual(await (await fetch(source)).arrayBuffer())
    await expect(
      doop(['import', 'paper', 'card'], { PAPER_FILE: 'fixture', PAPER_PICTURE: source.replace('photo', 'invalid') }),
    ).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('unsupported file type') })
  })

  it('asks which file when Paper has none open, and names the ones it has', async () => {
    await expect(doop(['import', 'paper', '--all'], {})).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining('it has: Fixture'),
    })
  })

  it('imports nothing it was not asked for, and says how to ask', async () => {
    await expect(doop(['import', 'paper'])).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining('--all'),
    })
    const fresh = mkdtempSync(join(tmpdir(), 'doop-paper-twin-'))
    try {
      const env = { PAPER_FILE: 'fixture', PAPER_TWIN: '1', DOOP_CONFIG_DIR: fresh }
      await expect(doop(['import', 'paper', 'card', '-o', 'twin'], env)).rejects.toMatchObject({
        code: 2,
        stderr: expect.stringMatching(/2 artboards are named "card"[\s\S]*9-0\s+card/),
      })
      await doop(['import', 'paper', '9-0', '-o', 'twin'], env)
      expect(readdirSync(join(work, 'twin'))).toEqual(['card.html'])
      /* with no Paper set up at all, it says to sign in, whatever a `paper` on the PATH answers */
      await expect(
        doop(['import', 'paper', 'list'], { PAPER_MCP: '', DOOP_CONFIG_DIR: mkdtempSync(join(fresh, 'none-')) }),
      ).rejects.toMatchObject({ code: 4, stderr: expect.stringContaining('doop import paper login') })
    } finally {
      rmSync(fresh, { recursive: true, force: true })
    }
  })

  it('imports an artboard by id and a file link in one call, on a machine that never saw the file', async () => {
    const fresh = mkdtempSync(join(tmpdir(), 'doop-paper-id-'))
    const log = join(fresh, 'calls.log')
    try {
      const args = ['import', 'paper', '--file', 'https://app.paper.design/file/FILE1/p-1-0', '-o', 'by-link']
      const env = { PAPER_LOG: log, DOOP_CONFIG_DIR: fresh }
      const size = ['--width', '1440', '--height', '6220']
      const out = await doop([...args, '--id', '2-0', ...size], env)
      expect(out).toMatch(/converted\s+Paper 2-0\s+1440×900/)
      expect(await doop([...args, '--id', '4-0', ...size], env)).toMatch(/converted\s+Paper 4-0\s+1440×6220/)
      expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual(['get_jsx', 'get_jsx'])
      await expect(doop([...args, '--id', '4-0', '--width', '1440'], env)).rejects.toMatchObject({
        code: 2,
        stderr: expect.stringContaining('pass --width and --height'),
      })
      await expect(doop(['import', 'paper', 'hero', '--id', '2-0'])).rejects.toMatchObject({ code: 2 })
    } finally {
      rmSync(fresh, { recursive: true, force: true })
    }
  })

  it('asks Paper for one thing, the markup, once it knows the file', async () => {
    const fresh = mkdtempSync(join(tmpdir(), 'doop-paper-cache-'))
    const log = join(fresh, 'calls.log')
    const env = { PAPER_LOG: log, DOOP_CONFIG_DIR: fresh }
    const calls = () => {
      const made = readFileSync(log, 'utf8').trim().split('\n')
      rmSync(log)
      return made
    }
    try {
      await doop(['import', 'paper', 'pricing', '--file=fixture', '-o', 'first'], env)
      expect(calls()).toEqual(['list_resources', 'get_basic_info', 'get_jsx', 'get_tokens'])
      await doop(['import', 'paper', 'pricing', '--file=fixture', '-o', 'second'], env)
      expect(calls()).toEqual(['get_jsx'])
      expect(readFileSync(join(work, 'second/pricing.html'), 'utf8')).toContain('--color-accent:#7C8CFF')
      /* an artboard it has not heard of is looked for in a fresh list */
      await expect(doop(['import', 'paper', 'nope', '--file', 'fixture', '-o', 'third'], env)).rejects.toMatchObject({
        code: 5,
      })
      expect(calls()).toEqual(['get_basic_info'])
      /* the list comes from memory, and an id from it imports that artboard */
      const listed = await doop(['import', 'paper', 'list', '--file', 'fixture'], env)
      expect(listed).toMatch(/^ID\s+NAME\s+SIZE\s+POSITION$/m)
      expect(listed).toMatch(/^1-0\s+card\s+640×400\s+0, 0$/m)
      expect(listed).toMatch(/^3-0\s+pricing\s+390×844\s+4000, 0$/m)
      await doop(['import', 'paper', '3-0', '--file', 'fixture', '-o', 'by-id'], env)
      expect(calls()).toEqual(['get_jsx'])
      expect(readdirSync(join(work, 'by-id'))).toEqual(['pricing.html'])
      /* asked to, it lists the artboards again */
      await doop(['import', 'paper', 'pricing', '--file', 'fixture', '--refresh', '-o', 'fourth'], env)
      expect(calls()).toEqual(['get_basic_info', 'get_jsx'])
    } finally {
      rmSync(fresh, { recursive: true, force: true })
    }
  })

  it('keeps what it read when Paper stops answering part way', async () => {
    await expect(
      doop(['import', 'paper', '--all', '-o', 'partial'], { PAPER_FILE: 'fixture', PAPER_LIMIT: '1' }),
    ).rejects.toMatchObject({
      code: 1,
      stdout: expect.stringContaining(
        'stopped after 1 of 3 artboards: Paper: get_jsx failed: Weekly MCP limit reached.',
      ),
    })
    expect(readdirSync(join(work, 'partial'))).toEqual(['card.html'])
  })

  it('signs in to a remote Paper with a code, and reads it with a token made out to that server', async () => {
    const { answer } = (await import(join(FIXTURES, 'fakePaper.mjs'))) as {
      answer: (message: unknown) => unknown
    }
    const seen: string[] = []
    let polls = 0
    const remote = createServer((request, response) => {
      const base = `http://127.0.0.1:${(remote.address() as AddressInfo).port}`
      const send = (status: number, body: unknown) =>
        response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
      let sent = ''
      request.on('data', (chunk: Buffer) => (sent += chunk.toString()))
      request.on('end', () => {
        const form = new URLSearchParams(sent)
        seen.push(request.url ?? '')
        if (request.url === '/.well-known/oauth-protected-resource') return send(200, { authorization_servers: [base] })
        if (request.url === '/.well-known/oauth-authorization-server')
          return send(200, {
            token_endpoint: `${base}/token`,
            registration_endpoint: `${base}/register`,
            device_authorization_endpoint: `${base}/device`,
          })
        if (request.url === '/register') return send(201, { client_id: 'cli-1' })
        if (request.url === '/device')
          return send(200, {
            device_code: 'device-1',
            user_code: 'ABCD-EFGH',
            verification_uri: `${base}/approve`,
            expires_in: 60,
            interval: 0,
          })
        if (request.url === '/token' && form.get('grant_type') === 'refresh_token')
          return form.get('refresh_token') === 'refresh-1' && form.get('resource') === `${base}/mcp`
            ? send(200, { access_token: 'for-the-server', refresh_token: 'refresh-2', expires_in: 300 })
            : send(400, { error: 'invalid_grant' })
        if (request.url === '/token')
          /* as Paper does: not yet, then a token made out to its own login client */
          return ++polls < 2
            ? send(400, { error: 'authorization_pending' })
            : send(200, { access_token: 'for-the-login-client', refresh_token: 'refresh-1', expires_in: 300 })
        if (request.url === '/mcp') {
          if (request.headers.authorization !== 'Bearer for-the-server') return send(401, { error: 'aud' })
          const message = JSON.parse(sent) as { id?: number; method: string }
          if (message.method !== 'initialize' && request.headers['mcp-protocol-version'] !== '2025-06-18')
            return send(400, { error: 'missing negotiated version' })
          return message.id === undefined
            ? response.writeHead(202).end()
            : send(200, { jsonrpc: '2.0', id: message.id, result: answer(message) })
        }
        send(404, {})
      })
    })
    await new Promise<void>((resolve) => remote.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${(remote.address() as AddressInfo).port}`
    try {
      /* with nothing kept, the server's refusal says how to sign in */
      await expect(
        doop(['import', 'paper', 'hero', '-o', 'remote'], { PAPER_MCP: `${base}/mcp` }),
      ).rejects.toMatchObject({
        code: 4,
        stderr: expect.stringContaining('doop import paper login'),
      })

      const login = await doopSays(['import', 'paper', 'login'], { PAPER_MCP: `${base}/mcp`, CI: '' })
      expect(login.stderr).toContain(`${base}/approve`)
      expect(login.stderr).toContain('ABCD-EFGH')
      expect(login.stdout).toContain(`signed in to Paper at ${base}/mcp`)
      const kept = readFileSync(join(home, 'paper.json'), 'utf8')
      expect(kept).toContain('for-the-server')
      expect(kept).not.toContain('for-the-login-client')

      /* signed in, that server is the Paper it reads, with no PAPER_MCP */
      const out = await doop(['import', 'paper', 'hero', '-o', 'remote'], { PAPER_MCP: '', PAPER_FILE: 'fixture' })
      expect(out).toMatch(/converted\s+hero\s+1440×900/)

      expect(await doop(['import', 'paper', 'logout'], {})).toContain('signed out of Paper')
      expect(readdirSync(home)).not.toContain('paper.json')
    } finally {
      remote.close()
    }
  })

  it('prefers the current markup, then remembered dimensions, then flags', async () => {
    const fresh = mkdtempSync(join(tmpdir(), 'doop-paper-resized-'))
    try {
      writeFileSync(
        join(fresh, 'paper-cache.json'),
        JSON.stringify({
          FILE1: {
            name: 'Fixture',
            artboards: [
              { id: '2-0', name: 'hero', width: 10, height: 10 },
              { id: '4-0', name: 'notes', width: 320 },
            ],
          },
        }),
      )
      const out = await doop(
        ['import', 'paper', 'hero', 'notes', '--width', '800', '--height', '600', '-o', 'resized'],
        {
          PAPER_FILE: 'fixture',
          DOOP_CONFIG_DIR: fresh,
        },
      )
      expect(out).toMatch(/converted\s+hero\s+1440×900/)
      expect(out).toMatch(/converted\s+notes\s+320×600/)
    } finally {
      rmSync(fresh, { recursive: true, force: true })
    }
  })

  it('writes designs of one name to files of their own', async () => {
    for (const dir of ['a', 'b']) {
      mkdirSync(join(work, dir), { recursive: true })
      cpSync(join(FIXTURES, 'hero.jsx'), join(work, dir, 'hero.jsx'))
    }
    await doop(['import', 'jsx', 'a/hero.jsx', 'b/hero.jsx', '-o', 'twice'])
    expect(readdirSync(join(work, 'twice')).sort()).toEqual(['hero-2.html', 'hero.html'])
  })

  it('reads a picture beside its file, copies a signed background, and leaves the words alone', async () => {
    mkdirSync(join(work, 'designs'), { recursive: true })
    writeFileSync(join(work, 'designs/photo.png'), gradientPng(8))
    writeFileSync(
      join(work, 'designs/shot.jsx'),
      `<div style={{ width: 200, height: 100, backgroundImage: 'url(${picture}?w=64&sig=abc)' }}>
        <img src="./photo.png" alt="./photo.png" width="8" height="8" />
        <p>./photo.png</p>
      </div>`,
    )
    const { data } = JSON.parse(await doop(['import', 'jsx', 'designs/shot.jsx', '--json'])) as {
      data: { imported: { frame: string; assets: number }[] }
    }
    expect(data.imported[0]?.assets).toBe(2)
    const html = await doop(['call', 'get_frame', `frame_id=${data.imported[0]?.frame}`])
    expect(html).not.toContain(picture)
    expect(html).not.toMatch(/src=\\?"\.\/photo\.png/)
    expect(html).toMatch(/alt=\\?"\.\/photo\.png/)
    expect(html).toContain('<p>./photo.png</p>')
  })

  it('converts JSX files to HTML files without touching the canvas', async () => {
    const out = await doop(['import', 'jsx', join(FIXTURES, 'hero.jsx'), '-o', 'converted'])
    expect(out).toMatch(/converted\s+hero\s+1440×900/)
    expect(readFileSync(join(work, 'converted/hero.html'), 'utf8')).toContain('Bread worth<br>getting up for.')
  })
})
