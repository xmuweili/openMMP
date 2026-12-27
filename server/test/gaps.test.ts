import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { after, test } from 'node:test'
import { parseRules } from '@openmmp/engine'
import { activateRules } from '../src/activate-rules.ts'
import { createApp } from '../src/apps.ts'
import { decideInstall } from '../src/decide-install.ts'
import { reconcile, reconcileInput, type Comparison } from '../src/gaps.ts'
import { report, reportInput } from '../src/reports.ts'
import { testDatabase } from './database.ts'

const { pool, url } = await testDatabase()
after(() => pool.end())

const rulesYaml = await readFile(new URL('../../openmmp.example.yaml', import.meta.url), 'utf8')
const NOW = new Date('2026-12-27T12:00:00Z')
const NOVEMBER = { from: '2026-11-01', to: '2026-11-30' }
const DAY = 86_400_000

interface Phone { downloaded?: string | null; received?: string; reinstall?: boolean; test?: boolean; user?: string; ad?: Ad }
interface Ad { days?: number; campaign?: string; undated?: boolean; decide?: boolean }

async function world({ platform = 'ios' as 'ios' | 'android', first = '2026-09-01T00:00:00Z' as string | null } = {}) {
  const { appId } = await createApp(pool, { name: 'App', platform, storeId: randomUUID(), rulesYaml })
  await pool.query(`update mmp.rule_sets set activated_at = '2026-01-01' where app_id = $1`, [appId])
  async function phone(opened: string, { downloaded = opened, received = opened, reinstall, test: isTest, user, ad }: Phone = {}) {
    const id = randomUUID()
    await pool.query(
      `insert into mmp.installs (app_id, install_id, first_open_at, received_at, installed_at, environment, is_reinstall) values ($1, $2, $3, $4, $5, $6, $7)`,
      [appId, id, opened, received, downloaded, isTest ? 'test' : 'production', reinstall ?? null])
    if (user) await pool.query('insert into mmp.install_users values ($1, $2, $3, $4)', [appId, id, user, opened])
    if (ad) {
      if (ad.decide === false) await decideInstall(pool, appId, id)
      await pool.query(
        `insert into mmp.signals (app_id, install_id, source, method, status, engagement, engaged_at, network, campaign_id, raw)
         values ($1, $2, 'apple_adservices', $3, 'match', 'click', $4, 'apple_ads', $5, '{}')`,
        [appId, id, ad.undated ? 'preorder' : 'download', ad.undated ? null : new Date(Date.parse(opened) - (ad.days ?? 1) * DAY), ad.campaign ?? '1'])
      if (ad.decide !== false) await decideInstall(pool, appId, id)
    }
    return id
  }
  const pay = (user: string, at: string, usd: number | null, { kind = 'purchase', environment = 'production', store = 'APP_STORE', currency = 'USD', received = at } = {}) => pool.query(
    `insert into mmp.revenue_events (app_id, source, source_id, user_id, user_ids, kind, amount_usd, environment, occurred_at, currency, raw, received_at)
     values ($1, 'revenuecat', $2, $3, array[$3], $4, $5, $6, $7, $8, $9, $10)`,
    [appId, randomUUID(), user, kind, usd, environment, at, currency, JSON.stringify({ store }), received])
  /** Apple's exact counts: one value for each day, final unless the report is dated earlier. */
  const apple = (metric: string, days: Record<string, number>, as_of?: string) => pool.query(
    `insert into mmp.reported_totals (app_id, reporter, period, day, metric, value, as_of)
     select $1, 'app_store', 'day', d.key::date, $2, d.value::numeric, coalesce($4::date, d.key::date + 2) from jsonb_each_text($3) d`,
    [appId, metric, JSON.stringify(days), as_of ?? null])
  const everyDay = (from: string, to: string, value: number) => Object.fromEntries(
    Array.from({ length: (Date.parse(to) - Date.parse(from)) / DAY + 1 }, (_, i) => [new Date(Date.parse(from) + i * DAY).toISOString().slice(0, 10), value]))
  const run = async (input: object = {}, now = NOW) => {
    const result = await reconcile(pool, appId, reconcileInput.parse({ ...NOVEMBER, ...input }), now)
    for (const one of result.comparisons) addsUp(one)
    return { ...result, by: Object.fromEntries(result.comparisons.map((one) => [one.compare.split(' ')[0]!, one])) as Record<string, Comparison>,
      why: Object.fromEntries(result.not_compared.map((one) => [one.compare, one.why])) }
  }
  if (first) await phone(first) // so that tracking had begun by then
  return { appId, phone, pay, apple, everyDay, run }
}
const units = (value: number) => Math.round(value * 10_000)
function addsUp({ compare, theirs, ours, gap, causes, unexplained }: Comparison) {
  assert.equal(units(theirs.total) - units(ours.total), units(gap), compare)
  assert.equal(causes.reduce((sum, one) => sum + units(one.gap), units(unexplained?.gap ?? 0)), units(gap), compare)
  assert.equal(new Set(causes.map((one) => one.cause)).size, causes.length, compare)
}
const short = (one: Comparison) => ({
  totals: [one.theirs.total, one.ours.total, one.gap],
  causes: Object.fromEntries(one.causes.map(({ cause, theirs, ours }) => [cause, [theirs, ours]])),
  unexplained: one.unexplained && one.unexplained.gap,
})

test("Apple's downloads and new installs", async () => {
  const { phone, apple, everyDay, run } = await world()
  await phone('2026-11-05T00:00:00Z')
  await phone('2026-11-05T00:00:00Z', { test: true })
  await phone('2026-11-06T00:00:00Z', { reinstall: true })
  await phone('2026-11-07T00:00:00Z', { reinstall: true })
  await phone('2026-12-02T00:00:00Z', { downloaded: '2026-11-30T23:00:00Z' })
  await phone('2026-11-01T01:00:00Z', { downloaded: '2026-10-31T23:00:00Z' })
  await phone('2026-11-02T01:00:00Z', { downloaded: '2026-10-20T00:00:00Z' })
  await phone('2026-11-09T00:00:00Z', { downloaded: null })
  await apple('installs', everyDay('2026-10-01', '2026-12-20', 0))
  await apple('installs', { '2026-11-05': 4, '2026-10-31': 50 }, '2026-12-22')
  await apple('redownloads', { '2026-11-06': 3 })
  const { by } = await run()
  // 2 both count, 2 came back, 1 opened in December, 2 downloaded in October; Apple knows 2 more.
  assert.deepEqual(short(by.downloads!), {
    totals: [7, 4, 3], causes: { reinstall: [2, 0], opened_on_another_day: [1, 2] }, unexplained: 2 })
  assert.match(by.downloads!.theirs.name, /4 first-time and 3 again/)
  assert.equal(by.downloads!.unexplained!.percent_of_theirs, 28.6)
  assert.deepEqual(by.downloads!.clues, ['1 install came without a download date, so the first open stands in for it.'])
})

test('downloads from before the SDK are told apart from what is unexplained', async () => {
  const { phone, apple, everyDay, run } = await world({ first: null })
  await phone('2026-11-11T08:00:00Z')
  await phone('2026-11-12T08:00:00Z', { downloaded: '2026-11-03T00:00:00Z' }) // updated to the version with the SDK
  await phone('2026-11-12T09:00:00Z', { downloaded: '2025-01-01T00:00:00Z' })
  await apple('installs', { ...everyDay('2026-11-01', '2026-11-10', 5), ...everyDay('2026-11-11', '2026-12-01', 0), '2026-11-11': 3 })
  const { by } = await run()
  assert.deepEqual(short(by.downloads!), { totals: [53, 1, 52], causes: { before_the_sdk: [49, 0], existing_user: [1, 0] }, unexplained: 2 })
})

test("Apple's numbers are compared only where they are complete", async () => {
  const { phone, apple, everyDay, run } = await world()
  await phone('2026-11-05T00:00:00Z')
  assert.match((await run()).why.downloads!, /sent no totals/)
  await apple('installs', everyDay('2026-11-01', '2026-11-29', 1))
  await apple('installs', { '2026-11-30': 1 }, '2026-12-01') // not final
  assert.match((await run()).why.downloads!, /complete from 2026-11-01 to 2026-11-29/)
  assert.deepEqual((await run({ to: '2026-11-29' })).by.downloads!.theirs.total, 29)
  await pool.query(`delete from mmp.reported_totals where day = '2026-11-10'`)
  const { by } = await run({ to: '2026-11-29' })
  assert.equal(by.downloads!.theirs.total, 28)
  assert.match(by.downloads!.clues.join(' '), /lack 1 day /)
})

test('what Apple Ads claims and what the rules credit', async () => {
  const { appId, phone, run } = await world()
  await phone('2026-11-05T00:00:00Z', { ad: {} })
  await phone('2026-11-05T00:00:00Z', { ad: { campaign: '2' } })
  await phone('2026-11-06T00:00:00Z', { ad: {}, reinstall: true })
  await phone('2026-11-06T00:00:00Z', { ad: {}, test: true }) // not from the App Store, so on neither side
  await phone('2026-11-06T00:00:00Z', { ad: {}, downloaded: '2026-08-01T00:00:00Z' }) // an old user, downloaded long before
  await phone('2026-11-07T00:00:00Z', { ad: { undated: true } })
  await phone('2026-11-07T00:00:00Z', { ad: { decide: false } })
  await phone('2026-12-01T10:00:00Z', { ad: {}, downloaded: '2026-11-30T10:00:00Z' })
  await phone('2026-11-08T00:00:00Z')
  const clicked = await phone('2026-11-08T00:00:00Z', { ad: { days: 3 } })
  await pool.query(`insert into mmp.signals (app_id, install_id, source, method, status, engagement, engaged_at, network, raw)
    values ($1, $2, 'web_click', 'paste', 'match', 'click', '2026-11-07T00:00:00Z', 'website', '{}')`, [appId, clicked])
  await decideInstall(pool, appId, clicked)
  const causes = { undetermined: [1, 0], pending: [1, 0], opened_on_another_day: [1, 0], outranked: [1, 0] }
  // Nothing from outside was compared, so there is nothing to call explained.
  assert.deepEqual(short((await run()).by.apple_ads!), { totals: [7, 2, 5], causes: { reinstall: [1, 0], ...causes }, unexplained: null })
  // Apple can repeat a yes to someone who comes back, so beside Apple Ads' own total that proves nothing.
  const given = (await run({ apple_ads_installs: 11, apple_ads_time_zone: 'UTC' })).by.apple_ads!
  assert.deepEqual(short(given), { totals: [11, 2, 9], causes, unexplained: 5 })
  assert.deepEqual(given.clues.map((clue) => /^.*?\d \w+/.exec(clue)![0]), ['Apple gave no yes or no for 1 install', 'Apple said yes for 1 reinstall'])
  assert.deepEqual(short((await run({ apple_ads_campaign: '2' })).by.apple_ads!), { totals: [1, 1, 0], causes: {}, unexplained: null })

  // Stricter rules turn a claim into a rejected one.
  await phone('2026-11-09T00:00:00Z', { ad: { days: 20 } })
  await activateRules(pool, appId, parseRules(rulesYaml.replace('apple_ads_click: 30d', 'apple_ads_click: 7d')))
  assert.deepEqual((await run()).by.apple_ads!.causes.find((one) => one.cause === 'rejected')?.theirs, 1)
})

test('a day in Apple Ads can be another day than ours', async () => {
  const { phone, run } = await world()
  await phone('2026-11-10T03:00:00Z', { ad: {} }) // still the 9th in New York
  await phone('2026-11-11T04:59:00Z', { ad: {} }) // and still the 10th
  await phone('2026-11-10T12:00:00Z', { ad: {} })
  await phone('2026-11-11T12:00:00Z', { ad: {}, downloaded: '2026-11-10T12:00:00Z' })
  const zoned = { from: '2026-11-10', to: '2026-11-10', apple_ads_installs: 3 }
  assert.deepEqual(short((await run({ ...zoned, apple_ads_time_zone: 'America/New_York' })).by.apple_ads!),
    { totals: [3, 2, 1], causes: { opened_on_another_day: [1, 0], time_zone: [1, 1] }, unexplained: 0 })
  assert.deepEqual(short((await run({ ...zoned, apple_ads_time_zone: 'UTC' })).by.apple_ads!),
    { totals: [3, 2, 1], causes: { opened_on_another_day: [1, 0] }, unexplained: 0 })
})

test('where the money in RevenueCat is in the report', async () => {
  const { phone, pay, run } = await world()
  await phone('2026-11-02T00:00:00Z', { user: 'new' })
  await phone('2026-11-02T00:00:00Z', { user: 'back', reinstall: true })
  await phone('2026-11-02T00:00:00Z', { user: 'old', downloaded: '2025-01-01T00:00:00Z' })
  await phone('2026-11-02T00:00:00Z', { user: 'tester', test: true })
  await pay('new', '2026-10-31T23:59:59Z', 500)
  await pay('new', '2026-11-03T00:00:00Z', 19.99)
  await pay('new', '2026-11-20T00:00:00Z', -9.99, { kind: 'refund' }) // of October: counts when it happens, on both sides
  await pay('new', '2026-11-03T00:00:00Z', 77, { environment: 'test' }) // sandbox: on neither side
  await pay('back', '2026-11-03T00:00:00Z', 3)
  await pay('old', '2026-11-03T00:00:00Z', 0.1)
  await pay('old', '2026-11-04T00:00:00Z', 0.2)
  await pay('tester', '2026-11-03T00:00:00Z', 5)
  await pay('nobody', '2026-11-03T00:00:00Z', 25.5)
  const causes = { not_linked: [25.5, 0], test_install: [5, 0], reinstall: [3, 0], existing_user: [0.3, 0] }
  assert.deepEqual(short((await run()).by.revenue!), { totals: [43.8, 10, 33.8], causes, unexplained: null })
  const more = await run({ revenuecat_revenue_usd: 50 })
  assert.deepEqual(short(more.by.revenue!), { totals: [50, 10, 40], causes, unexplained: 6.2 })
  const less = await run({ revenuecat_revenue_usd: 40 })
  assert.equal(less.by.revenue!.unexplained!.gap, -3.8)
  assert.match((await run({ from: '2026-10-20', revenuecat_revenue_usd: 1000 })).by.revenue!.clues[0]!, /first purchase reached openMMP on 2026-10-31/)
  assert.match(more.why.app_store_sales!, /sent no totals/)
})

test("Apple's sales and what RevenueCat sent", async () => {
  const { pay, apple, everyDay, run } = await world()
  await pay('a', '2026-10-01T00:00:00Z', 1)
  await pay('a', '2026-11-03T00:00:00Z', 30)
  await pay('b', '2026-11-03T00:00:00Z', 10.5, { currency: 'EUR' })
  await pay('c', '2026-11-03T00:00:00Z', 7, { store: 'STRIPE' })
  await pay('d', '2026-11-03T00:00:00Z', null)
  await apple('installs', everyDay('2026-11-01', '2026-11-30', 0))
  await apple('revenue', { '2026-11-03': 45.25, '2026-11-05': -2 })
  const { by } = await run()
  assert.deepEqual(short(by.app_store_sales!), { totals: [43.25, 47.5, -4.25], causes: { other_store: [0, 7] }, unexplained: 2.75 })
  const clues = by.app_store_sales!.clues.join(' ')
  assert.match(clues, /About \$11 was paid in other currencies/)
  assert.match(clues, /^.*1 purchase or refund without a price/)
  assert.match(clues, /lack 28 days/)
  assert.match(by.revenue!.clues.join(' '), /1 purchase or refund without a price/)
})

test('nothing known is not compared, and not called zero', async () => {
  const empty = await world({ first: null })
  const { comparisons, why } = await empty.run()
  assert.deepEqual(comparisons, [])
  assert.deepEqual(Object.keys(why), ['downloads', 'apple_ads', 'revenue', 'app_store_sales'])
  const { phone, run } = await world()
  await phone('2026-11-02T00:00:00Z')
  assert.match((await run()).why.apple_ads!, /not said yes or no/)
  const android = await world({ platform: 'android' })
  await android.pay('x', '2026-11-02T00:00:00Z', 5)
  const { by, not_compared, notes } = await android.run()
  assert.deepEqual([Object.keys(by), not_compared], [['revenue'], []])
  assert.match(notes.join(' '), /Google Play/)
  await assert.rejects(android.run({ apple_ads_installs: 1, apple_ads_time_zone: 'UTC' }), /Android/)
})

test('a number without its days or time zone is refused', async () => {
  const { appId, run } = await world()
  const bare = (input: object) => reconcile(pool, appId, reconcileInput.parse(input), NOW)
  await assert.rejects(bare({ revenuecat_revenue_usd: 5 }), /the days the number is for/)
  await assert.rejects(run({ apple_ads_installs: 5 }), /time zone/)
  // Postgres would take the second for a zone five hours west.
  for (const zone of ['Mars/Base', 'America/New_York+5']) {
    await assert.rejects(run({ apple_ads_installs: 5, apple_ads_time_zone: zone }), /unknown time zone/, zone)
  }
  await assert.rejects(run({ from: '2026-12-01' }), /from must not be after to/)
  // Postgres would read the sign the other way round.
  assert.ok(!reconcileInput.safeParse({ apple_ads_time_zone: '+05:00' }).success)
  const { from, to } = await bare({})
  assert.deepEqual([from, to], ['2026-11-25', '2026-12-24'])
})

test('whatever arrives, it adds up, and agrees with the report', async () => {
  const { appId, phone, pay, apple, everyDay, run } = await world({ first: '2026-10-20T00:00:00Z' })
  let seed = 7
  const pick = <T>(...of: T[]) => of[(seed = seed * 48271 % 2147483647) % of.length]!
  const at = (hours: number) => new Date(Date.parse('2026-10-25T00:00:00Z') + hours * 3_600_000).toISOString()
  for (let i = 0; i < 150; i++) {
    const hour = pick(...Array.from({ length: 1000 }, (_, n) => n))
    await phone(at(hour), { downloaded: pick(at(hour), at(hour - 5), at(hour - 40), null, '2026-05-01T00:00:00Z'), reinstall: pick(true, false, false), test: pick(true, false, false, false), user: `u${i % 90}`,
      ...pick<Phone>({}, { ad: { days: pick(1, 40), undated: pick(true, false, false), decide: pick(true, true, false) } }) })
    await pay(`u${pick(...Array.from({ length: 120 }, (_, n) => n))}`, at(hour), pick(0.1, 19.99, -4.35, null, 1234.5678), { store: pick('APP_STORE', 'STRIPE'), environment: pick('production', 'production', 'test') })
  }
  await apple('installs', everyDay('2026-10-21', '2026-12-10', 3))
  await apple('revenue', everyDay('2026-10-21', '2026-12-10', 1.1))
  const { by } = await run({ apple_ads_installs: 60, apple_ads_time_zone: 'Asia/Tokyo', revenuecat_revenue_usd: 9999.99 })
  assert.deepEqual(Object.keys(by), ['downloads', 'apple_ads', 'revenue', 'app_store_sales'])
  const { totals, rows } = await report(pool, appId, reportInput.parse({ ...NOVEMBER, by: 'network' }), NOW)
  assert.equal(by.downloads!.ours.total, totals.new_installs)
  assert.equal(by.apple_ads!.ours.total, rows.find((row) => row.network === 'apple_ads')?.new_installs)
  assert.ok(by.apple_ads!.ours.total > 0)
  assert.ok(by.apple_ads!.causes.length >= 3, JSON.stringify(by.apple_ads!.causes))
  assert.equal(Math.round(by.app_store_sales!.ours.total * 100) / 100,
    Math.round(((await run()).by.revenue!.theirs.total) * 100) / 100, 'both start from what RevenueCat sent')
})

test('from the command line', async () => {
  const { appId, phone, pay } = await world()
  await phone('2026-11-02T00:00:00Z', { user: 'x' })
  await pay('x', '2026-11-02T00:00:00Z', 10)
  const command = (...args: string[]) => spawnSync(process.execPath, [fileURLToPath(new URL('../src/reconcile.ts', import.meta.url)),
    '--app', appId, '--from', '2026-11-01', '--to', '2026-11-30', ...args], { env: { ...process.env, DATABASE_URL: url.href }, encoding: 'utf8' })
  const { stdout, stderr } = command('--revenuecat-revenue-usd', '12.5')
  assert.equal(JSON.parse(stdout || assert.fail(stderr)).comparisons[0].unexplained.gap, 2.5)
  for (const wrong of ['', '1,234', '$5']) assert.notEqual(command('--revenuecat-revenue-usd', wrong).status, 0, wrong)
})
