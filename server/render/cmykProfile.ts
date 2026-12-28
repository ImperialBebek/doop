import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { env } from '../env.ts'

/**
 * The print profile: the CMYK ICC profile print colors are converted
 * through for the PDF. Ghostscript embeds it as the output intent.
 * `PRINT_CMYK_PROFILE` names the default one (FOGRA39 for European offset,
 * GRACoL for US commercial print), `PRINT_PROFILES_DIR` holds more an export
 * may pick; unset, the generic profile Ghostscript ships is used.
 */

const GHOSTSCRIPT_SHARES = ['/usr/share/ghostscript', '/usr/local/share/ghostscript', '/opt/homebrew/share/ghostscript']

function shippedProfile(): string | null {
  const debian = '/usr/share/color/icc/ghostscript/default_cmyk.icc'
  if (existsSync(debian)) return debian
  for (const share of GHOSTSCRIPT_SHARES) {
    if (!existsSync(share)) continue
    for (const version of readdirSync(share).sort().reverse()) {
      const candidate = join(share, version, 'iccprofiles', 'default_cmyk.icc')
      if (existsSync(candidate)) return candidate
    }
  }
  return null
}

export interface PrintProfile {
  id: string
  /** what the export picker shows */
  name: string
  /** the printing condition the PDF names in its output intent (FOGRA39, CGATS21_CRPC6, …) */
  condition: string
  path: string
}

/** Printing conditions recognised from a profile's description or file name. */
const CONDITIONS: readonly [RegExp, string, string][] = [
  [/iso\s*coated\s*v2|fogra\s*39/i, 'FOGRA39', 'Europe, coated paper'],
  [/pso\s*coated\s*v3|fogra\s*51/i, 'FOGRA51', 'Europe, coated paper'],
  [/pso\s*uncoated\s*v3|fogra\s*52/i, 'FOGRA52', 'Europe, uncoated paper'],
  [/ecicmyk|fogra\s*5[39]/i, 'FOGRA59', 'eciCMYK v2, exchange space'],
  [/gracol/i, 'CGATS21_CRPC6', 'US, coated paper'],
  [/swop/i, 'CGATS TR 001', 'US, web offset'],
  [/japan\s*color/i, 'JC200103', 'Japan'],
]

/** The `desc` text of an ICC profile (v2 textDescription or v4 mluc), and whether it is CMYK. */
export function readIcc(bytes: Buffer): { cmyk: boolean; description: string | null } | null {
  if (bytes.length < 132 || bytes.toString('latin1', 36, 40) !== 'acsp') return null
  const size = bytes.readUInt32BE(0)
  const tags = bytes.readUInt32BE(128)
  if (size > bytes.length || 132 + 12 * tags > size) return null
  const cmyk = bytes.toString('latin1', 16, 20) === 'CMYK'
  for (let i = 0; i < tags; i++) {
    const at = 132 + i * 12
    if (bytes.toString('latin1', at, at + 4) !== 'desc') continue
    const offset = bytes.readUInt32BE(at + 4)
    const length = bytes.readUInt32BE(at + 8)
    if (length < 12 || offset + length > size) return null
    const tag = bytes.subarray(offset, offset + length)
    const type = tag.toString('latin1', 0, 4)
    if (type === 'desc') {
      const count = tag.readUInt32BE(8)
      if (12 + count > length) return null
      return {
        cmyk,
        description: tag
          .toString('latin1', 12, 12 + count)
          .replace(/\0+$/, '')
          .trim(),
      }
    }
    if (type === 'mluc') {
      const records = tag.readUInt32BE(8)
      if (length < 28 || records === 0 || tag.readUInt32BE(12) !== 12 || 16 + records * 12 > length) return null
      const count = tag.readUInt32BE(20)
      const start = tag.readUInt32BE(24)
      if (count % 2 || start < 16 + records * 12 || start + count > length) return null
      const text = Buffer.from(tag.subarray(start, start + count))
        .swap16()
        .toString('utf16le')
      return { cmyk, description: text.replace(/\0+$/, '').trim() }
    }
  }
  return { cmyk, description: null }
}

function profileFrom(path: string, id: string, fallbackName: string): PrintProfile | null {
  let bytes: Buffer
  try {
    bytes = readFileSync(path)
  } catch {
    return null
  }
  const icc = readIcc(bytes)
  if (!icc?.cmyk) return null
  const label = icc.description || fallbackName
  const known = CONDITIONS.find(([pattern]) => pattern.test(label) || pattern.test(path))
  return {
    id,
    name: known ? `${known[1]} · ${label} (${known[2]})` : label,
    condition: known?.[1] ?? label,
    path,
  }
}

let registry: PrintProfile[] | undefined

/**
 * The CMYK profiles an export may pick. The default comes first: `PRINT_CMYK_PROFILE` when set, else
 * Ghostscript's generic profile. Every CMYK .icc/.icm in `PRINT_PROFILES_DIR` (FOGRA39/51/52, eciCMYK,
 * GRACoL, …, whichever the operator put there) follows as a choice, never the default: a folder of
 * profiles says what may be picked, not what a press should get unasked.
 */
export function printProfiles(): PrintProfile[] {
  if (registry) return registry
  const found: PrintProfile[] = []
  if (env.PRINT_CMYK_PROFILE) {
    const profile = profileFrom(env.PRINT_CMYK_PROFILE, 'default', 'Custom CMYK profile')
    if (profile)
      found.push(env.PRINT_CMYK_PROFILE_NAME ? { ...profile, condition: env.PRINT_CMYK_PROFILE_NAME } : profile)
  }
  const shipped = shippedProfile()
  if (shipped && !found.some((p) => p.path === shipped)) {
    found.push({ id: 'generic', name: 'Generic CMYK (Ghostscript)', condition: 'Generic CMYK', path: shipped })
  }
  if (env.PRINT_PROFILES_DIR && existsSync(env.PRINT_PROFILES_DIR)) {
    for (const file of readdirSync(env.PRINT_PROFILES_DIR).sort()) {
      if (!/\.ic[cm]$/i.test(file)) continue
      const id = file
        .replace(/\.ic[cm]$/i, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
      const profile = profileFrom(join(env.PRINT_PROFILES_DIR, file), id, file)
      if (profile && !found.some((p) => p.path === profile.path)) found.push(profile)
    }
  }
  registry = found
  return found
}

/** A profile by id, the default (the first) when the id is unknown or not given; null when there is none. */
export function printProfile(id?: string): PrintProfile | null {
  const all = printProfiles()
  return all.find((profile) => profile.id === id) ?? all[0] ?? null
}

/** The default profile's file, or null when there is none on this server. */
export function printProfilePath(): string | null {
  return printProfile()?.path ?? null
}
