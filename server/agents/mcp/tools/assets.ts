import { env } from '../../../env.ts'
import { reportCaughtToolError } from '../diagnostics.ts'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { TOOL_SHAPES } from '../../agentToolShapes.ts'
import { MAX_FONT_BYTES } from '../../../../shared/fonts.ts'
import { addCanvasFont, checkCanvasFont, uploadedFontResult } from '../../../assets/canvasFontUpload.ts'
import * as assets from '../../../assets/assets.ts'
import { uploadCap } from '../../../workspaces/entitlements.ts'
import { IMAGE_UPLOAD_LIMITS } from '../../guide.ts'
import { keep } from '../../../db/writes/journal.ts'
import { text, err } from '../responses.ts'
import {
  UploadLimitError,
  startUpload,
  takeUploadSlots,
  UPLOADS_PER_MIN,
  UPLOAD_BATCH_SIZE,
  UPLOAD_CONCURRENCY,
} from '../rateLimits.ts'
import { agentName, type ToolContext } from '../context.ts'

const uploadLimits = `Images and fonts share a per-account limit of ${UPLOADS_PER_MIN} files and ${env.MCP_UPLOAD_MIB_PER_MIN} MiB per minute, with up to ${UPLOAD_CONCURRENCY} simultaneous uploads.`

async function readUpload(
  data: string | undefined,
  url: string | undefined,
  cap: number,
  charge: (size: number) => void,
) {
  if (!data) return assets.fetchRemote(url!, cap, charge)
  const buf = Buffer.from(data.replace(/^data:[^,]*;base64,/, ''), 'base64')
  charge(buf.length)
  return buf
}

export function registerAssetTools(server: McpServer, ctx: ToolContext): void {
  const { owner, ownerId, canvasFor, noCanvas } = ctx

  server.registerTool(
    'upload_asset',
    {
      title: 'Upload an image asset',
      description: `Upload an image (png/jpg/webp/avif/gif/svg, ${IMAGE_UPLOAD_LIMITS}) and get back a permanent public URL to reference in frame HTML (<img src>, CSS background) — use this instead of inlining data: URIs. Pick ONE input by where the file lives: (1) remote — pass source_url and the server fetches it; (2) LOCAL FILE — pass local_file=true to receive a one-time upload URL and a ready-to-run curl command, run it in your shell, and the curl response JSON contains the permanent url. For multiple local images, pass count (1–${UPLOAD_BATCH_SIZE}) to receive upload_urls, one per file. (3) data — base64, LAST RESORT for tiny files (under ~100 KB) when you cannot run shell commands; larger base64 payloads are slow and corrupt easily. ${uploadLimits} Icons from search_icons and photos from search_images are already hosted and need no upload.`,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        count: z
          .number()
          .int()
          .min(1)
          .max(UPLOAD_BATCH_SIZE)
          .optional()
          .describe(
            'Only with local_file=true. Returns an array of single-use upload_urls. Omit for one URL and a curl command.',
          ),
        source_url: z.string().optional().describe('Public http(s) URL to fetch the file from (remote files)'),
        local_file: z
          .boolean()
          .optional()
          .describe('true = the file is on YOUR machine: returns a one-time upload URL + curl command to run'),
        data: z
          .string()
          .optional()
          .describe('The file as base64 (raw base64 or a data: URL). Last resort, tiny files only.'),
        canvas_id: z.string().describe('The canvas this asset belongs to'),
        agent_name: agentName,
      },
    },
    async ({ data, source_url, local_file, count, canvas_id, agent_name }) => {
      if (count !== undefined && !local_file) return err('count requires local_file=true')
      const provided = [data, source_url, local_file].filter(Boolean).length
      if (provided !== 1)
        return err(
          'provide exactly one of: source_url (remote file), local_file=true (local file — returns a curl command), or data (small base64)',
        )
      if (!(await canvasFor(canvas_id, 'edit'))) return noCanvas(canvas_id)
      const key = ownerId ?? agent_name
      const limited = takeUploadSlots(key, count)
      if (limited) return err(limited)
      if (local_file) {
        const { tokens, expiresAt } = assets.createUploadTickets(
          { canvasId: canvas_id, ownerId, uploadedBy: agent_name },
          count ?? 1,
        )
        const upload_urls = tokens.map((token) => `${env.BETTER_AUTH_URL}/u/${token}`)
        if (count !== undefined)
          return text({
            ok: true,
            upload_urls,
            expires_at: new Date(expiresAt).toISOString(),
            note: `Run curl -sS -T "<file>" "<upload_url>" once per URL, up to ${UPLOAD_CONCURRENCY} at a time. Each URL expires in 15 minutes. Each response contains the permanent public url.`,
          })
        const upload_url = upload_urls[0]!
        return text({
          ok: true,
          upload_url,
          command: `curl -sS -T "<path-to-your-file>" ${upload_url}`,
          expires_at: new Date(expiresAt).toISOString(),
          note: 'One-time upload URL (single use, 15 min). Run the curl command in your shell with your real file path — its JSON response contains the permanent public url to use in frame HTML. Request a fresh ticket for each file.',
        })
      }
      try {
        using upload = startUpload(key)
        const cap = await uploadCap({ canvasId: canvas_id, userId: ownerId })
        const buf = await readUpload(data, source_url, cap.bytes, upload.charge)
        keep()
        const asset = await assets.createAsset(buf, { canvasId: canvas_id, ownerId, uploadedBy: agent_name }, cap)
        const url = `${env.BETTER_AUTH_URL}/a/${asset.id}.${asset.ext}`
        const result = text({
          ok: true,
          url,
          mime: asset.mime,
          size_bytes: asset.size,
          usage: `<img src="${url}" alt="">`,
          note: 'Permanent public URL — safe to reference in any frame on any canvas.',
        })
        return result
      } catch (e) {
        if (!(e instanceof UploadLimitError)) reportCaughtToolError(e)
        return err(e instanceof Error ? e.message : 'upload failed')
      }
    },
  )

  server.registerTool(
    'upload_font',
    {
      title: 'Add a font to the canvas’s library',
      description: `Add a font file (ttf/otf/woff/woff2, one face per file, max 10 MB) to the font library this canvas designs with: its workspace's, or its owner's own on a personal canvas. Then name the family in CSS (font-family: "Family", sans-serif) and Doop writes the @font-face into every frame that uses it. This is how a font that is not in get_canvas's fonts or webFonts gets into a design: never inline the file as a base64 data: URI. Upload each weight and style you use as its own file; a file for a face the library already has replaces it. Pick ONE input: (1) source_url, a public URL of the font file itself (not a CSS file); (2) local_file=true for a file on your machine, which returns a one-time upload URL and a curl command to run; (3) data, base64, last resort for a small file when you cannot run shell commands. For a local file, pass family if known. A full library only accepts existing families. ${uploadLimits}`,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      inputSchema: {
        canvas_id: z.string().describe('The canvas whose font library gets the font'),
        ...TOOL_SHAPES.upload_font,
        agent_name: agentName,
      },
    },
    async ({ canvas_id, source_url, local_file, data, file_name, family, agent_name }) => {
      if ([data, source_url, local_file].filter(Boolean).length !== 1)
        return err(
          'provide exactly one of: source_url (a public font file), local_file=true (a file on your machine — returns a curl command), or data (small base64)',
        )
      if (!(await canvasFor(canvas_id, 'edit'))) return noCanvas(canvas_id)
      if (!ownerId) return err('fonts are added by a signed-in account; connect with your Doop account')
      try {
        if (local_file || family) await checkCanvasFont(canvas_id, ownerId, family)
        const limited = takeUploadSlots(ownerId)
        if (limited) return err(limited)
        if (local_file) {
          const { tokens, expiresAt } = assets.createUploadTickets(
            {
              canvasId: canvas_id,
              ownerId,
              uploadedBy: owner ?? agent_name,
              kind: 'font',
            },
            1,
          )
          /* the trailing slash makes curl append the local file name, which the library keeps */
          const upload_url = `${env.BETTER_AUTH_URL}/u/${tokens[0]}/`
          return text({
            ok: true,
            upload_url,
            command: `curl -sS -T "<path-to-your-font-file>" ${upload_url}`,
            expires_at: new Date(expiresAt).toISOString(),
            note: 'One-time upload URL (single use, 15 min). Run the curl command with your real file path. Its JSON response names the family to use in CSS. Request a fresh ticket for each file.',
          })
        }
        using upload = startUpload(ownerId)
        const buf = await readUpload(data, source_url, MAX_FONT_BYTES, upload.charge)
        const name =
          file_name ?? (source_url ? decodeURIComponent(new URL(source_url).pathname.split('/').pop() ?? '') : '')
        const font = await addCanvasFont(canvas_id, { id: ownerId, name: owner ?? agent_name }, buf, name || 'font')
        return text(uploadedFontResult(font))
      } catch (e) {
        if (!(e instanceof UploadLimitError)) reportCaughtToolError(e)
        return err(e instanceof Error ? e.message : 'upload failed')
      }
    },
  )
}
