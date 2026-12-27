import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { after, test } from 'node:test'
import { decide, formatRules, parseRules, type Install, type Signal } from '@openmmp/engine'
import { activateRules } from '../src/activate-rules.ts'
import { createApi } from '../src/api.ts'
import { createApp } from '../src/apps.ts'
import { withApp, withSnapshot } from '../src/db.ts'
import { decideInstall } from '../src/decide-install.ts'
import { ingest } from '../src/ingest.ts'
import { Worker } from '../src/jobs.ts'
import { preview } from '../src/replay.ts'
import { testDatabase } from './database.ts'

const { pool, url } = await testDatabase()
after(() => pool.end())

const yaml = await readFile(new URL('../../openmmp.example.yaml', import.meta.url), 'utf8')
const longer = yaml.replace('click: 7d', 'click: 30d')
const DAY = 86_400_000

async function world(platform: 'ios' | 'android' = 'android') {
  const { appId, sdkKey } = await createApp(pool, { name: 'App', platform, storeId: randomUUID(), rulesYaml: yaml })
  const worker = new Worker(pool, { decide: (job) => decideInstall(pool, job.app_id, String(job.payload.install_id)) })
  const settle = async () => { while (await worker.runOne()); }
  async function install({ environment = 'production', installed_at = null, reinstall = null, usd }:
    { environment?: string; installed_at?: string | null; reinstall?: boolean | null; usd?: number | null } = {}) {
    const id = randomUUID()
    await pool.query(`insert into mmp.installs (app_id, install_id, first_open_at, environment, installed_at, is_reinstall)
      values ($1, $2, '2026-12-01T00:00:00Z', $3, $4, $5)`, [appId, id, environment, installed_at, reinstall])
    if (usd !== undefined) {
      await pool.query(`insert into mmp.revenue_events (app_id, source, source_id, install_id, kind, amount_usd, environment, occurred_at, raw)
        values ($1, 'sdk', $2, $3, 'purchase', $4, 'production', '2026-12-02T00:00:00Z', '{}')`, [appId, randomUUID(), id, usd])
    }
    return id
  }
  const signal = (install: string, days: number | null, { source = 'play_referrer', status = 'match', engagement = 'click', network = 'x', campaign = null, id = null }:
    { source?: string; status?: string; engagement?: string; network?: string; campaign?: string | null; id?: string | null } = {}) => pool.query(
    `insert into mmp.signals (app_id, install_id, source, status, engagement, engaged_at, network, campaign, campaign_id, raw)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, '{}')`,
    [appId, install, source, status, status === 'match' ? engagement : null, days === null ? null : new Date(Date.parse('2026-12-01T00:00:00Z') - days * DAY),
      status === 'match' ? network : null, campaign, id])
  const decideAll = async () => {
    for (const { install_id } of (await pool.query('select install_id from mmp.installs where app_id = $1', [appId])).rows) await decideInstall(pool, appId, install_id)
  }
  const sources = () => withApp(pool, appId, async (db) => (await db.query(
    `select install_id, kind, outcome, network, campaign_id, campaign, rules_version from mmp.install_sources order by install_id`)).rows)
  return { appId, sdkKey, install, signal, decideAll, sources, settle }
}
type World = Awaited<ReturnType<typeof world>>

/** One of everything that can move, stay, or must not be counted. */
async function mixed(platform: 'ios' | 'android' = 'android') {
  const w = await world(platform)
  await w.signal(await w.install({ usd: 10 }), 3, { campaign: 'near' })
  await w.signal(await w.install({ usd: 7.5 }), 10, { campaign: 'far' })
  await w.signal(await w.install({ usd: null }), 10, { campaign: 'far' })
  const two = await w.install({ usd: 1.1 })
  await w.signal(two, 10, { source: 'meta_referrer', network: 'meta_ads', id: '7', campaign: 'old name' })
  await w.signal(two, 0.5, { engagement: 'view', source: 'web_click', network: 'website', campaign: '/pricing (b)' })
  await w.signal(await w.install(), null, { status: 'no_match' })
  await w.signal(await w.install(), null)
  await w.install({ usd: 3 })
  await w.signal(await w.install({ environment: 'test' }), 10)
  await w.signal(await w.install({ installed_at: '2020-01-01' }), 10)
  await w.signal(await w.install({ reinstall: true }), 10)
  await w.decideAll()
  await w.signal(await w.install({ usd: 4 }), 10, { campaign: 'far' }) // not decided yet
  return w
}

/** Until this many connections wait for another one. */
async function waiting(n: number): Promise<number> {
  for (;;) {
    const { rows } = await pool.query('select pid from pg_stat_activity where datname = current_database() and cardinality(pg_blocking_pids(pid)) > 0')
    if (rows.length >= n) return rows[0].pid
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/** Every receipt in force, worked out again from the facts by the engine alone. */
async function assertAllRight({ appId }: World) {
  const { rules, rule_set_id } = (await pool.query(`select rules, rule_set_id from mmp.rule_sets where app_id = $1 order by activated_at desc nulls last limit 1`, [appId])).rows[0]
  const installs = (await pool.query<Install & { install_id: string; receipt: unknown }>(
    `select i.install_id, platform, first_open_at, receipt from mmp.installs i join mmp.apps using (app_id)
     left join mmp.attributions a on a.install_id = i.install_id and a.app_id = i.app_id and a.rule_set_id = $2 where i.app_id = $1`, [appId, rule_set_id])).rows
  for (const install of installs) {
    const signals = (await pool.query<Signal>(`select signal_id::float8 as signal_id, source, method, status, engagement, engaged_at, network, campaign_id, campaign
      from mmp.signals where app_id = $1 and install_id = $2`, [appId, install.install_id])).rows
    assert.deepEqual(install.receipt, decide(install, signals, rules).receipt)
  }
  return installs.length
}

for (const platform of ['android', 'ios'] as const) {
  for (const [name, next] of [['longer window', longer], ['views do not count', yaml.replace('[click, view]', '[click]')], ['views first', longer.replace('[click, view]', '[view, click]')],
    ['another channel', yaml.replace('[website]', '[website, meta_ads, google_ads]')], ['no channel', yaml.replace('[website]', '[]')], ['one source', yaml.replace(/sources: .*/, 'sources: [web_click]')]] as const) {
    test(`the preview is what activating does: ${name}, ${platform}`, async () => {
      const w = await mixed(platform)
      const before = await w.sources()
      const waiting = before.find((row) => row.outcome === 'pending')!.install_id
      const said = await preview(pool, w.appId, next)
      assert.deepEqual(await w.sources(), before)
      await activateRules(pool, w.appId, parseRules(next))
      const now = await w.sources()
      assert.ok(now.every((row) => row.rules_version === 2))
      assert.equal(await assertAllRight(w), 11)

      const paid = new Map((await pool.query(`select install_id, amount_usd::float8 as usd from mmp.revenue_events where app_id = $1`, [w.appId])).rows.map((row) => [row.install_id, row.usd]))
      const credit = ({ outcome, network, campaign_id, campaign }: (typeof now)[number]) => ({ outcome, network, campaign_id, campaign })
      const moves = new Map<string, { installs: number; usd: number }>()
      for (const [index, row] of now.entries()) {
        const [from, to] = [JSON.stringify(credit(before[index]!)), JSON.stringify(credit(row))]
        if (row.kind !== 'new' || row.install_id === waiting || from === to) continue
        const sum = moves.get(`${from} > ${to}`) ?? { installs: 0, usd: 0 }
        moves.set(`${from} > ${to}`, { installs: sum.installs + 1, usd: sum.usd + (paid.get(row.install_id) ?? 0) })
      }
      assert.deepEqual(new Map(said.moves.map((move) => [`${JSON.stringify(move.from)} > ${JSON.stringify(move.to)}`, { installs: move.installs, usd: move.revenue_usd ?? 0 }])), moves)
      const count = (rows: typeof now, outcome: string) => rows.filter((row) => row.kind === 'new' && row.install_id !== waiting && row.outcome === outcome).length
      for (const [outcome, one] of Object.entries(said.outcomes)) assert.deepEqual(one, { now: count(before, outcome), new: count(now, outcome) }, outcome)
      assert.deepEqual([said.counted.installs, said.moves_left_out], [7, 0])

      const again = await preview(pool, w.appId, next)
      assert.deepEqual([again.moved.installs, again.notes], [0, ['Nothing would move.']])
    })
  }
}

test('a preview says why, and what is not known', async () => {
  const w = await mixed()
  const { moves, moved, notes, live, new_rules } = await preview(pool, w.appId, longer)
  assert.deepEqual(moved, { installs: 3, revenue_usd: 8.6, purchases_without_price: 1 })
  const far = moves.find((move) => move.to.campaign === 'far')!
  assert.deepEqual([far.from.outcome, far.installs, far.revenue_usd, far.purchases_without_price, far.examples.length], ['organic', 2, 7.5, 1, 2])
  assert.deepEqual(far.examples[0]!.now, ['play_referrer rejected: click 10 days before install, window is 7 days'])
  assert.deepEqual(far.examples[0]!.new, ['play_referrer accepted: click 10 days before install, window is 30 days'])
  assert.match(notes.join(' '), /^1 new installs are waiting.*1 purchases or refunds/)
  assert.deepEqual([parseRules(live.rules), parseRules(new_rules)], [parseRules(yaml), parseRules(longer)])

  await assert.rejects(preview(pool, w.appId, 'version: 1'), /^Error: rules: rules is missing windows$/)
  await assert.rejects(preview(pool, w.appId, longer, { maxMs: -1 }), /no time limit|statement_timeout/)
  const empty = await world()
  assert.equal((await preview(pool, empty.appId, longer)).counted.revenue_usd, null)
})

test('a preview cannot write', async () => {
  const { appId } = await world()
  await assert.rejects(withSnapshot(pool, appId, (db) => db.query('delete from mmp.attributions')), /read-only transaction/)
})

test('going back gives the old results', async () => {
  const w = await mixed()
  await w.decideAll()
  const results = async () => (await w.sources()).map(({ rules_version, ...row }) => row)
  const before = await results()
  assert.deepEqual(await activateRules(pool, w.appId, parseRules(longer)), { version: 2, replaced: 1 })
  assert.notDeepEqual(await results(), before)
  assert.deepEqual(await activateRules(pool, w.appId, parseRules(yaml)), { version: 3, replaced: 2 })
  assert.deepEqual(await results(), before)
  // The results just replaced are kept, older ones are not.
  assert.deepEqual((await pool.query(`select version, count(a.*)::int as n from mmp.rule_sets r left join mmp.attributions a using (app_id, rule_set_id)
    where app_id = $1 group by 1 order by 1`, [w.appId])).rows, [{ version: 1, n: 0 }, { version: 2, n: 11 }, { version: 3, n: 11 }])
})

test('an activation that stops halfway changes nothing', async () => {
  const w = await mixed()
  const stored = async () => (await pool.query('select * from mmp.attributions a full join mmp.rule_sets using (app_id, rule_set_id) where app_id = $1 order by install_id', [w.appId])).rows
  const before = await stored()
  const holding = await pool.connect()
  await holding.query('begin')
  await holding.query('select from mmp.installs where app_id = $1 for update', [w.appId])
  const activation = assert.rejects(activateRules(pool, w.appId, parseRules(longer)))
  await pool.query('select pg_terminate_backend($1)', [await waiting(1)])
  await activation
  await holding.query('commit')
  holding.release()
  assert.deepEqual(await stored(), before)
  assert.deepEqual(await activateRules(pool, w.appId, parseRules(longer)), { version: 2, replaced: 1 })
  assert.equal(await assertAllRight(w), 11)
})

test('a signal that arrives during an activation counts under the new rules', async () => {
  const w = await world()
  const id = await w.install()
  await w.decideAll()
  await activateRules(pool, w.appId, parseRules(yaml))
  const holding = await pool.connect()
  await holding.query('begin')
  // The first results, which the activation removes near its end. It will wait there.
  await holding.query('select from mmp.attributions join mmp.rule_sets using (app_id, rule_set_id) where app_id = $1 and version = 1 for update of attributions', [w.appId])
  const activation = activateRules(pool, w.appId, parseRules(longer))
  await waiting(1) // every install has been decided
  await w.signal(id, 10)
  const late = decideInstall(pool, w.appId, id) // begins before the new rules are in force
  await waiting(2)
  const reading = await pool.connect() // a report that takes long enough to see the change
  await reading.query('begin')
  const seen = async () => (await reading.query('select rules_version, outcome from mmp.install_sources where app_id = $1', [w.appId])).rows
  const old = await seen()
  await holding.query('commit')
  holding.release()
  await Promise.all([activation, late])
  const still = await seen()
  await reading.query('commit')
  reading.release()
  assert.deepEqual([old, still], [[{ rules_version: 2, outcome: 'unknown' }], [{ rules_version: 2, outcome: 'unknown' }]])
  assert.deepEqual((await w.sources()).map((row) => [row.rules_version, row.outcome]), [[3, 'attributed']])
})

test('someone deleting an install does not stop an activation', async () => {
  const w = await mixed()
  const id = (await w.sources()).find((row) => row.outcome !== 'pending')!.install_id
  await activateRules(pool, w.appId, parseRules(longer))
  const deleting = await pool.connect()
  await deleting.query('begin')
  await deleting.query('select from mmp.installs where install_id = $1 for update', [id]) // what a delete does first
  const activation = activateRules(pool, w.appId, parseRules(yaml))
  await waiting(1)
  await deleting.query('delete from mmp.installs where install_id = $1', [id])
  await deleting.query('commit')
  deleting.release()
  assert.equal((await activation).version, 3)
  assert.equal(await assertAllRight(w), 10)
})

test('while installs keep arriving and leaving, every moment shows one set of rules', async () => {
  const w = await world()
  await pool.query(`insert into mmp.installs (app_id, install_id, first_open_at) select $1, gen_random_uuid(), '2026-12-01T00:00:00Z' from generate_series(1, 2500)`, [w.appId])
  await activateRules(pool, w.appId, parseRules(yaml.replace('7d', '8d')))
  const api = createApi(pool, { clientIp: () => randomUUID() })
  const old = (await w.sources()).map((row) => row.install_id as string)
  let on = true
  const seen = new Set<string>()
  const busy = [
    async () => {
      const id = randomUUID()
      const send = (item: object) => ingest(pool, w.appId, { sent_at: new Date(), items: [{ install_id: id, ...item }] }, null)
      await send({ type: 'install', first_open_at: new Date().toISOString() })
      await send({ type: 'play_referrer', referrer: 'utm_source=x', clicked_at: new Date(Date.now() - 10 * DAY).toISOString() })
      await ingest(pool, w.appId, { sent_at: new Date(), items: [{ type: 'play_referrer', install_id: old[Math.floor(Math.random() * old.length)], referrer: 'utm_source=y' }] }, null)
    },
    async () => { await api.request(`/v1/installs/${old.pop()}`, { method: 'DELETE', headers: { authorization: `Bearer ${w.sdkKey}` } }) },
    async () => { await w.settle() },
    async () => { seen.add([...new Set((await w.sources()).map((row) => row.rules_version).filter(Boolean))].join()) },
  ].map(async (work) => { while (on) await work() })
  await activateRules(pool, w.appId, parseRules(longer))
  on = false
  await Promise.all(busy)
  await w.settle()
  seen.add([...new Set((await w.sources()).map((row) => row.rules_version))].join())
  assert.deepEqual([...seen], ['2', '3'])
  assert.ok(await assertAllRight(w) > 2000)
})

test('two activations at once take turns', async () => {
  const w = await mixed()
  const both = await Promise.all([activateRules(pool, w.appId, parseRules(longer)), activateRules(pool, w.appId, parseRules(yaml))])
  assert.deepEqual(both.sort((a, b) => a.version - b.version), [{ version: 2, replaced: 1 }, { version: 3, replaced: 2 }])
  assert.equal(await assertAllRight(w), 11)
})

test('the command prints, previews and activates', async () => {
  const w = await mixed()
  const run = (args: string[], input = '') => {
    const { stdout, stderr, status } = spawnSync(process.execPath, [fileURLToPath(new URL('../src/rules.ts', import.meta.url)), '--app', w.appId, ...args],
      { env: { ...process.env, DATABASE_URL: url.href }, encoding: 'utf8', input })
    return { stdout, stderr, status }
  }
  const first = run([])
  assert.deepEqual([first.stdout, first.stderr], [formatRules(parseRules(yaml)), 'version 1\n'])
  assert.equal(JSON.parse(run(['--preview'], longer).stdout).moved.installs, 3)
  assert.equal(run(['--activate'], longer).stdout, 'Version 2 is in force, for past installs too. Before it was version 1.\n')
  assert.deepEqual(parseRules(run([]).stdout), parseRules(longer))
  assert.deepEqual(parseRules(run(['--version', '1']).stdout), parseRules(yaml))
  for (const [args, message] of [[['--activate', '--preview'], /usage/], [['--version', '9'], /no such app or version/], [['--activate'], /rules must be a map/]] as const) {
    const { status, stderr } = run([...args])
    assert.notEqual(status, 0)
    assert.match(stderr, message)
  }
})
