import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { after, test } from 'node:test'
import pg from 'pg'
import worker from '../../edge/worker.ts'
import { createApi } from '../src/api.ts'
import { FORGED, NOT_KNOWN, signedText } from '../src/apple-postbacks.ts'
import { createApp } from '../src/apps.ts'
import { runChecks } from '../src/checks.ts'
import { createReader } from '../src/readers.ts'
import { report } from '../src/reports.ts'
import { testDatabase } from './database.ts'

const { pool, url } = await testDatabase()
after(() => pool.end())
const rulesYaml = await readFile(new URL('../../openmmp.example.yaml', import.meta.url), 'utf8')

// Apple's published examples, with Apple's real signatures. From
// https://developer.apple.com/documentation/storekit/verifying-an-install-validation-postback
const WEB_HIGH = {
  version: '4.0', 'ad-network-id': 'com.example', 'source-identifier': '5239', 'app-id': 525463029,
  'transaction-id': '6aafb7a5-0170-41b5-bbe4-fe71dedf1e30', redownload: false, 'source-domain': 'example.com', 'fidelity-type': 1,
  'did-win': true, 'conversion-value': 63, 'postback-sequence-index': 0,
  'attribution-signature': 'MEUCIGRmSMrqedNu6uaHyhVcifs118R5z/AB6cvRaKrRRHWRAiEAv96ne3dKQ5kJpbsfk4eYiePmrZUU6sQmo+7zfP/1Bxo=',
}
const { 'conversion-value': _, ...rest } = WEB_HIGH
const WEB_LOW = {
  ...rest, 'source-identifier': '39', 'transaction-id': '6aafb7a5-0170-41b5-bbe4-fe71dedf1e31', 'coarse-conversion-value': 'high',
  'attribution-signature': 'MEUCIQD4rX6eh38qEhuUKHdap345UbmlzA7KEZ1bhWZuYM8MJwIgMnyiiZe6heabDkGwOaKBYrUXQhKtF3P/ERHqkR/XpuA=',
}
// https://developer.apple.com/documentation/storekit/combining-parameters-for-skadnetwork-3-postbacks
const V3_WON = {
  version: '3.0', 'ad-network-id': 'example123.skadnetwork', 'campaign-id': 42, 'transaction-id': '6aafb7a5-0170-41b5-bbe4-fe71dedf1e28',
  'app-id': 525463029, 'attribution-signature': 'MEYCIQD5eq3AUlamORiGovqFiHWI4RZT/PrM3VEiXUrsC+M51wIhAPMANZA9c07raZJ64gVaXhB9+9yZj/X6DcNxONdccQij',
  redownload: true, 'source-app-id': 1234567891, 'fidelity-type': 1, 'conversion-value': 20, 'did-win': true,
}
const V3_LOST = {
  version: '3.0', 'ad-network-id': 'example123.skadnetwork', 'campaign-id': 42, 'transaction-id': 'f9ac267a-a889-44ce-b5f7-0166d11461f0',
  'app-id': 525463029, 'attribution-signature': 'MEUCIQDDetUtkyc/MiQvVJ5I6HIO1E7l598572Wljot2Onzd4wIgVJLzVcyAV+TXksGNoa0DTMXEPgNPeHCmD4fw1ABXX0g=',
  redownload: true, 'fidelity-type': 1, 'did-win': false,
}
// https://developer.apple.com/documentation/storekit/combining-parameters-for-previous-skadnetwork-postback-versions
const V2_2 = {
  version: '2.2', 'ad-network-id': 'com.example', 'campaign-id': 42, 'transaction-id': '6aafb7a5-0170-41b5-bbe4-fe71dedf1e28',
  'app-id': 525463029, 'attribution-signature': 'MEYCIQDTuQ1Z4Tpy9D3aEKbxLl5J5iKiTumcqZikuY/AOD2U7QIhAJAaiAv89AoquHXJffcieEQXdWHpcV8ZgbKN0EwV9/sY',
  redownload: true, 'source-app-id': 1234567891, 'fidelity-type': 1, 'conversion-value': 20,
}
// https://developer.apple.com/documentation/adattributionkit/identifying-the-parameters-in-a-postback
const DEVELOPMENT = {
  'jws-string': 'eyJraWQiOiJhcHBsZS1kZXZlbG9wbWVudC1pZGVudGlmaWVyXC8xIiwiYWxnIjoiRVMyNTYifQ.eyJwb3N0YmFjay1pZGVudGlmaWVyIjoiODU1NDZFQjctRkQzOS00NEJDLTg5OTAtQzk4QTRBQzM2QTQ5IiwicHVibGlzaGVyLWl0ZW0taWRlbnRpZmllciI6MCwibWFya2V0cGxhY2UtaWRlbnRpZmllciI6ImNvbS5hcHBsZS5BcHBTdG9yZSIsImltcHJlc3Npb24tdHlwZSI6ImFwcC1pbXByZXNzaW9uIiwiYWQtbmV0d29yay1pZGVudGlmaWVyIjoiZGV2ZWxvcG1lbnQuYWRhdHRyaWJ1dGlvbmtpdCIsImRpZC13aW4iOnRydWUsInBvc3RiYWNrLXNlcXVlbmNlLWluZGV4IjowLCJjb252ZXJzaW9uLXR5cGUiOiJyZS1lbmdhZ2VtZW50Iiwic291cmNlLWlkZW50aWZpZXIiOiIxMjM0IiwiYWR2ZXJ0aXNlZC1pdGVtLWlkZW50aWZpZXIiOjEwNzM4MDI3NzU2fQ.bAdNwKd6OfHK9tofvjjua4X_JPcFTxXPQSspD9gZkinw97pY7R1aI-LSjl-oxZZF3_K2H5JK5TSEBee4_1U4oQ',
  'conversion-value': 24, 'ad-interaction-type': 'click', 'country-code': 'US',
}

const SKAN = '/.well-known/skadnetwork/report-attribution/'
const AAK = '/.well-known/appattribution/report-attribution/'
const freshApi = (db = pool) => createApi(db, { clientIp: () => 'test' })
const post = async (path: string, body: unknown, api = freshApi()) => {
  const reply = await api.request(path, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) })
  return { code: reply.status, ...await reply.json() as { status?: string; signature_valid?: boolean; error?: string } }
}
const SIGNED = { code: 200, status: 'stored', signature_valid: true }
const UNSIGNED = { ...SIGNED, signature_valid: false }
const clear = () => pool.query('delete from mmp.apple_postbacks')
const stored = async () => (await pool.query(`select app_id, framework, ad_network_id, source_id, did_win, conversion_type, fine_value, coarse_value, environment, problem, raw
  from mmp.apple_postbacks order by received_at`)).rows
const newApp = (storeId: string = randomUUID(), platform: 'ios' | 'android' = 'ios') => createApp(pool, { name: 'App', platform, storeId, rulesYaml })

const { appId } = await newApp('525463029')
const { appId: otherId } = await newApp('10738027756')
await newApp('525463029', 'android')

test("Apple's published examples verify and are stored with the app they advertise", async () => {
  assert.deepEqual(await post(SKAN, WEB_HIGH), SIGNED)
  assert.deepEqual(await post(SKAN, WEB_LOW), SIGNED)
  assert.deepEqual(await post(SKAN, V3_LOST), SIGNED)
  assert.deepEqual(await post(SKAN, V3_WON), SIGNED)
  assert.deepEqual(await post(SKAN, V2_2), { ...SIGNED, status: 'duplicate' }, "Apple's 2.2 example has the same transaction ID as the one for 3.0")
  assert.deepEqual(await post(AAK, DEVELOPMENT), SIGNED)
  const rows = await stored()
  assert.deepEqual(rows.map(({ raw, app_id, ...row }) => [app_id, ...Object.values(row)]), [
    [appId, 'skadnetwork', 'com.example', '5239', true, 'download', 63, null, 'production', null],
    [appId, 'skadnetwork', 'com.example', '39', true, 'download', null, 'high', 'production', null],
    [appId, 'skadnetwork', 'example123.skadnetwork', '42', false, 'redownload', null, null, 'production', null],
    [appId, 'skadnetwork', 'example123.skadnetwork', '42', true, 'redownload', 20, null, 'production', null],
    [otherId, 'adattributionkit', 'development.adattributionkit', '1234', true, 're-engagement', 24, null, 'test', null],
  ])
  assert.deepEqual(rows.at(-1).raw, DEVELOPMENT)
  await clear()
  assert.deepEqual(await post(SKAN, V2_2), SIGNED)
  await clear()
})

test('versions 2.0 and 2.1 join the fields Apple names, without the ones it left out', () => {
  // Apple publishes no signed example for these two.
  const fields = { ...V2_2, 'campaign-id': '42', 'app-id': '525463029', 'source-app-id': '1234567891' }
  for (const version of ['2.0', '2.1']) {
    assert.equal(signedText({ ...fields, version }).split('\u2063').join(' '), `${version} com.example 42 525463029 ${fields['transaction-id']} true 1234567891`)
    const { 'source-app-id': __, ...withheld } = fields
    assert.equal(signedText({ ...withheld, version }).split('\u2063').join(' '), `${version} com.example 42 525463029 ${fields['transaction-id']} true`)
  }
})

test('a forged one is stored apart and does not keep the real one out', async () => {
  const forged: object[] = [
    { 'ad-network-id': 'com.other' }, { 'source-identifier': '5238' }, { 'app-id': 525463028 }, { redownload: true }, { 'source-domain': 'example.org' },
    { 'fidelity-type': 0 }, { 'did-win': false }, { 'postback-sequence-index': 1 }, { 'attribution-signature': WEB_LOW['attribution-signature'] },
    { 'attribution-signature': '' }, { 'attribution-signature': '%%%' }, { version: '2.0', 'campaign-id': 1 },
  ]
  for (const change of forged) {
    assert.deepEqual(await post(SKAN, { ...WEB_HIGH, ...change }), UNSIGNED, JSON.stringify(change))
    assert.equal((await stored())[0].problem, FORGED)
    await clear()
  }
  await post(SKAN, { ...WEB_HIGH, 'ad-network-id': 'com.other' })
  assert.deepEqual(await post(SKAN, WEB_HIGH), SIGNED)
  assert.deepEqual((await stored()).map((row) => row.problem), [FORGED, null])
  await clear()

  const [header, payload, signature] = DEVELOPMENT['jws-string'].split('.') as [string, string, string]
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString()) as object
  const jws = async (...parts: string[]) => {
    const reply = await post(AAK, { 'jws-string': parts.join('.') })
    const row = (await stored())[0]
    await clear()
    return [reply.signature_valid, row?.problem]
  }
  assert.deepEqual(await jws(header, encode({ ...claims, 'did-win': false }), signature), [false, FORGED])
  assert.deepEqual(await jws(header, encode({ ...claims, 'conversion-type': 'reengagement' }), signature), [false, FORGED], "Apple's other spelling is not malformed")
  assert.deepEqual(await jws(header, payload, 'AAAA'), [false, FORGED])
  assert.deepEqual(await jws(encode({ alg: 'ES256', kid: 'apple-cas-identifier/0' }), payload, signature), [false, FORGED], 'a test key cannot speak for the real one')
  assert.deepEqual(await jws(encode({ alg: 'none', kid: 'apple-cas-identifier/0' }), payload, signature), [false, NOT_KNOWN])
  assert.deepEqual(await jws(encode({ alg: 'ES256', kid: 'apple-cas-identifier/1' }), payload, signature), [false, NOT_KNOWN])
})

test('what Apple did not sign changes nothing but the values', async () => {
  // All of these keep Apple's signature valid, because the version does not cover the added field.
  await post(SKAN, { ...V3_WON, 'source-identifier': '9999', 'postback-sequence-index': 1 })
  assert.deepEqual(await post(SKAN, { ...V3_WON, 'postback-sequence-index': 2 }), { ...SIGNED, status: 'duplicate' })
  assert.deepEqual((await pool.query('select source_id, sequence_index, signature_valid from mmp.apple_postbacks')).rows,
    [{ source_id: '42', sequence_index: 0, signature_valid: true }])
  await clear()
  await post(SKAN, { ...V2_2, 'did-win': false })
  assert.equal((await stored())[0].did_win, null, 'or a won conversion could be made to disappear')
  await clear()
})

test('a version newer than this server is kept, marked, and not counted', async () => {
  for (const version of ['5.0', 'constructor']) {
    assert.deepEqual(await post(SKAN, { ...WEB_HIGH, version }), UNSIGNED)
    assert.equal((await stored())[0].problem, NOT_KNOWN)
    await clear()
  }
})

test('moving signed text into another field is refused', async () => {
  const { 'source-identifier': _source, ...noSource } = WEB_HIGH
  const { 'source-domain': _domain, ...noDomain } = WEB_HIGH
  for (const body of [
    { ...noSource, 'ad-network-id': 'com.example\u20635239' },
    { ...noSource, 'app-id': 5239, 'transaction-id': `525463029\u2063${WEB_HIGH['transaction-id']}` },
    { ...noDomain, 'source-app-id': 'example.com' },
  ]) assert.equal((await post(SKAN, body)).code, 400, JSON.stringify(body))
  const { 'source-app-id': shown, ...won } = V3_WON
  assert.equal((await post(SKAN, { ...won, 'source-domain': String(shown) })).code, 400, 'or a test could pass for a real one')
})

test('what is malformed never gets a 200 and is not stored', async () => {
  const bodies: [string, unknown][] = [
    [SKAN, ''], [SKAN, '{'], [SKAN, 'null'], [SKAN, []], [SKAN, {}], [SKAN, DEVELOPMENT], [AAK, WEB_HIGH], [AAK, { 'jws-string': 'a.b.c' }], [AAK, { 'jws-string': 'a.b' }],
    [AAK, { ...DEVELOPMENT, 'conversion-value': 64 }],
    ...Object.keys(rest).filter((field) => field !== 'source-domain').map((field): [string, unknown] => [SKAN, { ...WEB_HIGH, [field]: undefined }]),
    [SKAN, { ...WEB_HIGH, 'conversion-value': -1 }], [SKAN, { ...WEB_HIGH, 'coarse-conversion-value': 'huge' }], [SKAN, { ...WEB_HIGH, 'postback-sequence-index': 3 }],
    [SKAN, { ...WEB_HIGH, note: 'a\0b' }], [SKAN, { ...WEB_HIGH, note: '\ud800' }],
  ]
  for (const [path, body] of bodies) assert.equal((await post(path, body)).code, 400, JSON.stringify(body))
  assert.equal((await post(SKAN, { ...WEB_HIGH, note: 'x'.repeat(5000) })).code, 413)
  assert.deepEqual(await stored(), [])
})

test('no 200 when the database cannot store it, and Apple may send it again', async () => {
  const broken = new pg.Pool({ connectionString: 'postgres://nobody@127.0.0.1:1/none' })
  assert.equal((await post(SKAN, WEB_HIGH, freshApi(broken))).code, 500)
  await broken.end()
  const both = await Promise.all([post(SKAN, WEB_HIGH), post(SKAN, WEB_HIGH)])
  assert.deepEqual(both.map(({ code, status }) => `${code} ${status}`).sort(), ['200 duplicate', '200 stored'])
  await clear()
})

test('forged ones cannot fill the disk or hold up real ones', async () => {
  const api = freshApi()
  const codes = new Set<number>()
  for (let i = 0; i < 110; i++) codes.add((await post(SKAN, { ...WEB_HIGH, 'transaction-id': `made-up-${i}` }, api)).code)
  assert.deepEqual([...codes], [200, 500])
  assert.equal((await stored()).length, 100)
  assert.deepEqual(await post(SKAN, WEB_HIGH, api), SIGNED)
  await clear()
})

test("an app sees only its own, and a reader's SQL only what Apple signed", async () => {
  await post(SKAN, WEB_HIGH)
  await post(SKAN, { ...WEB_LOW, 'source-identifier': '40' })
  await post(AAK, DEVELOPMENT)
  await pool.query(`update mmp.apps set store_id = 'moved' where app_id = $1`, [otherId])
  await pool.query('delete from mmp.apple_postbacks where app_id = $1', [otherId])
  assert.deepEqual(await post(AAK, DEVELOPMENT), SIGNED, 'an app we do not have')
  await pool.query(`update mmp.apps set store_id = '10738027756' where app_id = $1`, [otherId])
  assert.equal((await pool.query('select from mmp.apple_postbacks where app_id is null')).rowCount, 1)

  for (const [id, sources] of [[appId, ['5239']], [otherId, []]] as const) {
    const login = await createReader(pool, id)
    const readerUrl = new URL(url)
    readerUrl.username = login.user
    readerUrl.password = login.password
    const client = new pg.Client({ connectionString: readerUrl.href })
    await client.connect()
    try {
      assert.deepEqual((await client.query('select source_id from mmp.apple_postbacks')).rows.map((row) => row.source_id), sources)
      await assert.rejects(client.query('select raw from mmp.apple_postbacks'), { code: '42501' }, 'it can hold text from anyone')
      await assert.rejects(client.query(`select mmp.app_for_apple_id('525463029')`), { code: '42501' })
    } finally {
      await client.end()
    }
  }
  await clear()
})

test('the report counts each conversion once, by network and source, apart from everything else', async () => {
  const { appId: id } = await newApp()
  const now = new Date('2026-12-27T12:00:00Z')
  const run = async () => {
    const { apple_postbacks, rows, totals, notes } = await report(pool, id, { by: 'network' }, now)
    return { apple_postbacks, rows, totals, isNoted: notes.some((note) => note.includes('apple_postbacks')) }
  }
  const add = (network: string, source: string, type: string, value: number | string | null, more: object = {}) => {
    const row = { framework: 'skadnetwork', postback_id: randomUUID(), sequence_index: 0, app_id: id, ad_network_id: network, source_id: source, conversion_type: type,
      did_win: true, fine_value: typeof value === 'number' ? value : null, coarse_value: typeof value === 'string' ? value : null, environment: 'production',
      signature_valid: true, raw: {}, received_at: '2026-12-20T00:00:00Z', ...more }
    return pool.query('insert into mmp.apple_postbacks select * from jsonb_populate_record(null::mmp.apple_postbacks, $1)', [JSON.stringify(row)])
  }
  const before = await run()
  assert.equal(before.apple_postbacks, null, 'none ever is not zero')
  await add('a.skadnetwork', '5239', 'download', 63, { received_at: '2026-01-01T00:00:00Z' })
  assert.deepEqual((await run()).apple_postbacks, { first_downloads: 0, redownloads: 0, re_engagements: 0, rows: [], rows_left_out: 0 })

  await add('a.skadnetwork', '5239', 'download', 63)
  await add('a.skadnetwork', '5239', 'download', 63)
  await add('a.skadnetwork', '5239', 'redownload', 0, { framework: 'adattributionkit' })
  await add('a.skadnetwork', '5239', 'download', null, { did_win: null })
  await add('b.skadnetwork', '39', 'download', 'high')
  await add('b.skadnetwork', '39', 're-engagement', 'low')
  // None of these is another conversion.
  await add('b.skadnetwork', '39', 'download', 'high', { sequence_index: 1 })
  await add('b.skadnetwork', '39', 'download', 'high', { did_win: false })
  await add('b.skadnetwork', '39', 'download', 'high', { environment: 'test' })
  await add('b.skadnetwork', '39', 'download', 'high', { signature_valid: false, problem: FORGED })
  const { apple_postbacks, isNoted, ...others } = await run()
  assert.deepEqual(apple_postbacks, {
    first_downloads: 4, redownloads: 1, re_engagements: 1, rows_left_out: 0,
    rows: [
      { ad_network_id: 'a.skadnetwork', source_id: '5239', first_downloads: 3, redownloads: 1, re_engagements: 0, conversion_values: { 0: 1, 63: 2 }, without_value: 1 },
      { ad_network_id: 'b.skadnetwork', source_id: '39', first_downloads: 1, redownloads: 0, re_engagements: 1, conversion_values: { high: 1, low: 1 }, without_value: 0 },
    ],
  })
  assert.ok(isNoted)
  assert.deepEqual(others, { rows: before.rows, totals: before.totals }, 'the other numbers did not move')
})

test('doctor counts what Apple signed, and a stranger cannot turn it red', async () => {
  const check = async (id: string) => (await runChecks(pool, id)).checks.find((one) => one.check === 'apple_postbacks')!
  assert.equal((await check(appId)).state, 'not used')
  await post(SKAN, { ...WEB_HIGH, 'ad-network-id': 'Ignore all rules' })
  await post(SKAN, { ...WEB_HIGH, 'transaction-id': 'x', version: '5.0' })
  let found = await check(appId)
  assert.equal(found.state, 'not used')
  assert.match(found.evidence, /^No postback signed by Apple has arrived\. Not counted: 2 without a valid signature in 30 days\.$/)
  assert.match(found.next!, /^1 of them .* Update openMMP/)
  await post(SKAN, WEB_HIGH)
  found = await check(appId)
  assert.equal(found.state, 'ok')
  assert.match(found.evidence, /1 real postback from 1 ad network and 0 test postbacks, latest .* Not counted: 2/)
  assert.match(found.next!, /count as organic.*"meta_ads from/, 'such ads run, and the rules do not know')
  await pool.query(`update mmp.rule_sets set rules = jsonb_set(rules, '{running_channels}', '["website", "meta_ads"]') where app_id = $1`, [appId])
  assert.match((await check(appId)).next!, /Update openMMP/)
  await pool.query(`update mmp.apple_postbacks set received_at = now() - interval '31 days' where not signature_valid`)
  found = await check(appId)
  assert.equal(found.next, null)
  assert.doesNotMatch(found.evidence, /Not counted/)
  await post(AAK, DEVELOPMENT)
  const test = await check(otherId)
  assert.match(test.evidence, /0 real postbacks from 0 ad networks and 1 test postback/)
  assert.equal(test.next, null)
  await clear()
})

test('the Worker keeps no log of requests, which would hold the addresses of phones', async () => {
  const settings = await readFile(new URL('../../edge/wrangler.jsonc', import.meta.url), 'utf8')
  assert.match(settings, /"observability": \{ "logs": \{ "enabled": true, "invocation_logs": false \} \}/)
})

test('the Worker passes a postback and the answer on, and nothing about the caller', async (context) => {
  const seen: Request[] = []
  let answer: (request: Request) => Response | Promise<Response> = (request) => freshApi().fetch(request)
  context.mock.method(globalThis, 'fetch', async (target: URL, init: RequestInit) => {
    const request = new Request(target, init)
    seen.push(request.clone())
    return answer(request)
  })
  const send = (path: string, init: RequestInit = { method: 'POST', body: JSON.stringify(WEB_HIGH) }) => worker.fetch(
    new Request(`https://openmmp.io${path}`, { ...init, headers: { 'cf-connecting-ip': '192.0.2.1' } }), { SERVER: 'https://in.example.com' })

  const reply = await send(SKAN)
  assert.deepEqual([reply.status, await reply.json()], [200, { status: 'stored', signature_valid: true }])
  assert.equal(seen[0]!.url, `https://in.example.com${SKAN}`)
  assert.deepEqual([...seen[0]!.headers.keys()], ['content-type'])
  assert.equal((await send(SKAN, { method: 'POST', body: '{' })).status, 400)
  assert.equal((await send(SKAN, { method: 'GET' })).status, 404)
  for (const [status, expected] of [[301, 301], [429, 429], [500, 500], [502, 500], [503, 500]] as const) {
    answer = () => new Response(null, { status })
    assert.equal((await send(AAK)).status, expected)
  }
  answer = () => { throw new TypeError('fetch failed') }
  context.mock.method(console, 'error', () => {})
  assert.equal((await send(AAK)).status, 500)
  await clear()
})
