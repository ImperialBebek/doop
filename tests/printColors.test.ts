import { copyFileSync, existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { designColors, normalizeHex, parsePrintColors, printColorMap } from '../shared/printColors.ts'
import { readIcc } from '../server/render/cmykProfile.ts'
import { recolorContent } from '../server/render/printExport.ts'

/** The print color map (shared/printColors.ts) and the profile registry (server/render/cmykProfile.ts). */

describe('the print color map', () => {
  it('reads a map, the last entry for a color winning', () => {
    expect(
      parsePrintColors([
        { hex: '#00AEEF', cmyk: { c: 90, m: 0, y: 0, k: 0 } },
        { hex: '00aeef', cmyk: { c: 100, m: 0, y: 0, k: 0 } },
      ]),
    ).toEqual([{ hex: '#00aeef', cmyk: { c: 100, m: 0, y: 0, k: 0 } }])
  })

  it('refuses what it cannot print', () => {
    expect(parsePrintColors('x')).toMatch(/list/)
    expect(parsePrintColors([{ hex: 'blue', cmyk: { c: 0, m: 0, y: 0, k: 0 } }])).toMatch(/invalid color/)
    expect(parsePrintColors([{ hex: '#000', cmyk: { c: 0, m: 0, y: 0, k: 120 } }])).toMatch(/invalid inks/)
  })

  it('lists the solid colors a design names, with how often', () => {
    const css = 'color:#00AEEF;background:rgb(0, 174, 239);border:1px solid black;fill:rgba(1,2,3,.5);x:#abc'
    expect(designColors(css)).toEqual([
      { hex: '#00aeef', uses: 2 },
      { hex: '#000000', uses: 1 },
      { hex: '#aabbcc', uses: 1 },
    ])
    expect(normalizeHex('#ABC')).toBe('#aabbcc')
  })

  it('prints a mapped color as its inks without a token', () => {
    const mapped = printColorMap([{ hex: '#00aeef', cmyk: { c: 100, m: 0, y: 0, k: 0 } }])
    expect(recolorContent('0 .6824 .9373 rg', mapped, false)).toBe('1 0 0 0 k')
  })

  it('uses the explicit grey mapping before pure-black handling and tracks inks actually printed', () => {
    const mapped = printColorMap([{ hex: '#000000', cmyk: { c: 80, m: 80, y: 80, k: 100 } }])
    const used = new Set<string>()
    expect(recolorContent('0 g 0 G', mapped, true, used)).toBe('0.8 0.8 0.8 1 k 0.8 0.8 0.8 1 K')
    expect([...used]).toEqual(['#000000'])
  })
})

const GS_PROFILES = '/usr/share/color/icc/ghostscript'

describe('print profiles', () => {
  afterEach(() => {
    vi.resetModules()
    vi.unstubAllEnvs()
  })

  it('rejects a truncated description or an invalid UTF-16 record without modifying the profile', () => {
    const profile = Buffer.alloc(176)
    profile.writeUInt32BE(profile.length, 0)
    profile.write('CMYK', 16)
    profile.write('acsp', 36)
    profile.writeUInt32BE(1, 128)
    profile.write('desc', 132)
    profile.writeUInt32BE(144, 136)
    profile.writeUInt32BE(32, 140)
    profile.write('mluc', 144)
    profile.writeUInt32BE(1, 152)
    profile.writeUInt32BE(12, 156)
    profile.writeUInt32BE(4, 164)
    profile.writeUInt32BE(28, 168)
    profile.writeUInt16BE(65, 172)
    profile.writeUInt16BE(66, 174)
    const original = Buffer.from(profile)
    expect(readIcc(profile)).toEqual({ cmyk: true, description: 'AB' })
    expect(profile).toEqual(original)
    profile.writeUInt32BE(3, 164)
    expect(readIcc(profile)).toBeNull()
    profile.write('desc', 144)
    profile.writeUInt32BE(100, 152)
    expect(readIcc(profile)).toBeNull()
    profile.writeUInt32BE(4, 140)
    expect(readIcc(profile)).toBeNull()
  })

  it.skipIf(!existsSync(join(GS_PROFILES, 'ps_cmyk.icc')))(
    'offers the generic profile as the default, then every CMYK profile in PRINT_PROFILES_DIR, named from its description',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'doop-profiles-'))
      copyFileSync(join(GS_PROFILES, 'ps_cmyk.icc'), join(dir, 'Press Profile.icc'))
      /* an RGB profile is no print profile */
      copyFileSync(join(GS_PROFILES, 'srgb.icc'), join(dir, 'srgb.icc'))
      writeFileSync(join(dir, 'notes.txt'), 'not a profile')
      vi.stubEnv('PRINT_PROFILES_DIR', dir)
      /* env.ts reads the environment once: a fresh copy of the modules sees the stub */
      vi.resetModules()
      const { printProfiles, printProfile } = await import('../server/render/cmykProfile.ts')
      expect(printProfiles().map(({ id, name }) => ({ id, name }))).toEqual([
        { id: 'generic', name: 'Generic CMYK (Ghostscript)' },
        { id: 'press-profile', name: 'Artifex PS CMYK Profile' },
      ])
      expect(printProfile('nope')?.id).toBe('generic')
      expect(printProfile('press-profile')?.id).toBe('press-profile')
    },
  )
})
