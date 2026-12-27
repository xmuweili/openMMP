import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { after, test } from 'node:test'
import { APPLE_ADS_ATTEMPTS, appleAdsJob } from '../src/apple-ads.ts'
import { createApi } from '../src/api.ts'
import { createApp } from '../src/apps.ts'
import { decideInstall } from '../src/decide-install.ts'
import { Worker } from '../src/jobs.ts'
import { testDatabase } from './database.ts'

const { pool } = await testDatabase()
after(() => pool.end())

const rulesYaml = (await readFile(new URL('../../openmmp.example.yaml', import.meta.url), 'utf8'))
  .replace('running_channels: [website]', 'running_channels: [apple_ads]')
const ios = await createApp(pool, { name: 'A', platform: 'ios', storeId: '1', rulesYaml })
const android = await createApp(pool, { name: 'B', platform: 'android', storeId: 'b', rulesYaml })
const api = createApi(pool, { clientIp: () => 'test', requestsPerMinute: 10_000 })

/** Apple, as far as the server can tell. */
let apple: () => Response = () => { throw new Error('not expected') }
const asked: { url: string; body: unknown; type: string | null }[] = []
const request: typeof fetch = async (url, init) => {
  asked.push({ url: String(url), body: init!.body, type: new Headers(init!.headers).get('content-type') })
  return apple()
}
const worker = new Worker(pool, {
  decide: (job) => decideInstall(pool, job.app_id, String(job.payload.install_id)),
  apple_ads: appleAdsJob(pool, request),
})
const drain = async () => { while (await worker.runOne()); }
const hurry = () => pool.query(`update mmp.jobs set run_at = now() where status = 'queued'`)

const minute = (daysAgo: number) => `${new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 16)}Z`
const ad = (change = {}) => ({
  attribution: true, orgId: 40669820, campaignId: 542370539, conversionType: 'Download', clickDate: minute(2),
  claimType: 'Click', adGroupId: 542317095, countryOrRegion: 'US', keywordId: 87675432, adId: 542317136,
  supplyPlacement: 'APPSTORE_SEARCH_RESULTS', ...change,
})

async function send(items: object[], key = ios.sdkKey) {
  const response = await api.request('/v1/batch', {
    method: 'POST', headers: { authorization: `Bearer ${key}` }, body: JSON.stringify({ sent_at: new Date(), items }),
  })
  return ((await response.json()) as { results: { status: string; error?: string }[] }).results
}
const token = (install_id: string, value = 'dG9r+/=') => ({ type: 'apple_ads', install_id, token: value })
async function open() {
  const install_id = randomUUID()
  assert.deepEqual((await send([{ type: 'install', install_id, first_open_at: new Date() }, token(install_id)])).map((r) => r.status), ['stored', 'stored'])
  return install_id
}
async function receipt(id: string) {
  const response = await api.request(`/v1/installs/${id}/attribution`, { headers: { authorization: `Bearer ${ios.sdkKey}` } })
  return (await response.json()) as { outcome: string; winner: Record<string, unknown> | null; considered: { verdict: string; reason: string }[] }
}
const jobs = async (id: string) => (await pool.query(`select kind, status, attempts from mmp.jobs where payload->>'install_id' = $1`, [id])).rows

test('an ad Apple recognises is attributed, with its keyword, and the token is not kept', async () => {
  apple = () => Response.json(ad())
  const id = await open()
  await drain()
  assert.deepEqual(asked.at(-1), { url: 'https://api-adservices.apple.com/api/v1/', body: 'dG9r+/=', type: 'text/plain' })
  const { outcome, winner } = await receipt(id)
  assert.equal(outcome, 'attributed')
  assert.deepEqual(winner, { source: 'apple_adservices', method: 'download', network: 'apple_ads', campaign_id: '542370539', campaign: null, engagement: 'click' })
  const { rows } = await pool.query('select ad_group_id, keyword_id, ad_id, raw from mmp.signals where install_id = $1', [id])
  assert.deepEqual(rows, [{ ad_group_id: '542317095', keyword_id: '87675432', ad_id: '542317136', raw: ad({ clickDate: rows[0].raw.clickDate }) }])
  assert.deepEqual(await jobs(id), [])
  assert.deepEqual((await send([token(id)]))[0]!.status, 'duplicate')
})

test('what Apple can answer, and what it means', async () => {
  const cases: [string, object, string, string][] = [
    ['no ad', { attribution: false }, 'organic', 'no_match'],
    ['a view', ad({ claimType: 'Impression', clickDate: undefined, impressionDate: minute(0.5) }), 'attributed', 'accepted'],
    ['a click with no date', ad({ clickDate: undefined }), 'attributed', 'accepted'],
    ['no keyword, as with search match', ad({ keywordId: undefined }), 'attributed', 'accepted'],
    ['a pre-order with no date', ad({ conversionType: 'PreOrder', clickDate: undefined }), 'unknown', 'undetermined'],
    ['a kind of claim we do not know', ad({ claimType: 'Hologram' }), 'unknown', 'undetermined'],
    ['the sample for phones in developer mode', ad({ orgId: 1234567890, campaignId: 1234567890 }), 'unknown', 'no_answer'],
  ]
  for (const [name, body, outcome, verdict] of cases) {
    apple = () => Response.json(body)
    const id = await open()
    await drain()
    const result = await receipt(id)
    assert.deepEqual([result.outcome, result.considered[0]?.verdict], [outcome, verdict], name)
  }
})

test('Apple not being ready is unknown at first, and settled later', async () => {
  apple = () => new Response(null, { status: 404 })
  const id = await open()
  await drain()
  assert.equal((await receipt(id)).outcome, 'unknown')
  assert.deepEqual(await jobs(id), [{ kind: 'apple_ads', status: 'queued', attempts: 1 }])
  assert.equal((await send([token(id)]))[0]!.status, 'duplicate', 'one question at a time')
  apple = () => Response.json(ad())
  await hurry()
  await drain()
  assert.equal((await receipt(id)).outcome, 'attributed')
})

test('no answer in all tries is recorded as such, and a new token may still settle it', async () => {
  apple = () => new Response(null, { status: 500 })
  const id = await open()
  for (let i = 0; i < APPLE_ADS_ATTEMPTS; i++) { await hurry(); await drain() }
  assert.deepEqual(await jobs(id), [])
  const result = await receipt(id)
  assert.deepEqual([result.outcome, result.considered[0]!.verdict], ['unknown', 'no_answer'])
  apple = () => Response.json(ad())
  assert.equal((await send([token(id)]))[0]!.status, 'stored')
  await drain()
  assert.equal((await receipt(id)).outcome, 'attributed')
})

test('a token Apple calls invalid is not tried again', async () => {
  apple = () => new Response(null, { status: 400 })
  const before = asked.length
  const id = await open()
  await drain()
  assert.equal(asked.length, before + 1)
  assert.equal((await receipt(id)).considered[0]!.verdict, 'no_answer')
})

test('an install deleted while waiting stays deleted', async () => {
  const id = await open()
  const { rows: [job] } = await pool.query(`select * from mmp.jobs where kind = 'apple_ads' and payload->>'install_id' = $1`, [id])
  await api.request(`/v1/installs/${id}`, { method: 'DELETE', headers: { authorization: `Bearer ${ios.sdkKey}` } })
  assert.deepEqual(await jobs(id), [])
  apple = () => { throw new Error('asked about a deleted install') }
  await appleAdsJob(pool, request)(job)
})

test('tokens are refused from Android apps, for unknown installs, and when malformed', async () => {
  const id = randomUUID()
  await send([{ type: 'install', install_id: id, first_open_at: new Date() }], android.sdkKey)
  assert.match((await send([token(id)], android.sdkKey))[0]!.error!, /only for ios/)
  assert.match((await send([token(randomUUID())]))[0]!.error!, /unknown install/)
  assert.match((await send([token(await open(), 'not a token')]))[0]!.error!, /token/)
})
