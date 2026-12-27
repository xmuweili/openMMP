import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { after, test } from 'node:test'
import pg from 'pg'
import { createApi } from '../src/api.ts'
import { createApp } from '../src/apps.ts'
import { withApp } from '../src/db.ts'
import { createReader } from '../src/readers.ts'
import { testDatabase } from './database.ts'

const { pool, url } = await testDatabase()
after(() => pool.end())

const rulesYaml = await readFile(new URL('../../openmmp.example.yaml', import.meta.url), 'utf8')
const app = await createApp(pool, { name: 'A', platform: 'ios', storeId: '1', rulesYaml })
const android = await createApp(pool, { name: 'B', platform: 'android', storeId: 'b', rulesYaml })
const api = createApi(pool, { clientIp: () => 'test', requestsPerMinute: 200 })

function newKey(appId: string) {
  const { stdout, stderr } = spawnSync(process.execPath,
    [fileURLToPath(new URL('../src/set-secret.ts', import.meta.url)), '--app', appId, '--name', 'revenuecat'],
    { env: { ...process.env, DATABASE_URL: url.href }, encoding: 'utf8' })
  return /^Authorization: (\S+)$/m.exec(stdout)?.[1] ?? assert.fail(stderr)
}
let key = newKey(app.appId)

const now = Date.now()
const event = (change = {}) => ({
  id: randomUUID(), type: 'INITIAL_PURCHASE', event_timestamp_ms: now, purchased_at_ms: now - 1000, app_user_id: 'u1',
  original_app_user_id: 'u1', aliases: ['u1'], store: 'APP_STORE', environment: 'PRODUCTION', period_type: 'NORMAL',
  product_id: 'pro_monthly', price: 9.99, price_in_purchased_currency: 9.2, currency: 'EUR',
  subscriber_attributes: { $email: { value: 'someone@example.com' } }, ...change,
})
async function post(body: unknown, { appId = app.appId, auth = key }: { appId?: string; auth?: string } = {}) {
  const response = await api.request(`/v1/webhooks/revenuecat/${appId}`, {
    method: 'POST', headers: { authorization: auth }, body: JSON.stringify({ api_version: '1.0', event: body }),
  })
  return [response.status, ((await response.json()) as { status?: string }).status]
}
async function install(user: string | null, daysAgo = 0) {
  const install_id = randomUUID()
  const at = new Date(now - daysAgo * 86_400_000).toISOString()
  await api.request('/v1/batch', {
    method: 'POST', headers: { authorization: `Bearer ${app.sdkKey}` },
    body: JSON.stringify({ sent_at: new Date(), items: [
      { type: 'install', install_id, first_open_at: at }, ...(user ? [{ type: 'user', install_id, user_id: user, linked_at: at }] : [])] }),
  })
  return install_id
}
const revenue = async (id: string) => (await pool.query(
  'select kind, amount_usd::float8 as usd, environment, install_id from mmp.revenue where source_id = $1', [id])).rows[0]

test('only RevenueCat gets in, and a new key replaces the old one', async () => {
  assert.equal((await post(event(), { auth: 'wrong' }))[0], 401)
  assert.equal((await post(event(), { auth: '' }))[0], 401)
  assert.equal((await post(event(), { appId: android.appId }))[0], 401, 'an app with no key set')
  assert.equal((await post(event(), { appId: randomUUID() }))[0], 401)
  const old = key
  key = newKey(app.appId)
  assert.equal((await post(event(), { auth: old }))[0], 401)
  assert.equal((await post(event({ app_user_id: 'x', original_app_user_id: 'x', aliases: [] }), { auth: `Bearer ${key}` }))[0], 200)
})

test('trial, conversion, renewal and refund land on the install of the user', async () => {
  const id = await install('ann')
  const ann = { app_user_id: 'ann', original_app_user_id: 'ann', aliases: ['ann'] }
  const cases: [object, string, number | null][] = [
    [{ period_type: 'TRIAL', price: 0 }, 'trial', 0],
    [{ type: 'RENEWAL', is_trial_conversion: true }, 'trial_conversion', 9.99],
    [{ type: 'RENEWAL', is_trial_conversion: false }, 'renewal', 9.99],
    [{ type: 'CANCELLATION', cancel_reason: 'CUSTOMER_SUPPORT', price: -9.99 }, 'refund', -9.99],
    [{ type: 'REFUND_REVERSED' }, 'refund_reversed', 9.99],
    [{ type: 'NON_RENEWING_PURCHASE', price: 25 }, 'one_time_purchase', 25],
    [{ type: 'CANCELLATION', cancel_reason: 'UNSUBSCRIBE', price: 0 }, 'cancellation', null],
    [{ type: 'EXPIRATION', price: 0 }, 'expiration', null],
    [{ type: 'NON_RENEWING_PURCHASE', store: 'PROMOTIONAL', period_type: 'PROMOTIONAL', price: 0 }, 'grant', null],
    [{ type: 'RENEWAL', price: null }, 'renewal', null],
    [{ environment: 'SANDBOX' }, 'purchase', 9.99],
  ]
  for (const [change, kind, usd] of cases) {
    const one = event({ ...ann, ...change })
    assert.deepEqual(await post(one), [200, 'stored'], kind)
    assert.deepEqual(await post(one), [200, 'duplicate'], kind)
    assert.deepEqual(await revenue(one.id), { kind, usd, environment: 'environment' in change ? 'test' : 'production', install_id: id })
  }
})

test('a purchase that arrives before the app names the user is linked afterwards', async () => {
  const one = event({ app_user_id: 'ben', original_app_user_id: 'ben', aliases: [] })
  await post(one)
  assert.equal((await revenue(one.id)).install_id, null)
  const id = await install('ben')
  assert.equal((await revenue(one.id)).install_id, id)
})

test('a purchase made before signing in is followed through a later event', async () => {
  const id = await install('cat')
  const anonymous = '$RCAnonymousID:cat'
  const first = event({ app_user_id: anonymous, original_app_user_id: anonymous, aliases: [anonymous] })
  await post(first)
  assert.equal((await revenue(first.id)).install_id, null)
  const later = event({ type: 'RENEWAL', app_user_id: 'cat', original_app_user_id: anonymous, aliases: [anonymous, 'cat'] })
  await post(later)
  assert.deepEqual([(await revenue(first.id)).install_id, (await revenue(later.id)).install_id], [id, id])
})

test('revenue goes to the first install of a user with several, and is counted once', async () => {
  await install('dan', 1)
  const first = await install('dan', 30)
  const one = event({ app_user_id: 'dan', original_app_user_id: 'dan', aliases: ['dan'] })
  await post(one)
  const { rows } = await pool.query('select install_id from mmp.revenue where source_id = $1', [one.id])
  assert.deepEqual(rows, [{ install_id: first }])
})

test('deleting an install keeps the money and drops the link', async () => {
  const id = await install('eve')
  const one = event({ app_user_id: 'eve', original_app_user_id: 'eve', aliases: ['eve'] })
  await post(one)
  await api.request(`/v1/installs/${id}`, { method: 'DELETE', headers: { authorization: `Bearer ${app.sdkKey}` } })
  assert.deepEqual([(await revenue(one.id)).usd, (await revenue(one.id)).install_id], [9.99, null])
})

test('events that are not revenue, or belong to the app for the other platform, get a 200 and nothing else', async () => {
  for (const change of [{ type: 'TEST' }, { type: 'TRANSFER', app_user_id: null, aliases: null }, { type: 'SOMETHING_NEW' }, { store: 'PLAY_STORE' }]) {
    const one = event(change)
    assert.deepEqual(await post(one), [200, 'ignored'])
    assert.equal(await revenue(one.id), undefined)
  }
  assert.equal((await post({ type: 'RENEWAL' }))[0], 400)
})

test('names and email addresses are not kept, and a reader sees revenue but no raw data or key', async () => {
  const { rows } = await pool.query(`select count(*)::int as n from mmp.revenue_events where raw::text like '%example.com%'`)
  assert.equal(rows[0].n, 0)
  const login = await createReader(pool, app.appId)
  const readerUrl = new URL(url)
  readerUrl.username = login.user
  readerUrl.password = login.password
  const reader = new pg.Client({ connectionString: readerUrl.href })
  await reader.connect()
  assert.ok((await reader.query('select * from mmp.revenue')).rowCount! > 5)
  await assert.rejects(reader.query('select raw from mmp.revenue_events'), { code: '42501' })
  await assert.rejects(reader.query('select revenuecat_key_hash from mmp.apps'), { code: '42501' })
  await reader.end()
})

test('a reversed refund counts on the day it is reversed', async () => {
  const one = event({ type: 'REFUND_REVERSED', purchased_at_ms: now - 30 * 86_400_000 })
  await post(one)
  const { rows } = await pool.query('select occurred_at from mmp.revenue where source_id = $1', [one.id])
  assert.equal(rows[0].occurred_at.getTime(), now)
})

test('real money goes to a real install before an earlier test build', async () => {
  const test = await install('fay', 20)
  await pool.query(`update mmp.installs set environment = 'test' where install_id = $1`, [test])
  const alone = event({ app_user_id: 'fay', original_app_user_id: 'fay', aliases: ['fay'] })
  await post(alone)
  assert.equal((await revenue(alone.id)).install_id, test, 'better than nothing')
  const real = await install('fay', 2)
  assert.equal((await revenue(alone.id)).install_id, real)
})

test('linking is the same as comparing every purchase with every other, but fast', async () => {
  const { appId } = await createApp(pool, { name: 'C', platform: 'ios', storeId: '3', rulesYaml })
  const pick = (list: string[]) => list[Math.floor(Math.random() * list.length)]!
  const people = Array.from({ length: 60 }, (_, i) => `p${i}`)
  for (const user of people.slice(0, 40)) {
    const id = randomUUID()
    await pool.query(`insert into mmp.installs (app_id, install_id, first_open_at, environment) values ($1, $2, $3, $4)`,
      [appId, id, new Date(now - Math.random() * 1e10), pick(['test', 'production', 'production'])])
    await pool.query('insert into mmp.install_users values ($1, $2, $3, now())', [appId, id, user])
    if (Math.random() < 0.3) await pool.query('insert into mmp.install_users values ($1, $2, $3, now()) on conflict do nothing', [appId, id, pick(people)])
  }
  const add = (ids: string[], environment: string) => pool.query(
    `insert into mmp.revenue_events (app_id, source, source_id, user_ids, kind, environment, occurred_at, raw) values ($1, 'revenuecat', $2, $3, 'renewal', $4, now(), '{}')`,
    [appId, randomUUID(), ids, environment])
  for (let i = 0; i < 300; i++) await add(Array.from({ length: Math.floor(Math.random() * 3) }, () => pick(people)), pick(['test', 'production']))
  const slow = `select r.source_id, first.install_id from mmp.revenue_events r left join lateral (
      select i.install_id from mmp.install_users u join mmp.installs i using (app_id, install_id)
      where u.app_id = r.app_id and u.user_id in (select unnest(r.user_ids) union
        select unnest(o.user_ids) from mmp.revenue_events o where o.app_id = r.app_id and o.user_ids && r.user_ids)
      order by (i.environment = r.environment) desc, i.first_open_at, i.install_id limit 1) first on true
    where r.app_id = $1 order by 1`
  const { rows } = await pool.query('select source_id, install_id from mmp.revenue where app_id = $1 order by 1', [appId])
  assert.deepEqual(rows, (await pool.query(slow, [appId])).rows)
  assert.ok(rows.some((row) => row.install_id) && rows.some((row) => !row.install_id))

  await pool.query(`insert into mmp.revenue_events (app_id, source, source_id, user_ids, kind, environment, occurred_at, raw)
    select $1, 'revenuecat', 'many-' || n, array['m' || n % 3000, '$RCAnonymousID:' || n % 5000], 'renewal', 'production', now(), '{}' from generate_series(1, 10000) n`, [appId])
  await withApp(pool, appId, async (db) => {
    await db.query(`set local statement_timeout = '5s'`)
    assert.equal((await db.query('select count(*)::int as n from mmp.revenue')).rows[0].n, 10_300)
  })
})

// RevenueCat's own examples, when a copy is at hand: SAMPLES=path/to/sample-events.md
const samples = process.env.SAMPLES
test("RevenueCat's published examples are all answered with 200", { skip: !samples || !existsSync(samples) }, async () => {
  const events = [...readFileSync(samples!, 'utf8').matchAll(/```json[^\n]*\n([\s\S]*?)```/g)].map((match) => (JSON.parse(match[1]!) as { event: { type: string } }).event)
  assert.ok(events.length > 15)
  for (const one of events) {
    const [status, result] = await post(one)
    console.log(status, one.type, result)
    assert.equal(status, 200, one.type)
  }
})
