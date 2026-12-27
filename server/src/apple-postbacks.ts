import { createPublicKey, verify } from 'node:crypto'
import type pg from 'pg'
import { z } from 'zod'
import { withApp, withoutApp, type Client } from './db.ts'
import { text } from './ingest.ts'

const publicKey = (base64: string) => createPublicKey({ key: Buffer.from(base64, 'base64'), format: 'der', type: 'spki' })

// Apple publishes these at https://developer.apple.com/documentation/storekit/verifying-an-install-validation-postback,
// .../storekit/skadnetwork-2-release-notes and .../adattributionkit/verifying-a-postback
const PRODUCTION = publicKey('MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEWdp8GPcGqmhgzEFj9Z2nSpQVddayaPe4FMzqM9wib1+aHaaIzoHoLN9zW4K8y4SPykE3YVK3sVqW6Af0lfx3gg==')
const VERSION_2_0 = publicKey('MEkwEwYHKoZIzj0CAQYIKoZIzj0DAQEDMgAEMyHD625uvsmGq4C43cQ9BnfN2xslVT5V1nOmAMP6qaRRUll3PB1JYmgSm+62sosG')
/** AdAttributionKit names its key. The last two sign what developers make while testing. */
const NAMED_KEYS = new Map([
  ['apple-cas-identifier/0', PRODUCTION],
  ['apple-development-identifier/0', publicKey('MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAELeEDzpJEP+/qRSE5hJVC1p1J0ssUnQGMzBBbvnACBok8OVGGLgxL0myrKiy6lvRtSlLRsWit87i+vftD8AEqeQ==')],
  ['apple-development-identifier/1', publicKey('MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE8YzdO7eM97s/IJ25kdW5CZ3A14USE5IJ5Ha/vhWaxI6UBI1ZxCEvjrKxVluVGe6qWwF1BDFq+QHqKfH5u+wxHQ==')],
])

export const FORGED = 'the signature does not match'
/** Apple has moved on, or someone made it up. */
export const NOT_KNOWN = 'signed in a way that this version of openMMP does not know'

/** The fields Apple signs, in order. Conversion values and the country are not among them. */
const UP_TO_2_1 = ['version', 'ad-network-id', 'campaign-id', 'app-id', 'transaction-id', 'redownload', 'source-app-id'] as const
const SIGNED = new Map<string, readonly (keyof SkAdNetwork)[]>([
  ['2.0', UP_TO_2_1],
  ['2.1', UP_TO_2_1],
  ['2.2', [...UP_TO_2_1, 'fidelity-type']],
  ['3.0', [...UP_TO_2_1, 'fidelity-type', 'did-win']],
  ['4.0', ['version', 'ad-network-id', 'source-identifier', 'app-id', 'transaction-id', 'redownload', 'source-app-id', 'source-domain',
    'fidelity-type', 'did-win', 'postback-sequence-index']],
])
/** Apple leaves these out to protect privacy. */
const MAY_BE_MISSING = ['source-app-id', 'source-domain']
const SEPARATOR = '\u2063'

// Signed fields must all be there and look right, or the text of one could be moved into another and still match the signature.
const words = text(200)
const digits = z.union([z.int().nonnegative(), z.string().regex(/^\d{1,20}$/, 'must be a number')]).transform(String)
const values = {
  'conversion-value': z.int().min(0).max(63).optional(),
  'coarse-conversion-value': z.enum(['low', 'medium', 'high']).optional(),
}
const window = z.int().min(0).max(2)

const skAdNetworkFields = z.object({
  version: words,
  'ad-network-id': words,
  'campaign-id': digits.optional(),
  'source-identifier': digits.optional(),
  'app-id': digits,
  'transaction-id': words,
  redownload: z.boolean(),
  'source-app-id': digits.optional(),
  'source-domain': words.regex(/\./, 'must be a domain').optional(), // so that it cannot stand in for an app ID
  'fidelity-type': z.int().optional(),
  'did-win': z.boolean().optional(),
  'postback-sequence-index': window.optional(),
  'attribution-signature': z.string().max(200),
  ...values,
})
type SkAdNetwork = z.infer<typeof skAdNetworkFields>

export interface Postback {
  framework: 'skadnetwork' | 'adattributionkit'
  id: string
  /** 0, 1 or 2: which of Apple's three conversion windows it is about. */
  window: number
  appleId: string
  network: string
  sourceId: string | null
  /** Null in old versions, which only the winner receives. */
  didWin: boolean | null
  conversion: 'download' | 'redownload' | 're-engagement'
  fine: number | null
  coarse: string | null
  isTest: boolean
  /** Null when Apple signed it. */
  problem: string | null
}

export const signedText = (postback: SkAdNetwork) => (SIGNED.get(postback.version) ?? [])
  .filter((field) => postback[field] !== undefined).map((field) => String(postback[field])).join(SEPARATOR)

const skAdNetwork = skAdNetworkFields.superRefine((postback, context) => {
  const missing = SIGNED.get(postback.version)?.find((field) => postback[field] === undefined && !MAY_BE_MISSING.includes(field))
  if (missing) context.addIssue({ code: 'custom', path: [missing], message: 'is missing' })
}).transform((postback): Postback => {
  const isMatch = verify('sha256', Buffer.from(signedText(postback)), postback.version === '2.0' ? VERSION_2_0 : PRODUCTION,
    Buffer.from(postback['attribution-signature'], 'base64'))
  // A field that this version does not sign could have been added by anyone who handed the postback on.
  const signed = <Field extends keyof SkAdNetwork>(field: Field) => (SIGNED.get(postback.version)?.includes(field) ? postback[field] : undefined)
  return {
    framework: 'skadnetwork', id: postback['transaction-id'], window: signed('postback-sequence-index') ?? 0,
    appleId: postback['app-id'], network: postback['ad-network-id'], sourceId: signed('source-identifier') ?? signed('campaign-id') ?? null,
    didWin: signed('did-win') ?? null, conversion: postback.redownload ? 'redownload' : 'download',
    fine: postback['conversion-value'] ?? null, coarse: postback['coarse-conversion-value'] ?? null,
    isTest: postback['source-app-id'] === '0',
    problem: !SIGNED.has(postback.version) ? NOT_KNOWN : isMatch ? null : FORGED,
  }
})

const encodedJson = z.string().transform((part, context): unknown => {
  try {
    return JSON.parse(Buffer.from(part, 'base64url').toString())
  } catch {
    context.addIssue({ code: 'custom', message: 'is not JSON' })
    return z.NEVER
  }
})
const adAttributionKit = z.object({
  'jws-string': z.string().regex(/^[\w-]+\.[\w-]+\.[\w-]+$/, 'must have three parts').transform((jws) => {
    const [header, payload, signature] = jws.split('.') as [string, string, string]
    return { header, payload, signature, signed: `${header}.${payload}` }
  }).pipe(z.object({
    header: encodedJson.pipe(z.object({ alg: z.string(), kid: z.string() })),
    payload: encodedJson.pipe(z.object({
      'postback-identifier': words,
      'postback-sequence-index': window,
      'advertised-item-identifier': digits,
      'ad-network-identifier': words,
      'source-identifier': digits,
      'did-win': z.boolean(),
      // Apple's pages spell the last one in two ways. Its signed example has the hyphen.
      'conversion-type': z.enum(['download', 'redownload', 're-engagement', 'reengagement'])
        .transform((type) => (type === 'reengagement' ? 're-engagement' : type)),
    })),
    signature: z.string(),
    signed: z.string(),
  })),
  ...values,
}).transform(({ 'jws-string': { header, payload, signature, signed }, ...body }): Postback => {
  const key = header.alg === 'ES256' ? NAMED_KEYS.get(header.kid) : undefined
  const isMatch = key && verify('sha256', Buffer.from(signed), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url'))
  return {
    framework: 'adattributionkit', id: payload['postback-identifier'], window: payload['postback-sequence-index'],
    appleId: payload['advertised-item-identifier'], network: payload['ad-network-identifier'], sourceId: payload['source-identifier'],
    didWin: payload['did-win'], conversion: payload['conversion-type'],
    fine: body['conversion-value'] ?? null, coarse: body['coarse-conversion-value'] ?? null,
    isTest: header.kid.startsWith('apple-development-identifier/'),
    problem: !key ? NOT_KNOWN : isMatch ? null : FORGED,
  }
})

// Postgres cannot keep these characters in JSON.
const storable = z.unknown().refine((body) => !/\\u(0000|d[89a-f])/.test(JSON.stringify(body) ?? ''), 'contains a character that cannot be stored')

/** The paths are Apple's, so any web server on the domain can pass the requests on unchanged. */
export const POSTBACK_PATHS = {
  '/.well-known/skadnetwork/report-attribution/': storable.pipe(skAdNetwork),
  '/.well-known/appattribution/report-attribution/': storable.pipe(adAttributionKit),
}

export async function storePostback(pool: pg.Pool, postback: Postback, raw: unknown): Promise<'stored' | 'duplicate'> {
  const appId = await withoutApp(pool, async (db) =>
    (await db.query<{ app_id: string | null }>('select mmp.app_for_apple_id($1) as app_id', [postback.appleId])).rows[0]!.app_id)
  const insert = async (db: Client) => (await db.query(
    `insert into mmp.apple_postbacks (framework, postback_id, sequence_index, app_id, ad_network_id, source_id, did_win, conversion_type,
       fine_value, coarse_value, environment, signature_valid, problem, raw)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) on conflict do nothing`,
    [postback.framework, postback.id, postback.window, appId, postback.network, postback.sourceId, postback.didWin, postback.conversion,
      postback.fine, postback.coarse, postback.isTest ? 'test' : 'production', !postback.problem, postback.problem, JSON.stringify(raw)])).rowCount
  return await (appId ? withApp(pool, appId, insert) : withoutApp(pool, insert)) ? 'stored' : 'duplicate'
}

export interface PostbackRow {
  ad_network_id: string
  source_id: string | null
  first_downloads: number
  redownloads: number
  re_engagements: number
  /** How often each value came: 0 to 63, or low, medium, high. */
  conversion_values: Record<string, number>
  without_value: number
}

/**
 * What Apple's postbacks count, by the day they arrived: they carry no other date.
 * Each conversion counts once, by the postback for its first window. Null when none ever came.
 */
export async function countPostbacks(db: Client, start: Date, end: Date) {
  const REAL = `signature_valid and environment = 'production' and did_win is not false and sequence_index = 0`
  if (!(await db.query(`select from mmp.apple_postbacks where ${REAL} limit 1`)).rowCount) return null
  const { rows: counted } = await db.query<{ network: string; source: string | null; type: Postback['conversion']; value: string | null; count: number }>(
    `select ad_network_id as network, source_id as source, conversion_type as type, coalesce(fine_value::text, coarse_value) as value, count(*)::int as count
     from mmp.apple_postbacks where ${REAL} and received_at >= $1 and received_at < $2 group by 1, 2, 3, 4 order by 1, 2, 3, 4`, [start, end])
  const sum = (lines: typeof counted, type?: Postback['conversion']) =>
    lines.reduce((total, line) => total + (!type || line.type === type ? line.count : 0), 0)
  const split = (lines: typeof counted) => ({
    first_downloads: sum(lines, 'download'), redownloads: sum(lines, 'redownload'), re_engagements: sum(lines, 're-engagement'),
  })
  const rows = [...Map.groupBy(counted, ({ network, source }) => JSON.stringify([network, source])).values()].map((lines): PostbackRow => {
    const conversion_values: Record<string, number> = {}
    for (const { value, count } of lines) if (value !== null) conversion_values[value] = (conversion_values[value] ?? 0) + count
    return {
      ad_network_id: lines[0]!.network, source_id: lines[0]!.source, ...split(lines),
      conversion_values, without_value: sum(lines.filter(({ value }) => value === null)),
    }
  })
  return { ...split(counted), rows: rows.sort((a, b) => b.first_downloads - a.first_downloads) }
}
