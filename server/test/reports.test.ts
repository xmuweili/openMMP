import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { after, test } from 'node:test'
import { createApi } from '../src/api.ts'
import { createApp, hashKey } from '../src/apps.ts'
import { decideInstall } from '../src/decide-install.ts'
import { Worker } from '../src/jobs.ts'
import { report, reportInput, shareRange, testVersions, type ReportInput, type Row } from '../src/reports.ts'
import { testDatabase } from './database.ts'

const { pool } = await testDatabase()
after(() => pool.end())

const rulesYaml = await readFile(new URL('../../openmmp.example.yaml', import.meta.url), 'utf8')
const NOW = new Date('2026-12-27T12:00:00Z')
const NOVEMBER = { from: '2026-11-01', to: '2026-11-30' }

/** Writes facts straight into the database, so that every date is chosen. */
async function world(platform: 'ios' | 'android' = 'android') {
  const { appId, sdkKey } = await createApp(pool, { name: 'App', platform, storeId: randomUUID(), rulesYaml })
  const live = (await pool.query('select rule_set_id from mmp.rule_sets where app_id = $1', [appId])).rows[0].rule_set_id as string
  await pool.query(`update mmp.rule_sets set activated_at = '2026-01-01' where app_id = $1`, [appId])

  const rules = async (version: number, activated_at: string | null) => (await pool.query(
    `insert into mmp.rule_sets (app_id, version, rules, activated_at) select app_id, $2, rules, $3 from mmp.rule_sets where rule_set_id = $1
     returning rule_set_id`, [live, version, activated_at])).rows[0].rule_set_id as string

  async function decide(install: string, outcome: string, web?: { page: string; version?: string }, network = 'website', campaign: { id?: string; name?: string } = {}, ruleSet = live, clickedBefore = '1 hour') {
    const signal = outcome !== 'attributed' ? null : (await pool.query(
      `insert into mmp.signals (app_id, install_id, source, status, engagement, network, campaign_id, campaign, raw, engaged_at)
       values ($1, $2, $3, 'match', 'click', $4, $5, $6, $7, (select first_open_at - $8::interval from mmp.installs where install_id = $2)) returning signal_id`,
      [appId, install, network === 'website' ? 'web_click' : 'play_referrer', network, campaign.id ?? null, campaign.name ?? null,
        JSON.stringify(web ? { page: web.page, page_version: web.version ?? null, source: 'search' } : {}), clickedBefore])).rows[0].signal_id
    await pool.query(
      `insert into mmp.attributions (app_id, install_id, rule_set_id, outcome, winning_signal_id, network, campaign_id, campaign, receipt)
       values ($1, $2, $3, $4, $5, $6, $7, $8, '{}')`,
      [appId, install, ruleSet, outcome, signal, signal && network, campaign.id ?? null, campaign.name ?? null])
  }
  async function install(at: string, { user, ...set }: { user?: string; installed_at?: string | null; environment?: string; is_reinstall?: boolean; received_at?: string } = {}) {
    const id = randomUUID()
    await pool.query(
      `insert into mmp.installs (app_id, install_id, first_open_at, received_at, installed_at, environment, is_reinstall) values ($1, $2, $3, $4, $5, $6, $7)`,
      [appId, id, at, set.received_at ?? at, set.installed_at === undefined ? at : set.installed_at, set.environment ?? 'production', set.is_reinstall ?? null])
    if (user) await pool.query('insert into mmp.install_users values ($1, $2, $3, $4)', [appId, id, user, at])
    return id
  }
  const pay = (user: string, at: string, usd: number | null, kind = 'purchase', { environment = 'production', received_at = at } = {}) => pool.query(
    `insert into mmp.revenue_events (app_id, source, source_id, user_id, user_ids, kind, amount_usd, environment, occurred_at, raw, received_at)
     values ($1, 'revenuecat', $2, $3, array[$3], $4, $5, $6, $7, '{}', $8)`, [appId, randomUUID(), user, kind, usd, environment, at, received_at])
  async function visit(page: string, version: string | null, at: string, clicked = false) {
    const view = randomUUID()
    await pool.query(`insert into mmp.web_page_views (app_id, view_id, page, page_version, source, viewed_at) values ($1, $2, $3, $4, 'search', $5)`, [appId, view, page, version, at])
    if (clicked) {
      await pool.query(`insert into mmp.web_clicks (app_id, click_id, view_id, page, page_version, source, store, clicked_at) values ($1, $2, $3, $4, $5, 'search', $6, $7)`,
        [appId, randomUUID(), view, page, version, platform === 'ios' ? 'app_store' : 'play_store', at])
    }
  }
  const run = (input: Partial<ReportInput> = {}, now = NOW) => report(pool, appId, reportInput.parse({ ...NOVEMBER, ...input }), now)
  return { appId, sdkKey, rules, decide, install, pay, visit, run }
}
const short = (row: Row) => [
  row.credit, row.network, row.page ? `${row.page} ${row.page_version ?? '-'}` : null, row.new_installs, row.trials, row.revenue_received_usd, row.purchases_without_price,
  row.first_14_days && [row.first_14_days.installs, row.first_14_days.paid, row.first_14_days.revenue_usd]]

const november = await world()
{
  const { rules, decide, install, pay, visit } = november
  await install('2026-10-10T00:00:00Z', { user: 'old' })
  await pay('old', '2026-10-11T00:00:00Z', 10)
  const draft = await rules(2, null)
  const i1 = await install('2026-11-02T10:00:00Z', { user: 'u1' })
  await decide(i1, 'attributed', { page: '/pricing', version: 'a' })
  await decide(i1, 'organic', undefined, 'website', {}, draft)
  await pay('u1', '2026-11-03T00:00:00Z', 10)
  await pay('u1', '2026-11-20T00:00:00Z', -10, 'refund')
  const i2 = await install('2026-11-05T10:00:00Z', { user: 'u2' })
  await decide(i2, 'attributed', { page: '/pricing', version: 'b' })
  await pay('u2', '2026-11-05T11:00:00Z', 0, 'trial')
  await pay('u2', '2026-11-12T11:00:00Z', 30, 'trial_conversion')
  await decide(await install('2026-11-06T10:00:00Z'), 'attributed', { page: '/pricing', version: 'b' })
  await decide(await install('2026-11-07T10:00:00Z', { user: 'u4' }), 'unknown')
  await pay('u4', '2026-11-08T10:00:00Z', 10)
  await decide(await install('2026-11-08T10:00:00Z', { user: 'u5', installed_at: '2025-05-01T00:00:00Z' }), 'attributed', { page: '/pricing', version: 'a' })
  await pay('u5', '2026-11-09T10:00:00Z', 40, 'renewal')
  await decide(await install('2026-11-09T10:00:00Z', { user: 'u6', environment: 'test' }), 'attributed', { page: '/pricing', version: 'a' })
  await pay('u6', '2026-11-09T11:00:00Z', 99, 'purchase', { environment: 'test' })
  await decide(await install('2026-11-10T10:00:00Z', { user: 'u7' }), 'attributed', undefined, 'google_ads')
  await pay('u7', '2026-11-11T10:00:00Z', null)
  await pay('nobody', '2026-11-15T10:00:00Z', 25)
  for (const clicked of [true, true, false]) await visit('/pricing', 'a', '2026-11-02T09:00:00Z', clicked)
  for (const clicked of [true, false, false, false, false]) await visit('/blog', null, '2026-11-03T09:00:00Z', clicked)
}

test('a month worked out by hand', async () => {
  const { rows, totals, version_tests } = await november.run({ by: 'version' })
  assert.deepEqual(rows.map(short).sort(), [
    ['attributed', 'website', '/pricing b', 2, 1, 30, 0, [2, 1, 30]],
    ['attributed', 'website', '/pricing a', 1, 0, 0, 0, [1, 1, 10]],
    ['attributed', 'website', '/blog -', 0, 0, 0, 0, null],
    ['attributed', 'google_ads', null, 1, 0, null, 1, [1, 1, null]],
    ['unknown', null, null, 1, 0, 10, 0, [1, 1, 10]],
    ['existing_user', null, null, 0, null, 40, 0, null],
    ['not_linked', null, null, 0, null, 25, 0, null],
  ].sort())
  const traffic = Object.fromEntries(rows.filter((row) => row.page).map((row) => [`${row.page} ${row.page_version}`, [row.views, row.store_clicks]]))
  assert.deepEqual(traffic, { '/pricing a': [3, 2], '/pricing b': [0, 0], '/blog null': [5, 1] })
  assert.deepEqual(totals, {
    new_installs: 5, attributed: 4, organic: 0, unknown: 1, pending: 0, existing_users: 1, reinstalls: 0,
    revenue_received_usd: 105, revenue_not_linked_usd: 25, purchases_without_price: 1,
  })
  assert.deepEqual(version_tests, [{ page: '/pricing', ahead: 'a', settled: false, installs_needed_per_version: null }])
})

test('however it is split, the same installs and the same money add up', async () => {
  for (const by of ['campaign', 'page', 'version', 'source', 'network'] as const) {
    const { rows, totals } = await november.run({ by })
    assert.equal(rows.reduce((sum, row) => sum + (row.revenue_received_usd ?? 0), 0), 105, by)
    assert.equal(rows.reduce((sum, row) => sum + (row.new_installs ?? 0), 0), 5, by)
    assert.equal(totals.new_installs, 5)
  }
})

test('the rules activated last decide, once per install', async () => {
  const { rules, decide, install, run } = await world()
  await install('2026-10-01T00:00:00Z')
  const id = await install('2026-11-05T00:00:00Z')
  await decide(id, 'attributed', { page: '/a' })
  await decide(id, 'organic', undefined, 'website', {}, await rules(2, '2026-06-01'))
  await decide(id, 'attributed', { page: '/future' }, 'website', {}, await rules(3, '2999-01-01'))
  assert.deepEqual((await run({ by: 'page' })).rows.map((row) => [row.credit, row.new_installs]), [['organic', 1]])
})

test('who counts as new', async () => {
  const { install, run } = await world()
  // Neither a test build nor a phone that claims 1970 moves the day tracking started.
  await install('2026-05-01T00:00:00Z', { environment: 'test' })
  await install('1970-01-01T00:00:00Z', { received_at: '2026-10-20T00:00:00Z' })
  await install('2026-11-02T00:00:00Z', { installed_at: '2026-10-19T00:00:00Z' })
  await install('2026-11-03T00:00:00Z', { installed_at: '2026-10-21T00:00:00Z' })
  await install('2026-11-04T00:00:00Z', { installed_at: null })
  await install('2026-11-05T00:00:00Z', { is_reinstall: true })
  const { totals, rows } = await run()
  assert.deepEqual([totals.existing_users, totals.new_installs, totals.pending, totals.reinstalls], [1, 2, 2, 1])
  assert.ok(!rows.some((row) => row.credit === 'unknown'), 'not decided yet is not unknown')
})

test('days are UTC and both ends count', async () => {
  const { install, run } = await world()
  await install('2026-10-01T00:00:00Z')
  for (const at of ['2026-10-31T23:59:59.999Z', '2026-11-01T00:00:00Z', '2026-11-30T23:59:59.999Z', '2026-12-01T00:00:00Z']) await install(at)
  assert.equal((await run()).totals.new_installs, 2)
  const { from, to } = await run({ from: undefined, to: undefined })
  assert.deepEqual([from, to], ['2026-11-28', '2026-12-27'])
  await assert.rejects(run({ from: '2026-11-02', to: '2026-11-01' }), /from must not be after to/)
  await assert.rejects(run({ from: '2025-01-01', to: '2026-11-01' }), /at most 366 days/)
})

test('the first 14 days are complete, or not shown', async () => {
  const { install, pay, run } = await world()
  await install('2026-10-01T00:00:00Z', { user: 'x' })
  await install('2026-11-01T12:00:00Z') // before purchases were known
  await pay('x', '2026-11-02T00:00:00Z', 1)
  await install('2026-11-03T00:00:00Z', { user: 'late' })
  await pay('late', '2026-11-17T00:00:00Z', 50) // exactly 14 days later
  await install('2026-11-04T00:00:00Z', { user: 'intime' })
  await pay('intime', '2026-11-17T23:59:59Z', 20)
  const early = (now: string) => run({}, new Date(now)).then(({ rows }) => rows.find((row) => row.credit === 'pending')!.first_14_days)
  assert.deepEqual(await early('2026-12-27T00:00:00Z'), { installs: 2, paid: 1, paid_percent_range: [9.5, 90.5], revenue_usd: 20 })
  assert.equal((await early('2026-11-17T12:00:00Z'))!.installs, 1)
  assert.equal(await early('2026-11-16T23:59:59Z'), null)
})

test('no purchases known is not zero, and zero is not unknown', async () => {
  const { install, pay, run, appId } = await world()
  await install('2026-10-01T00:00:00Z')
  await install('2026-11-02T00:00:00Z')
  const before = await run()
  assert.deepEqual([before.totals.revenue_received_usd, before.rows[0]!.revenue_received_usd, before.rows[0]!.trials], [null, null, null])
  assert.match(before.notes.join(' '), /not connected/)
  await pool.query('update mmp.apps set revenuecat_key_hash = $2 where app_id = $1', [appId, hashKey('x')])
  assert.match((await run()).notes.join(' '), /no real purchase has arrived/)
  await pay('someone', '2026-10-05T00:00:00Z', 5)
  const after = await run()
  assert.deepEqual([after.totals.revenue_received_usd, after.rows[0]!.revenue_received_usd, after.rows[0]!.trials], [0, 0, 0])
})

test('a purchase without a price touches only the period and the window it falls in', async () => {
  const { install, pay, run } = await world()
  await install('2026-10-01T00:00:00Z')
  await pay('x', '2026-10-02T00:00:00Z', 5)
  await install('2026-11-28T00:00:00Z', { user: 'december' })
  await pay('december', '2026-12-03T00:00:00Z', null)
  assert.deepEqual([(await run()).totals.revenue_received_usd, (await run()).totals.purchases_without_price], [0, 0])
  await install('2026-11-02T00:00:00Z', { user: 'day23' })
  await pay('day23', '2026-11-25T00:00:00Z', null, 'refund')
  const { totals, rows, notes } = await run({ to: '2026-11-27' })
  assert.deepEqual([totals.revenue_received_usd, totals.purchases_without_price, rows[0]!.first_14_days!.revenue_usd], [null, 1, 0])
  assert.match(notes.join(' '), /differs from what is shown/)
})

test('a period before purchases were connected has unknown revenue', async () => {
  const { install, pay, run } = await world()
  await install('2026-10-01T00:00:00Z')
  await install('2026-11-02T00:00:00Z')
  await pay('x', '2026-12-10T00:00:00Z', 5)
  const { totals, rows } = await run()
  assert.deepEqual([totals.revenue_received_usd, rows[0]!.revenue_received_usd, rows[0]!.trials], [null, null, null])
})

test('payments of people who had the app before do not make a ranking look safe', async () => {
  const { install, pay, run } = await world()
  await install('2026-10-01T00:00:00Z')
  await pay('x', '2026-10-01T00:00:00Z', 1)
  for (let i = 0; i < 12; i++) {
    await install('2026-11-02T00:00:00Z', { user: `old${i}`, installed_at: '2025-01-01T00:00:00Z' })
    await pay(`old${i}`, '2026-11-03T00:00:00Z', 10, 'renewal')
  }
  assert.match((await run()).notes.join(' '), /No new install here is 14 days old/)
  await install('2026-11-02T00:00:00Z', { user: 'new' })
  await pay('new', '2026-11-03T00:00:00Z', 10)
  assert.match((await run()).notes.join(' '), /Of 1 new installs at least 14 days old, 1 paid/)
})

test('the first customer of a new app is new', async () => {
  const { install, run } = await world()
  await install('2026-11-02T00:01:00Z', { installed_at: '2026-11-02T00:00:20Z' })
  await install('2026-11-02T00:05:00Z', { installed_at: '2026-11-01T22:00:00Z' })
  const { totals } = await run()
  assert.deepEqual([totals.new_installs, totals.existing_users], [1, 1])
})

test('a renamed campaign is still one campaign', async () => {
  const { decide, install, run } = await world()
  await install('2026-10-01T00:00:00Z')
  for (const name of ['Autumn', 'Winter']) await decide(await install('2026-11-02T00:00:00Z'), 'attributed', undefined, 'meta_ads', { id: '7', name })
  assert.deepEqual((await run()).rows.map((row) => [row.campaign_id, row.campaign, row.new_installs]), [['7', 'Winter', 2]])
})

test('a website visitor who cannot be recognised on iOS is not counted as none', async () => {
  for (const [platform, installs] of [['ios', null], ['android', 0]] as const) {
    const { install, visit, run } = await world(platform)
    await install('2026-10-01T00:00:00Z')
    await visit('/a', null, '2026-11-02T00:00:00Z', true)
    const row = (await run({ by: 'page' })).rows.find((one) => one.page === '/a')!
    assert.deepEqual([row.new_installs, row.store_clicks], [installs, 1], platform)
  }
})

test("Apple's totals stay apart and always add up", async () => {
  const { appId, decide, install, run } = await world('ios')
  await install('2026-10-01T00:00:00Z')
  await pool.query(`insert into mmp.web_campaigns (app_id, token, page, page_version) values ($1, 'a-1', '/a', null), ($1, 'b-1', '/b', null)`, [appId])
  const total = (period: string, day: string, campaign: string, metric: string, value: number, as_of = '2026-12-05') => pool.query(
    `insert into mmp.reported_totals (app_id, reporter, period, day, campaign_id, metric, value, as_of) values ($1, 'app_store_campaign', $2, $3, $4, $5, $6, $7)`,
    [appId, period, day, campaign, metric, value, as_of])
  assert.equal((await run()).apple, null)
  assert.match((await run()).notes.join(' '), /up to 2026-11-30/)
  await total('month', '2026-11-01', 'a-1', 'installs', 40)
  await total('month', '2026-11-01', 'b-1', 'purchases', 9)
  await total('month', '2026-11-01', '', 'installs', 200)
  await total('month', '2026-12-01', 'a-1', 'installs', 999) // not over yet
  for (let i = 0; i < 5; i++) await decide(await install('2026-11-10T00:00:00Z'), 'attributed', { page: '/a' })
  // Downloaded at once, opened days later: Apple's limit is about the download.
  await decide(await install('2026-11-13T00:00:00Z', { installed_at: '2026-11-10T02:00:00Z' }), 'attributed', { page: '/a' }, 'website', {}, undefined, '3 days')
  // Apple counts downloads within a day of the tap, so this one is not in its 40.
  await decide(await install('2026-11-10T00:00:00Z'), 'attributed', { page: '/a' }, 'website', {}, undefined, '2 days')
  const pick = async (input: Partial<ReportInput> = {}) => {
    const { apple } = await run(input)
    return apple && [apple.period, apple.starts, apple.first_downloads, apple.of_which_measured, apple.only_in_total, apple.without_campaign, apple.sales_usd]
  }
  assert.deepEqual(await pick(), ['month', '2026-11-01', 240, 6, 34, 200, null])
  const { apple, totals } = await run()
  assert.equal(totals.new_installs, 7, 'nothing of Apple is added to what was measured')
  assert.deepEqual(apple!.pages.map((page) => [page.page, page.first_downloads, page.of_which_measured, page.only_in_total]), [['/a', 40, 6, 34], ['/b', null, null, null]])
  // Apple adds noise, so more can be measured than it reports.
  for (let i = 0; i < 37; i++) await decide(await install('2026-11-11T00:00:00Z'), 'attributed', { page: '/a' })
  await total('month', '2026-11-01', '', 'revenue', 12.5)
  assert.deepEqual(await pick(), ['month', '2026-11-01', 240, 40, 0, 200, 12.5])
  assert.equal((await pick({ from: '2026-11-20' }))![0], 'month', 'no week yet, so the month will do')
  await total('week', '2026-11-16', 'a-1', 'installs', 11)
  assert.deepEqual((await pick({ from: '2026-11-20' }))!.slice(0, 3), ['week', '2026-11-16', 11])
  assert.equal((await pick())![0], 'month')
})

test('how sure a share is', () => {
  const percent = (hits: number, of: number) => shareRange(hits, of).map((share) => Math.round(share * 1000) / 10)
  assert.deepEqual([percent(0, 20), percent(20, 20), percent(20, 200), percent(12, 200)], [[0, 16.1], [83.9, 100], [6.6, 14.9], [3.5, 10.2]])
})

test('when one version really is better', () => {
  const row = (page_version: string | null, installs: number, paid: number): Row => ({
    credit: 'attributed', network: 'website', page: '/p', page_version, new_installs: installs, trials: 0, revenue_received_usd: 0,
    purchases_without_price: 0, first_14_days: { installs, paid, paid_percent_range: [0, 0], revenue_usd: 0 } })
  const verdict = (...rows: Row[]) => testVersions(rows).map(({ ahead, settled, installs_needed_per_version: needed }) => [ahead, settled, needed])
  assert.deepEqual(verdict(row('a', 200, 20), row('b', 200, 12)), [['a', false, 707]])
  assert.deepEqual(verdict(row('a', 2000, 200), row('b', 2000, 120)), [['a', true, null]])
  assert.deepEqual(verdict(row('a', 100, 10), row(null, 200, 20)), [[null, false, null]])
  assert.deepEqual(verdict(row('a', 20, 3), row('b', 20, 1)), [['a', false, null]], 'too few payers to say')
  assert.deepEqual(verdict(row(null, 2000, 200), row('b', 2000, 120)), [['no version', true, null]])
  assert.deepEqual(verdict(row('a', 200, 20)), [])
  assert.deepEqual(verdict(row('a', 8979, 898), row('b', 8989, 899)), [['a', false, null]], 'as good as equal: no number of installs will do')
  // At the promised size, and not one install earlier, the same shares are settled.
  for (const [first, second] of [[row('a', 500, 10), row('b', 100, 0)], [row('a', 300, 10), row('b', 150, 0)], [row('a', 1000, 30), row('b', 1000, 15)]] as const) {
    const needed = testVersions([first, second])[0]!.installs_needed_per_version!
    const parted = (of: number) => shareRange(first.first_14_days!.paid / first.new_installs! * of, of)[0] > shareRange(second.first_14_days!.paid / second.new_installs! * of, of)[1]
    assert.deepEqual([parted(needed), parted(needed - 1)], [true, false])
  }
})

test('from a tap on a link to money in the report', async () => {
  const { appId, sdkKey, run, install } = await world()
  await install('2026-01-01T00:00:00Z')
  await pool.query('update mmp.apps set revenuecat_key_hash = $2 where app_id = $1', [appId, hashKey('rc')])
  const api = createApi(pool, { clientIp: () => 'test', requestsPerMinute: 1000 })
  const link = await api.request(`/r/${appId}?page=/launch&v=b&utm_source=newsletter`, { headers: { 'user-agent': 'Mozilla/5.0' } })
  const referrer = new URL(link.headers.get('location')!).searchParams.get('referrer')
  const id = randomUUID()
  const now = new Date()
  await api.request('/v1/batch', { method: 'POST', headers: { authorization: `Bearer ${sdkKey}` }, body: JSON.stringify({ sent_at: now, items: [
    { type: 'install', install_id: id, first_open_at: now }, { type: 'play_referrer', install_id: id, referrer, clicked_at: now },
    { type: 'user', install_id: id, user_id: 'zoe', linked_at: now }] }) })
  const worker = new Worker(pool, { decide: (job) => decideInstall(pool, job.app_id, String(job.payload.install_id)) })
  while (await worker.runOne());
  const paid = await api.request(`/v1/webhooks/revenuecat/${appId}`, { method: 'POST', headers: { authorization: 'rc' }, body: JSON.stringify({ event: {
    id: randomUUID(), type: 'INITIAL_PURCHASE', event_timestamp_ms: now.getTime(), app_user_id: 'zoe', store: 'PLAY_STORE', environment: 'PRODUCTION', price: 4.99 } }) })
  assert.equal(paid.status, 200)
  const { rows } = await run({ by: 'version', from: undefined, to: undefined }, new Date())
  assert.deepEqual(rows.map((row) => [row.page, row.page_version, row.store_clicks, row.new_installs, row.revenue_received_usd]), [['/launch', 'b', 1, 1, 4.99]])
})
