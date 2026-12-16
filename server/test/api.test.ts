import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { after, test } from 'node:test'
import { createApi } from '../src/api.ts'
import { createApp } from '../src/apps.ts'
import { withApp } from '../src/db.ts'
import { decideInstall } from '../src/decide-install.ts'
import { Worker } from '../src/jobs.ts'
import { testDatabase } from './database.ts'

const { pool } = await testDatabase()
after(() => pool.end())

const rulesYaml = await readFile(new URL('../../openmmp.example.yaml', import.meta.url), 'utf8')
const a = await createApp(pool, { name: 'A', platform: 'ios', storeId: '1', rulesYaml })
const b = await createApp(pool, { name: 'B', platform: 'ios', storeId: '2', rulesYaml })
const api = createApi(pool, { clientIp: () => 'test', country: (c) => c.req.header('x-country'), requestsPerMinute: 10_000 })
const worker = new Worker(pool, { decide: (job) => decideInstall(pool, job.app_id, String(job.payload.install_id)) })

const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString()
const install = (change = {}) => ({ type: 'install', install_id: randomUUID(), first_open_at: ago(5), ...change })
const event = (install_id: string, change = {}) =>
  ({ type: 'event', event_id: randomUUID(), install_id, name: 'open', occurred_at: ago(1), ...change })

const request = (path: string, { key = a.sdkKey, ...init }: RequestInit & { key?: string } = {}) =>
  api.request(path, { ...init, headers: { authorization: `Bearer ${key}`, ...init.headers } })
async function send(items: unknown[], { key = a.sdkKey, sent_at = ago(0), headers = {} } = {}) {
  const response = await request('/v1/batch', { method: 'POST', key, headers, body: JSON.stringify({ sent_at, items }) })
  assert.equal(response.status, 200)
  return ((await response.json()) as { results: { status: string; error?: string }[] }).results
}
const statuses = async (...args: Parameters<typeof send>) => (await send(...args)).map((result) => result.status)
const drain = async () => { while (await worker.runOne()); }

test('the same batch sent twice stores once', async () => {
  const one = install()
  const items = [one, event(one.install_id), { type: 'user', install_id: one.install_id, user_id: 'u1', linked_at: ago(1) }]
  assert.deepEqual(await statuses(items), ['stored', 'stored', 'stored'])
  assert.deepEqual(await statuses(items), ['duplicate', 'duplicate', 'duplicate'])
  const { rows } = await pool.query(`select
    (select count(*)::int from mmp.installs where install_id = $1) installs,
    (select count(*)::int from mmp.events where install_id = $1) events,
    (select count(*)::int from mmp.jobs where payload->>'install_id' = $1::text) jobs`, [one.install_id])
  assert.deepEqual(rows, [{ installs: 1, events: 1, jobs: 1 }])
})

test('the same batch sent twice at the same moment stores once', async () => {
  const items = Array.from({ length: 20 }, () => install())
  const both = await Promise.all([statuses(items), statuses(items)])
  for (const index of items.keys()) {
    assert.deepEqual(both.map((list) => list[index]).sort(), ['duplicate', 'stored'])
  }
})

test('one bad item does not block the rest', async () => {
  const one = install()
  const results = await send([
    { type: 'nonsense' }, install({ first_open_at: 'yesterday' }), one,
    event(one.install_id, { properties: { a: 'x\0y' } }), event(one.install_id, { properties: { a: '\ud800' } }),
    event(randomUUID()), event(one.install_id),
  ])
  assert.deepEqual(results.map((result) => result.status),
    ['rejected', 'rejected', 'stored', 'rejected', 'rejected', 'rejected', 'stored'])
  assert.match(results[5]!.error!, /unknown install/)
})

test('bad keys and bad envelopes are refused', async () => {
  const status = async (init: RequestInit & { key?: string }) => (await request('/v1/batch', { method: 'POST', ...init })).status
  assert.equal(await status({ key: 'omk_wrong', body: '{}' }), 401)
  assert.equal(await status({ headers: { authorization: '' }, body: '{}' }), 401)
  assert.equal(await status({ body: 'not json' }), 400)
  assert.equal(await status({ body: JSON.stringify({ sent_at: ago(0), items: [] }) }), 400)
  assert.equal(await status({ body: JSON.stringify({ sent_at: ago(0), items: Array(101).fill({}) }) }), 400)
  assert.equal(await status({ body: 'x'.repeat(1_000_001) }), 413)
})

test('requests are limited per address', async () => {
  const strict = createApi(pool, { clientIp: (c) => c.req.header('x-ip')!, requestsPerMinute: 2 })
  const get = async (ip: string) => (await strict.request('/v1/x', { headers: { 'x-ip': ip } })).status
  assert.deepEqual([await get('1'), await get('1'), await get('1'), await get('2')], [401, 401, 429, 401])
})

test('a phone with the wrong time is corrected, and the correction can be undone', async () => {
  const hour = 3_600_000
  const slow = install({ first_open_at: new Date(Date.now() - 5 * hour - 10_000).toISOString() })
  await send([slow], { sent_at: new Date(Date.now() - 5 * hour).toISOString() })
  const future = install({ first_open_at: new Date(Date.now() + 5 * hour).toISOString() })
  await send([future])
  const { rows } = await pool.query(
    `select first_open_at, clock_offset_ms::float8 as shift from mmp.installs where install_id = any($1)
     order by array_position($1, install_id)`, [[slow.install_id, future.install_id]])
  assert.ok(Math.abs(Date.now() - rows[0].first_open_at - 10_000) < 2000)
  assert.ok(rows[1].first_open_at <= new Date(), 'an install is never in the future')
  for (const [index, sent] of [slow, future].entries()) {
    assert.equal(rows[index].first_open_at.getTime() - rows[index].shift, Date.parse(sent.first_open_at))
  }
})

test('country is kept and nothing else about the address', async () => {
  const good = install()
  const forged = install()
  await send([good], { headers: { 'x-country': 'CA' } })
  await send([forged], { headers: { 'x-country': 'nowhere' } })
  const { rows } = await pool.query(`select country from mmp.installs where install_id = any($1)
    order by array_position($1, install_id)`, [[good.install_id, forged.install_id]])
  assert.deepEqual(rows, [{ country: 'CA' }, { country: null }])
})

test('an install gets a receipt, and later evidence changes it', async () => {
  const one = install({ install_id: randomUUID().toUpperCase() })
  const path = `/v1/installs/${one.install_id}/attribution`
  await send([one])
  assert.equal((await request(path)).status, 202)
  await drain()
  const first = await (await request(path)).json() as any
  assert.equal(first.outcome, 'unknown')
  assert.deepEqual(first.unanswered.map((item: any) => item.channel), ['website'])
  assert.equal(first.rules_version, 1)

  await withApp(pool, a.appId, (db) => db.query(
    `insert into mmp.signals (app_id, install_id, source, method, status, engagement, engaged_at, campaign, raw)
     values ($1, $2, 'web_click', 'paste', 'match', 'click', now() - interval '1 hour', 'hero-b', '{}')`,
    [a.appId, one.install_id]))
  await decideInstall(pool, a.appId, one.install_id)
  const second = await (await request(path)).json() as any
  assert.equal(second.outcome, 'attributed')
  assert.equal(second.winner.campaign, 'hero-b')
  assert.match(second.considered[0].reason, /^click 59.*|^click 1 hour before install/)
})

test('one app cannot read or delete another app\'s install', async () => {
  const one = install()
  await send([one])
  await drain()
  const path = `/v1/installs/${one.install_id}`
  assert.equal((await request(`${path}/attribution`, { key: b.sdkKey })).status, 404)
  assert.equal((await request(path, { method: 'DELETE', key: b.sdkKey })).status, 204)
  assert.equal((await request(`${path}/attribution`)).status, 200)
})

test('deleting an install removes it and its jobs, and keeps unlinked revenue', async () => {
  const one = install()
  await send([one, event(one.install_id)])
  await withApp(pool, a.appId, (db) => db.query(
    `insert into mmp.revenue_events (app_id, source, source_id, install_id, kind, environment, occurred_at, raw)
     values ($1, 'sdk', 'r1', $2, 'purchase', 'production', now(), '{}')`, [a.appId, one.install_id]))
  for (let i = 0; i < 2; i++) {
    assert.equal((await request(`/v1/installs/${one.install_id}`, { method: 'DELETE' })).status, 204)
  }
  const { rows } = await pool.query(`select
    (select count(*)::int from mmp.installs where install_id = $1) installs,
    (select count(*)::int from mmp.events where install_id = $1) events,
    (select count(*)::int from mmp.jobs where payload->>'install_id' = $1::text) jobs,
    (select count(*)::int from mmp.revenue_events where source_id = 'r1' and install_id is null) revenue`, [one.install_id])
  assert.deepEqual(rows, [{ installs: 0, events: 0, jobs: 0, revenue: 1 }])
})

test('when the app was first put on the phone is kept', async () => {
  const old = install({ installed_at: ago(86_400 * 90) })
  const unknown = install()
  assert.deepEqual(await statuses([old, unknown]), ['stored', 'stored'])
  const { rows } = await pool.query(
    'select installed_at from mmp.installs where install_id = any($1) order by installed_at', [[old.install_id, unknown.install_id]])
  assert.deepEqual(rows.map((row) => row.installed_at?.toISOString() ?? null), [(old as any).installed_at, null])
})
