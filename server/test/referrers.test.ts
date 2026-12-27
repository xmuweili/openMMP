import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { after, test } from 'node:test'
import { createApi } from '../src/api.ts'
import { createApp } from '../src/apps.ts'
import { decideInstall } from '../src/decide-install.ts'
import { Worker } from '../src/jobs.ts'
import { testDatabase } from './database.ts'

const { pool, url } = await testDatabase()
after(() => pool.end())

const rulesYaml = (await readFile(new URL('../../openmmp.example.yaml', import.meta.url), 'utf8'))
  .replace('running_channels: [website]', 'running_channels: [website, meta_ads]')
const app = await createApp(pool, { name: 'A', platform: 'android', storeId: 'io.example', rulesYaml })
const other = await createApp(pool, { name: 'B', platform: 'android', storeId: 'io.other', rulesYaml })
const api = createApi(pool, { clientIp: () => 'test', requestsPerMinute: 10_000 })
const worker = new Worker(pool, { decide: (job) => decideInstall(pool, job.app_id, String(job.payload.install_id)) })

// Published by Meta: https://developers.facebook.com/docs/app-ads/install-referrer/
const KEY = '2575590594a9cd809e5bfacf397f8c1ac730dbc38a3e137ecd1ab66591c8c3c9'
const SEALED = {
  data: 'afe56cf6228c6ea8c79da49186e718e92a579824596ae1d0d4d20d7793dca797bd4034ccf467bfae5c79a3981e7a2968c41949237e2b2db678c1c3d39c9ae564c5cafd52f2b77a3dc77bf1bae063114d0283b97417487207735da31ddc1531d5645a9c3e602c195a0ebf69c272aa5fda3a2d781cb47e117310164715a54c7a5a032740584e2789a7b4e596034c16425139a77e507c492b629c848573c714a03a2e7d25b9459b95842332b460f3682d19c35dbc7d53e3a51e0497ff6a6cbb367e760debc4194ae097498108df7b95eac2fa9bac4320077b510be3b7b823248bfe02ae501d9fe4ba179c7de6733c92bf89d523df9e31238ef497b9db719484cbab7531dbf6c5ea5a8087f95d59f5e4f89050e0f1dc03e464168ad76a64cca64b79',
  nonce: 'b7203c6a6fb633d16e9cf5c1',
}
const content = { source: SEALED, a: 1, t: 1 }
const setKey = (value: string) => spawnSync(process.execPath,
  [fileURLToPath(new URL('../src/set-secret.ts', import.meta.url)), '--app', app.appId, '--name', 'meta-key'],
  { input: value, env: { ...process.env, DATABASE_URL: url.href }, encoding: 'utf8' })

const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString()
async function send(items: object[], key = app.sdkKey) {
  const response = await api.request('/v1/batch', {
    method: 'POST', headers: { authorization: `Bearer ${key}` }, body: JSON.stringify({ sent_at: new Date(), items }),
  })
  return ((await response.json()) as { results: { status: string; error?: string }[] }).results.map((r) => r.error ?? r.status)
}
interface Receipt { outcome: string; winner: Record<string, unknown> | null; considered: { source: string; verdict: string }[]; unanswered: { channel: string }[] }
async function opened(...evidence: object[]): Promise<Receipt & { id: string }> {
  const id = randomUUID()
  const items = [{ type: 'install', install_id: id, first_open_at: ago(0) }, ...evidence.map((item) => ({ install_id: id, ...item }))]
  assert.deepEqual(await send(items), items.map(() => 'stored'))
  while (await worker.runOne());
  const response = await api.request(`/v1/installs/${id}/attribution`, { headers: { authorization: `Bearer ${app.sdkKey}` } })
  return { id, ...(await response.json()) as Receipt }
}
const play = (referrer: string, clicked_at: string | null = ago(1)) => ({ type: 'play_referrer', referrer, clicked_at })
const meta = (change = {}) => ({
  type: 'meta_referrer', referrer: JSON.stringify({ utm_campaign: 'fb4a', utm_content: content, utm_source: 'apps.facebook.com' }),
  is_click: true, engaged_at: ago(1), ...change,
})
const NO_AD = meta({ referrer: null, is_click: null, engaged_at: null })
const ORGANIC = play('utm_source=google-play&utm_medium=organic', null)

test('a tap on our own link names the page and version', async () => {
  const link = await api.request(`/r/${app.appId}?page=/pricing&v=b&utm_source=newsletter`, { headers: { 'user-agent': 'Mozilla/5.0' } })
  const referrer = new URL(link.headers.get('location')!).searchParams.get('referrer')!
  const { id, outcome, winner } = await opened(play(referrer), NO_AD)
  assert.equal(outcome, 'attributed')
  assert.deepEqual(winner, { source: 'web_click', method: 'referrer', network: 'website', campaign_id: null, campaign: '/pricing (b)', engagement: 'click' })
  assert.deepEqual(await send([{ install_id: id, ...play(referrer) }]), ['duplicate'])
})

test("another app's click is only what its link says", async () => {
  const link = await api.request(`/r/${other.appId}?page=/x`, { headers: { 'user-agent': 'Mozilla/5.0' } })
  const { winner } = await opened(play(new URL(link.headers.get('location')!).searchParams.get('referrer')!))
  assert.deepEqual([winner!.source, winner!.network], ['play_referrer', 'link'])
})

test('what Google Play can say, and what it means', async () => {
  const cases: [string, object, string, string | null][] = [
    ['no link', ORGANIC, 'organic', null],
    ['nothing', play('', null), 'organic', null],
    ['Play does not know', play('utm_source=(not%20set)&utm_medium=(not%20set)', null), 'unknown', null],
    ['Google Ads', play('gclid=abc&utm_campaign=x'), 'attributed', 'google_ads'],
    ['a link someone tagged', play('utm_source=Podcast&utm_campaign=ep12'), 'attributed', 'podcast'],
    ['a click longer ago than the window', play('utm_source=podcast', ago(30)), 'organic', null],
    ['a tagged link with no time', play('utm_source=podcast', null), 'unknown', null],
  ]
  for (const [name, item, outcome, network] of cases) {
    const result = await opened(item, NO_AD)
    assert.deepEqual([result.outcome, result.winner?.network ?? null], [outcome, network], name)
  }
})

test('without an answer from Meta, an install that Play calls organic is unknown', async () => {
  const { outcome, unanswered } = await opened(ORGANIC)
  assert.deepEqual([outcome, unanswered.map((item) => item.channel)], ['unknown', ['meta_ads']])
})

test('Meta without its key is still Meta, and the key adds the campaign', async () => {
  const before = await opened(meta(), ORGANIC)
  assert.deepEqual([before.winner!.network, before.winner!.campaign], ['meta_ads', null])

  assert.match(setKey('nonsense').stderr, /not a Meta install referrer key/)
  assert.equal(setKey('0'.repeat(64)).status, 0)
  assert.equal((await opened(meta())).winner!.campaign, null, 'a wrong key')
  assert.equal(setKey(`${KEY}M\n`).status, 0)

  const { id, winner } = await opened(meta(), ORGANIC)
  assert.deepEqual(winner, { source: 'meta_referrer', method: null, network: 'meta_ads', campaign_id: '654321', campaign: 'Adams Test Campaign Group', engagement: 'click' })
  const { rows } = await pool.query(`select ad_group_id, ad_group, ad_id from mmp.signals where install_id = $1 and source = 'meta_referrer'`, [id])
  assert.deepEqual(rows, [{ ad_group_id: '987654', ad_group: 'Adams Test Campaign', ad_id: '12345' }])
  assert.equal((await opened(meta({ is_click: false }))).winner!.engagement, 'view')
  assert.equal((await opened(meta({ is_click: false, engaged_at: ago(3) }), ORGANIC)).outcome, 'organic', 'a view outside its window')
})

test('Meta details that arrive through Google Play count too', async () => {
  const referrer = new URLSearchParams({ utm_source: 'apps.facebook.com', utm_campaign: 'fb4a', utm_content: JSON.stringify(content) }).toString()
  const { winner } = await opened(play(referrer))
  assert.deepEqual([winner!.source, winner!.method, winner!.campaign_id], ['meta_referrer', 'play_referrer', '654321'])
})

test('an answer nobody can read is no answer', async () => {
  for (const referrer of ['not json', 'null', '{"utm_content":"{"}', '{"utm_content":{"source":{"data":"zz","nonce":"1"}}}']) {
    const { outcome, considered } = await opened(meta({ referrer }), ORGANIC)
    assert.deepEqual([outcome, considered.find((item) => item.source === 'meta_referrer')!.verdict], ['unknown', 'no_answer'], referrer)
  }
})
