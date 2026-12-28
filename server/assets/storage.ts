import { env } from '../env.ts'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { S3Client } from '@aws-sdk/client-s3'

/**
 * Byte storage for uploaded assets. With bucket credentials configured the
 * bytes live in S3-compatible object storage — the env names match what a
 * Railway Bucket injects via variable references (BUCKET, ACCESS_KEY_ID,
 * SECRET_ACCESS_KEY, ENDPOINT, REGION); R2 or S3 work with the same names.
 * Without them (local development) bytes land under ./data/assets, next to
 * PGlite. Either way the assets table is the source of truth for what exists.
 */

const BUCKET = env.BUCKET
const DISK_DIR = path.join(process.cwd(), 'data', 'assets')

export const storageMode: 'bucket' | 'disk' = BUCKET ? 'bucket' : 'disk'

/* keys are `<nanoid>.<ext>`, optionally under the `thumb/` prefix (derived
   frame previews — a folder of their own so they can be purged or lifecycle-
   ruled without touching user uploads) or the `bg/` prefix (the curated
   background library, server/assets/backgrounds.ts). Anything else is a bug, and in
   disk mode the check doubles as the path-traversal guard: known literal
   prefixes, no dots or slashes in the name. `render/` holds frame images `/i/` redirects to
   (server/render/previews.ts): public daily images and individual captures, safe to expire by a lifecycle rule. */
function assertKey(key: string) {
  if (!/^(thumb\/|render\/|bg\/|iconify\/|pexels\/)?[A-Za-z0-9_-]+\.[a-z0-9]+$/.test(key))
    throw new Error(`malformed storage key: ${key}`)
}

let s3: S3Client | undefined
async function client(): Promise<S3Client> {
  if (!s3) {
    /* loaded on demand so dev without a bucket never pays for the SDK */
    const { S3Client } = await import('@aws-sdk/client-s3')
    s3 = new S3Client({
      region: env.REGION,
      endpoint: env.ENDPOINT,
      credentials:
        env.ACCESS_KEY_ID && env.SECRET_ACCESS_KEY
          ? { accessKeyId: env.ACCESS_KEY_ID, secretAccessKey: env.SECRET_ACCESS_KEY }
          : undefined,
    })
  }
  return s3
}

export async function putObject(key: string, body: Buffer, mime: string): Promise<void> {
  assertKey(key)
  if (BUCKET) {
    const { PutObjectCommand } = await import('@aws-sdk/client-s3')
    await (await client()).send(new PutObjectCommand({ Bucket: BUCKET, Key: key, Body: body, ContentType: mime }))
    return
  }
  await fs.mkdir(path.dirname(path.join(DISK_DIR, key)), { recursive: true })
  await fs.writeFile(path.join(DISK_DIR, key), body)
}

/** Check one bucket object without downloading it. A missing image is a normal cache miss. */
export async function bucketObjectExists(key: string): Promise<boolean> {
  assertKey(key)
  const { HeadObjectCommand } = await import('@aws-sdk/client-s3')
  const bucket = await client()
  try {
    await bucket.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }), {
      abortSignal: AbortSignal.timeout(2000),
    })
    return true
  } catch (error) {
    if ((error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404) return false
    throw error
  }
}

/* A signed link is the same for everyone inside one window, so browsers and anything in front of the
   bucket cache it; it stays valid one window past its own, so a link handed out late still works */
const LINK_WINDOW_MS = 24 * 60 * 60_000

/** The window a signed link made at `now` belongs to: when it started and how long is left of it. */
export function linkWindow(now: number): { start: Date; secondsLeft: number } {
  const start = Math.floor(now / LINK_WINDOW_MS) * LINK_WINDOW_MS
  return { start: new Date(start), secondsLeft: Math.max(1, Math.ceil((start + LINK_WINDOW_MS - now) / 1000)) }
}

/** Whether browsers are sent to the bucket for bytes (ASSET_REDIRECTS, with a bucket to send them to). */
export function redirectsOn(): boolean {
  return !!BUCKET && env.ASSET_REDIRECTS
}

/**
 * A link a browser can fetch `key` from without this server carrying the bytes, or null where there
 * is none to give (bytes on local disk, or ASSET_REDIRECTS off). `maxAge` is how long the caller may
 * let a redirect to it be cached. Nothing is asked of the bucket: a key that does not exist is the
 * bucket's 404.
 */
export async function signedGetUrl(
  key: string,
  options: { downloadAs?: string; cacheControl?: string; now?: number } = {},
): Promise<{ url: string; maxAge: number } | null> {
  assertKey(key)
  if (!redirectsOn()) return null
  const [{ GetObjectCommand }, { getSignedUrl }] = await Promise.all([
    import('@aws-sdk/client-s3'),
    import('@aws-sdk/s3-request-presigner'),
  ])
  const { start, secondsLeft } = linkWindow(options.now ?? Date.now())
  const command = new GetObjectCommand({
    Bucket: BUCKET,
    Key: key,
    /* an upload never changes under its key; an object that does (a frame image) says for how long it may be kept */
    ResponseCacheControl: options.cacheControl ?? `public, max-age=${LINK_WINDOW_MS / 1000}, immutable`,
    ResponseContentDisposition: options.downloadAs ? `attachment; filename="${options.downloadAs}"` : undefined,
  })
  const url = await getSignedUrl(await client(), command, {
    signingDate: start,
    expiresIn: (2 * LINK_WINDOW_MS) / 1000,
  })
  linkOrigin = new URL(url).origin
  return { url, maxAge: secondsLeft }
}

/* where signed links point, known once the first is made: a redirect to one always follows its making */
let linkOrigin: string | undefined

/** Whether `url` is a signed link into the bucket, as `signedGetUrl` hands out. The server's own
 *  renderer follows the `/a/` redirect to one, and loads it as it loads `/a/` itself: not as a
 *  stranger's resource with a size limit (server/render/screenshot.ts). */
export function isSignedLinkUrl(url: URL): boolean {
  return url.origin === linkOrigin && url.searchParams.has('X-Amz-Signature')
}

export async function deleteObject(key: string): Promise<void> {
  assertKey(key)
  if (BUCKET) {
    const { DeleteObjectCommand } = await import('@aws-sdk/client-s3')
    await (await client()).send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key }))
    return
  }
  await fs.rm(path.join(DISK_DIR, key), { force: true })
}

export async function getObject(key: string, signal?: AbortSignal): Promise<Buffer | null> {
  assertKey(key)
  if (BUCKET) {
    try {
      const { GetObjectCommand } = await import('@aws-sdk/client-s3')
      const out = await (
        await client()
      ).send(new GetObjectCommand({ Bucket: BUCKET, Key: key }), { abortSignal: signal })
      return Buffer.from(await out.Body!.transformToByteArray())
    } catch (e) {
      if ((e as { name?: string }).name === 'NoSuchKey') return null
      throw e
    }
  }
  try {
    return await fs.readFile(path.join(DISK_DIR, key), { signal })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw e
  }
}
