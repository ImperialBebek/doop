import { recordOf } from '../shared/isRecord.ts'
// Run with Node from the repository root. Only the review job receives the API key.
import { sign } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { changelogSection } from './discord-release.ts'

const appId = '6820090720' // Doop Design, design.doop.ios
type Resource = {
  type: string
  id: string
  attributes?: Record<string, unknown>
  relationships?: Record<string, { data?: { id: string } | null }>
}
type Release = { version: string; build: string; notes: string }
type Request = (path: string, method?: 'POST' | 'PATCH', data?: object) => Promise<Resource[]>

export function releaseNotes(markdown: string, version: string) {
  const notes = changelogSection(markdown, version)
    .filter(({ heading }) => ['Features', 'Bug Fixes', 'Performance', 'Reverts'].includes(heading))
    .flatMap(({ entries }) => entries.map((entry) => '• ' + entry.replace(/^\*\*[^*]+:\*\*\s*/, '')))
    .join('\n')
  if (!notes || notes.length > 4000 || /[<>]/.test(notes))
    throw new Error('Check the iOS changelog for missing or invalid release notes')
  return notes
}

function release(): Release {
  const version = readFileSync('ios/version.txt', 'utf8').trim()
  const build = process.env.GITHUB_RUN_NUMBER
  const project = readFileSync('ios/Doop.xcodeproj/project.pbxproj', 'utf8')
  const versions = [...project.matchAll(/MARKETING_VERSION = ([^;]+);/g)]
  if (
    !/^\d+\.\d+\.\d+$/.test(version) ||
    process.env.GITHUB_REF !== 'refs/tags/ios-v' + version ||
    !build ||
    !/^\d+$/.test(build) ||
    versions.length !== 4 ||
    versions.some((m) => m[1] !== version) ||
    recordOf(JSON.parse(readFileSync('.release-please-manifest.json', 'utf8'))).ios !== version
  )
    throw new Error('Check the iOS release tag, build number, manifest and Xcode target versions')
  return { version, build, notes: releaseNotes(readFileSync('ios/CHANGELOG.md', 'utf8'), version) }
}

function token() {
  const {
    APP_STORE_CONNECT_KEY_ID: kid,
    APP_STORE_CONNECT_ISSUER_ID: iss,
    APP_STORE_CONNECT_PRIVATE_KEY: key,
  } = process.env
  if (!kid || !iss || !key) throw new Error('Missing App Store Connect credentials')
  const encode = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url')
  const iat = Math.floor(Date.now() / 1000)
  const claims =
    encode({ alg: 'ES256', kid, typ: 'JWT' }) + '.' + encode({ iss, iat, exp: iat + 600, aud: 'appstoreconnect-v1' })
  return claims + '.' + sign('sha256', Buffer.from(claims), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')
}

const request: Request = async (path, method, data) => {
  const res = await fetch('https://api.appstoreconnect.apple.com/v1/' + path, {
    method: method ?? 'GET',
    redirect: 'error',
    signal: AbortSignal.timeout(30000),
    headers: { authorization: 'Bearer ' + token(), 'content-type': 'application/json' },
    body: data ? JSON.stringify({ data }) : undefined,
  })
  const json = (await res.json()) as {
    data: Resource | Resource[] | null
    links?: { next?: string }
    errors?: { code: string; detail: string }[]
  }
  if (!res.ok)
    throw new Error(
      'Apple ' + res.status + ' ' + path + ': ' + json.errors?.map((e) => e.code + ' ' + e.detail).join(', '),
    )
  if (json.links?.next) throw new Error('Unexpected additional results for ' + path)
  return json.data ? [json.data].flat() : []
}

function unique(rows: Resource[]) {
  if (rows.length > 1) throw new Error('Ambiguous App Store Connect response')
  return rows[0]
}

async function processedBuild({ version, build }: Release, api: Request, pause: () => Promise<void>) {
  const query = new URLSearchParams({
    'filter[app]': appId,
    'filter[preReleaseVersion.platform]': 'IOS',
    'filter[preReleaseVersion.version]': version,
    'filter[version]': build,
  })
  for (let attempt = 0; attempt < 110; attempt++) {
    const found = unique(await api('builds?' + query))
    if (found) {
      const a = found.attributes
      if (a?.version !== build || a.expired || !['VALID', 'PROCESSING'].includes(String(a.processingState)))
        throw new Error('Build ' + build + ' is unavailable: ' + a?.processingState)
      if (a.processingState === 'VALID') return found
    }
    await pause()
  }
  throw new Error('Timed out processing build ' + build + '. Re-run the failed review job after processing.')
}

const ref = (type: string, id: string) => ({ data: { type, id } })

export async function submit(
  release: Release,
  api: Request = request,
  pause: () => Promise<void> = () => delay(30000),
) {
  const { version, notes } = release
  const build = await processedBuild(release, api, pause)
  const versions = 'apps/' + appId + '/appStoreVersions?filter[platform]=IOS&filter[versionString]=' + version
  let target = unique(await api(versions))
  const state = target?.attributes?.appVersionState
  if (target && state !== 'PREPARE_FOR_SUBMISSION' && state !== 'READY_FOR_REVIEW') {
    if (
      [
        'WAITING_FOR_REVIEW',
        'IN_REVIEW',
        'READY_FOR_DISTRIBUTION',
        'PROCESSING_FOR_DISTRIBUTION',
        'PENDING_APPLE_RELEASE',
      ].includes(String(state)) &&
      unique(await api('appStoreVersions/' + target.id + '/build'))?.id === build.id
    )
      return String(state)
    throw new Error('Version already exists in state ' + state + '. Check App Store Connect.')
  }

  const reviews = await api(
    'reviewSubmissions?filter[app]=' +
      appId +
      '&filter[platform]=IOS&filter[state]=READY_FOR_REVIEW,WAITING_FOR_REVIEW,IN_REVIEW,UNRESOLVED_ISSUES,CANCELING,COMPLETING',
  )
  let review = unique(reviews)
  if (review && (review.attributes?.state !== 'READY_FOR_REVIEW' || state !== 'READY_FOR_REVIEW'))
    throw new Error('Another iOS submission needs attention in App Store Connect')
  const app = ref('apps', appId)
  const relationships = { build: ref('builds', build.id) }
  const attributes = { releaseType: 'AFTER_APPROVAL' }
  if (!target) {
    target = unique(
      await api('appStoreVersions', 'POST', {
        type: 'appStoreVersions',
        attributes: { ...attributes, versionString: version, platform: 'IOS' },
        relationships: { ...relationships, app },
      }),
    )
    if (!target) throw new Error('No iOS version returned')
  } else if (state === 'PREPARE_FOR_SUBMISSION') {
    const attached = unique(await api('appStoreVersions/' + target.id + '/build'))
    if (attached && attached.id !== build.id) throw new Error('Another build is attached to this version')
    await api('appStoreVersions/' + target.id, 'PATCH', {
      type: 'appStoreVersions',
      id: target.id,
      attributes,
      relationships,
    })
  }
  const path = 'appStoreVersions/' + target.id
  const locales = await api(path + '/appStoreVersionLocalizations')
  if (locales.length !== 1 || locales[0]?.attributes?.locale !== 'en-US')
    throw new Error('Review localized release notes in App Store Connect')
  if (state === 'READY_FOR_REVIEW') {
    if (locales[0].attributes.whatsNew !== notes) throw new Error('Draft release notes differ from the iOS changelog')
  } else {
    const id = locales[0].id
    await api('appStoreVersionLocalizations/' + id, 'PATCH', {
      type: 'appStoreVersionLocalizations',
      id,
      attributes: { whatsNew: notes },
    })
    review = unique(
      await api('reviewSubmissions', 'POST', {
        type: 'reviewSubmissions',
        attributes: { platform: 'IOS' },
        relationships: { app },
      }),
    )
    if (!review) throw new Error('Apple returned no review draft')
    await api('reviewSubmissionItems', 'POST', {
      type: 'reviewSubmissionItems',
      relationships: {
        reviewSubmission: ref('reviewSubmissions', review.id),
        appStoreVersion: ref('appStoreVersions', target.id),
      },
    })
  }
  if (!review) throw new Error('Review draft not found')
  // Re-read the full draft immediately before submitting. Never submit other items.
  const items = await api('reviewSubmissions/' + review.id + '/items?include=appStoreVersion')
  if (
    items.length !== 1 ||
    items[0]?.relationships?.appStoreVersion?.data?.id !== target.id ||
    unique(await api(path + '/build'))?.id !== build.id ||
    unique(await api(path))?.attributes?.releaseType !== 'AFTER_APPROVAL'
  )
    throw new Error('Unexpected draft contents, release settings or build. Check App Store Connect.')
  const submitted = unique(
    await api('reviewSubmissions/' + review.id, 'PATCH', {
      type: 'reviewSubmissions',
      id: review.id,
      attributes: { submitted: true },
    }),
  )
  const result = submitted?.attributes?.state
  if (result !== 'WAITING_FOR_REVIEW' && result !== 'IN_REVIEW')
    throw new Error('Check Apple submission status: ' + result)
  return result
}

if (import.meta.main) {
  const details = release()
  console.log('iOS', details.version, 'build', details.build, '\n' + details.notes)
  if (process.argv[2] === '--submit') console.log('App Review:', await submit(details))
  else if (process.argv[2] !== '--check') throw new Error('Expected --check or --submit')
}
