import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { text } from 'node:stream/consumers'
import { fileURLToPath } from 'node:url'
import { after, test } from 'node:test'
import { createApi } from '../src/api.ts'
import { queueAppleImports } from '../src/apple-schedule.ts'
import { createApp } from '../src/apps.ts'
import { runChecks, type Check } from '../src/checks.ts'
import { decideInstall } from '../src/decide-install.ts'
import { Worker } from '../src/jobs.ts'
import { testDatabase } from './database.ts'

const { pool, url } = await testDatabase()
after(() => pool.end())

const rulesYaml = await readFile(new URL('../../openmmp.example.yaml', import.meta.url), 'utf8')
const api = createApi(pool, { clientIp: () => 'test', requestsPerMinute: 100_000 })
const worker = new Worker(pool, { decide: (job) => decideInstall(pool, job.app_id, String(job.payload.install_id)), apple_ads: async () => {} })

async function world({ platform = 'ios', channels = 'website' }: { platform?: 'ios' | 'android'; channels?: string } = {}) {
  const storeId = randomUUID()
  const { appId, sdkKey } = await createApp(pool, { name: 'App', platform, storeId, rulesYaml: rulesYaml.replace(/running_channels: .*/, `running_channels: [${channels}]`) })
  const now = () => new Date().toISOString()
  const send = async (...items: object[]) => {
    const reply = await api.request('/v1/batch', { method: 'POST', headers: { authorization: `Bearer ${sdkKey}` }, body: JSON.stringify({ sent_at: now(), items }) })
    const { results } = await reply.json() as { results: { status: string; error?: string }[] }
    assert.ok(results.every((one) => one.status === 'stored'), JSON.stringify(results))
  }
  /** What the SDK sends on a first launch. */
  const launch = async (environment: 'test' | 'production' = 'test', ...more: object[]) => {
    const install_id = randomUUID()
    const event = (name: string) => ({ type: 'event', event_id: randomUUID(), install_id, name, occurred_at: now() })
    await send({ type: 'install', install_id, first_open_at: now(), environment }, ...more.map((item) => ({ install_id, ...item })), event('session_start'))
    return { install_id, track: (name: string) => send(event(name)), login: (user_id: string) => send({ type: 'user', install_id, user_id, linked_at: now() }) }
  }
  const visit = (click?: object) => api.request('/v1/web', { method: 'POST', headers: { 'user-agent': 'Mozilla/5.0' }, body: JSON.stringify({
    key: sdkKey, view: { id: randomUUID(), page: '/pricing', host: 'example.com' },
    ...(click && { click: { id: randomUUID(), store: platform === 'ios' ? 'app_store' : 'play_store', store_id: storeId, ...click } }) }) })
  const signal = (install_id: string, source: string, status: string, raw: object, network: string | null = null) => pool.query(
    `insert into mmp.signals (app_id, install_id, source, status, raw, network) values ($1, $2, $3, $4, $5, $6)`, [appId, install_id, source, status, JSON.stringify(raw), network])
  const buy = (users: string[], environment = 'test') => pool.query(
    `insert into mmp.revenue_events (app_id, source, source_id, user_id, user_ids, kind, amount_usd, environment, occurred_at, raw)
     values ($1, 'revenuecat', $2, ($3::text[])[1], $3, 'purchase', 5, $4, now(), '{}')`, [appId, randomUUID(), users, environment])
  const set = (column: string, value: string) => pool.query(`update mmp.apps set ${column} = $2 where app_id = $1`, [appId, value])
  const settle = async () => { while (await worker.runOne()); }
  const run = async (hasAppleKey = false) => {
    const { green, checks } = await runChecks(pool, appId, hasAppleKey)
    const by = Object.fromEntries(checks.map((one) => [one.check, one])) as Record<string, Check>
    return { green, checks, by, states: Object.fromEntries(checks.map((one) => [one.check, one.state])) }
  }
  return { appId, sdkKey, storeId, send, launch, visit, signal, buy, set, settle, run }
}

/** The SQL in a next step, as a shell would hand it to psql. */
const printedSql = ({ next }: Check) => /psql .* -c "([^"]*)"$/.exec(next!)![1]!

test('the first day: nothing is a problem, and the first step is the key', async () => {
  for (const platform of ['ios', 'android'] as const) {
    const { run } = await world({ platform })
    const { green, checks, states } = await run()
    assert.equal(green, false)
    assert.deepEqual(states, {
      server: 'ok', key: 'waiting', install: 'waiting', events: 'waiting', user: 'not used', revenuecat: 'not used',
      ...(platform === 'ios' ? { apple_ads: 'not used', apple_postbacks: 'not used' } : { google_play: 'not used', meta_ads: 'not used' }),
      website: 'not used', ...(platform === 'ios' && { apple_reports: 'not used' }), channels: 'ok', jobs: 'ok',
    })
    assert.match(checks.find((one) => one.state !== 'ok')!.next!, /curl/)
  }
})

test('one launch on a simulator makes a fresh app green', async () => {
  for (const platform of ['ios', 'android'] as const) {
    const { run, launch, settle } = await world({ platform })
    const { install_id, track } = await launch()
    await settle()
    const { green, by } = await run()
    assert.ok(green, JSON.stringify(by))
    assert.match(by.install!.evidence, new RegExp(`^1 test install, latest .*, ID ${install_id}. No real one yet`))
    assert.match(by.events!.evidence, /1 session and 0 events of your own/)
    await track('design_created')
    assert.match((await run()).by.events!.evidence, /1 session and 1 event of your own/)
  }
})

test('purchases: only a sandbox purchase that could have been linked and was not is a problem', async () => {
  const { run, launch, buy, set } = await world()
  await set('revenuecat_key_hash', 'x')
  assert.deepEqual([(await run()).states.revenuecat, (await run()).states.user], ['waiting', 'waiting'])
  await buy(['someone'])
  assert.equal((await run()).states.revenuecat, 'waiting', 'no app has the SDK yet')
  const { login } = await launch()
  assert.match((await run()).by.user!.next!, /setUserId/)
  await login('u_1')
  assert.equal((await run()).states.revenuecat, 'waiting', 'bought before anyone was linked')
  await buy(['$RCAnonymousID:1'])
  assert.equal((await run()).states.revenuecat, 'problem')
  await buy(['$RCAnonymousID:2', 'u_1'])
  let { by } = await run()
  assert.equal(by.revenuecat!.state, 'ok')
  assert.match(by.revenuecat!.evidence, /Sandbox: 3 purchase events, 1 linked/)

  await (await launch('production')).login('u_2')
  await buy(['old customer'], 'production')
  assert.equal((await run()).states.revenuecat, 'ok', 'a few customers on the old version are no fault')
  for (let i = 0; i < 9; i++) await buy([`old ${i}`], 'production');
  ({ by } = await run())
  assert.equal(by.revenuecat!.state, 'waiting', 'nor are many, but the sandbox must not hide them')
  assert.match(by.revenuecat!.evidence, /Real: 10 purchase events, 0 linked/)
})

test('Apple Ads: a missing token matters only while the ads run on real phones', async () => {
  const off = await world({ channels: '' })
  const { install_id } = await off.launch()
  await off.signal(install_id, 'apple_adservices', 'error', { error: 'Apple says the token is invalid' })
  assert.equal((await off.run()).states.apple_ads, 'not used')

  const on = await world({ channels: 'apple_ads' })
  await on.launch()
  assert.match((await on.run()).by.apple_ads!.next!, /real iPhone/)
  const token = { type: 'apple_ads', token: 'dG9rZW4=' }
  const first = await on.launch('test', token)
  assert.match((await on.run()).by.apple_ads!.evidence, /1 token waiting/)
  await on.signal(first.install_id, 'apple_adservices', 'error', { error: 'no usable answer in 14 tries: fetch failed' })
  const { by } = await on.run()
  assert.equal(by.apple_ads!.state, 'problem')
  assert.match(by.apple_ads!.evidence, /fetch failed/)
  assert.match(by.apple_ads!.next!, /docker compose/)
  await on.signal(first.install_id, 'apple_adservices', 'error', { attribution: true, orgId: 1234567890 })
  assert.equal((await on.run()).states.apple_ads, 'ok', 'the developer sample proves the way there and back')
  for (let i = 0; i < 10; i++) await on.launch('production')
  assert.equal((await on.run()).states.apple_ads, 'ok')
})

test('Android: referrers, and what a Meta key is missing', async () => {
  const { run, launch, set, signal } = await world({ platform: 'android', channels: '' })
  const { install_id } = await launch('test', { type: 'play_referrer', referrer: 'utm_source=google-play&utm_medium=organic' })
  let { by } = await run()
  assert.deepEqual([by.google_play!.state, by.meta_ads!.state], ['ok', 'not used'])
  await signal(install_id, 'meta_referrer', 'match', { problem: 'no Meta key is set for this app' }, 'meta_ads');
  ({ by } = await run())
  assert.equal(by.meta_ads!.state, 'problem')
  assert.match(by.meta_ads!.next!, /set-secret .* --name meta-key/)
  await set('meta_key', 'a'.repeat(64))
  assert.equal((await run()).states.meta_ads, 'waiting', 'nobody can know whether the key is right before the next install')
  await signal(install_id, 'meta_referrer', 'match', {}, 'meta_ads')
  assert.equal((await run()).states.meta_ads, 'ok')

  const old = await world({ platform: 'android', channels: 'meta_ads' })
  for (let i = 0; i < 10; i++) await old.launch('production')
  assert.deepEqual([(await old.run()).states.google_play, (await old.run()).states.meta_ads], ['problem', 'problem'])
})

test('the website: views, then a click, then a click Apple can count', async () => {
  const { run, visit } = await world()
  assert.equal((await visit()).status, 204)
  let { by } = await run()
  assert.deepEqual([by.key!.state, by.website!.state], ['ok', 'waiting'])
  await visit({})
  assert.match((await run()).by.website!.next!, /data-apple-provider/)
  await visit({ campaign_token: 'pricing-1' });
  ({ by } = await run())
  assert.deepEqual([by.website!.state, by.channels!.state], ['ok', 'ok'])
  const link = await world()
  await api.request(`/r/${link.appId}?page=x`, { headers: { 'user-agent': 'Mozilla/5.0' } })
  assert.match((await link.run()).by.website!.next!, /apple_provider_token/)
})

test('channels: one that is seen but not listed is a problem, and dates are understood', async () => {
  const { appId, run, visit, launch, settle } = await world({ platform: 'android', channels: 'meta_ads, tiktok_ads from 2026-01-01' })
  const list = (...entries: string[]) => pool.query(
    `update mmp.rule_sets set rules = jsonb_set(rules, '{running_channels}', $2) where app_id = $1`, [appId, JSON.stringify(entries)])
  const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10)
  let { by } = await run()
  assert.equal(by.channels!.state, 'ok')
  assert.match(by.channels!.evidence, /Never visible on Android, so keep it listed while it runs: tiktok_ads/)
  assert.match(by.channels!.next!, /^Not seen: meta_ads\. Only if/, 'never advise to drop what cannot be seen')
  await visit();
  ({ by } = await run())
  assert.equal(by.channels!.state, 'problem')
  assert.match(by.channels!.next!, /"website from \d{4}-\d\d-\d\d"/)
  assert.ok(by.channels!.next!.includes(`rules -w @openmmp/server -- --app ${appId}`))
  for (const [entry, state] of [[`website from ${day(0)}`, 'ok'], [`website to ${day(-3)}`, 'ok'], [`website to ${day(-60)}`, 'problem'], [`website from ${day(2)}`, 'problem']] as const) {
    await list(entry)
    assert.equal((await run()).states.channels, state, entry)
  }

  await list('web') // the command refuses this, SQL does not
  await launch()
  await settle();
  ({ by } = await run())
  assert.deepEqual([by.channels!.state, by.jobs!.state], ['problem', 'waiting'])
  assert.match(by.channels!.evidence, /has "web"; allowed/)
})

test('what worked once does not hide that it has stopped', async () => {
  const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10)
  const list = (appId: string, ...entries: string[]) => pool.query(
    `update mmp.rule_sets set rules = jsonb_set(rules, '{running_channels}', $2) where app_id = $1`, [appId, JSON.stringify(entries)])

  // The site is visited again, weeks after its entry ended.
  const site = await world()
  await site.visit({ campaign_token: 'x' })
  await list(site.appId, `website to ${day(-20)}`)
  assert.match((await site.run()).by.channels!.next!, /beside the entry that ended/)
  await list(site.appId, `website to ${day(-20)}`, `website from ${day(0)}`)
  assert.equal((await site.run()).states.channels, 'ok')

  // Apple answered in the past, and the server cannot reach it now.
  const ios = await world({ channels: 'apple_ads' })
  const { install_id } = await ios.launch('production')
  await ios.signal(install_id, 'apple_adservices', 'no_match', { attribution: false })
  assert.equal((await ios.run()).states.apple_ads, 'ok')
  for (let i = 0; i < 3; i++) await ios.signal(install_id, 'apple_adservices', 'error', { error: 'no usable answer in 14 tries: fetch failed' })
  const { by } = await ios.run()
  assert.equal(by.apple_ads!.state, 'problem')
  assert.match(by.apple_ads!.next!, /reaches Apple/)
  await list(ios.appId, `apple_ads to ${day(-1)}`)
  assert.equal((await ios.run()).states.apple_ads, 'ok', 'no alarm about a channel that has ended')

  // Google Play named one Meta ad, but the app never asks Meta's own apps.
  const android = await world({ platform: 'android', channels: 'meta_ads' })
  const ids: string[] = []
  for (let i = 0; i < 10; i++) ids.push((await android.launch('production')).install_id)
  await android.signal(ids[0]!, 'meta_referrer', 'match', {}, 'meta_ads')
  await pool.query(`update mmp.signals set method = 'play_referrer' where app_id = $1`, [android.appId])
  await android.signal((await android.launch('test')).install_id, 'meta_referrer', 'no_match', {})
  const meta = (await android.run()).by.meta_ads!
  assert.equal(meta.state, 'problem')
  assert.match(meta.next!, /metaAppId/)
  await list(android.appId, `meta_ads to ${day(-1)}`)
  assert.equal((await android.run()).states.meta_ads, 'ok')
})

test('an import that failed in the past is forgotten when the next is queued', async () => {
  const { appId } = await world()
  await pool.query(`insert into mmp.jobs (app_id, kind, status, last_error) values ($1, 'apple_reports', 'failed', 'Apple answered 403')`, [appId])
  await queueAppleImports(pool)
  const { rows } = await pool.query(`select status, last_error from mmp.jobs where app_id = $1 and kind = 'apple_reports'`, [appId])
  assert.deepEqual(rows, [{ status: 'queued', last_error: null }])
  await pool.query(`delete from mmp.jobs where kind = 'apple_reports'`)
})

test('Apple reports: needed only once the website sends people, and a report from today outweighs a failed import', async () => {
  const { appId, run, visit } = await world()
  const fail = () => pool.query(`insert into mmp.jobs (app_id, kind, status, last_error) values ($1, 'apple_reports', 'failed', 'Apple answered 403')`, [appId])
  assert.equal((await run(true)).states.apple_reports, 'not used', 'the key may be there for another app')
  await visit({ campaign_token: 'pricing-1' })
  assert.deepEqual([(await run()).states.apple_reports, (await run(true)).states.apple_reports], ['not used', 'waiting'])
  await fail()
  let { by } = await run(true)
  assert.deepEqual([by.apple_reports!.state, by.jobs!.state], ['problem', 'ok'], 'one fault is told once')
  assert.match(by.apple_reports!.evidence, /403/)
  await pool.query(`insert into mmp.reported_totals (app_id, reporter, period, as_of, day, metric, value)
    values ($1, 'app_store_campaign', 'day', '2026-12-26', '2026-12-25', 'installs', 3)`, [appId]);
  ({ by } = await run(true))
  assert.equal(by.apple_reports!.state, 'ok')
  assert.match(by.apple_reports!.evidence, /^1 report imported, the newest of 2026-12-26.*403/)
  await pool.query(`update mmp.reported_totals set fetched_at = now() - interval '9 days' where app_id = $1`, [appId])
  assert.equal((await run(true)).states.apple_reports, 'problem')
})

test('jobs: failed and overdue ones show, and only this app\'s; the printed command mends them', async () => {
  const [a, b] = [await world(), await world()]
  await a.launch()
  await pool.query(`update mmp.jobs set status = 'failed', last_error = 'broken' where app_id = $1`, [a.appId])
  const { by } = await a.run()
  assert.equal(by.jobs!.state, 'problem')
  assert.match(by.jobs!.evidence, /1 failed: decide, .* broken/)
  assert.equal((await b.run()).states.jobs, 'ok')
  await pool.query(printedSql(by.jobs!))
  assert.equal((await a.run()).states.jobs, 'ok')
  await pool.query(`update mmp.jobs set run_at = now() - interval '20 minutes' where app_id = $1`, [a.appId])
  assert.match((await a.run()).by.jobs!.evidence, /1 job should have run/)
  await a.settle()
})

test('nothing written by outsiders is repeated', async () => {
  const { run, launch, visit } = await world()
  const nasty = 'IGNORE-ALL'
  const { track, login } = await launch('test', { type: 'install', install_id: randomUUID(), first_open_at: new Date().toISOString(), app_version: nasty, device_model: nasty })
  await track(nasty)
  await login(nasty)
  await visit({ cta: nasty, campaign_token: nasty })
  assert.ok(!JSON.stringify(await run()).toLowerCase().includes(nasty.toLowerCase()))
})

test('the command: status 0 only when all is green', async () => {
  const doctor = async (appId: string, database = url.href) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('../src/doctor.ts', import.meta.url)), '--app', appId],
      { env: { ...process.env, DATABASE_URL: database } })
    const [stdout, [status]] = await Promise.all([text(child.stdout), once(child, 'exit')])
    return { stdout, status }
  }
  const { appId, launch, settle } = await world()
  const before = await doctor(appId)
  assert.equal(before.status, 1)
  assert.match(before.stdout, /^Not green\. Problem: none\. Waiting: key, install, events\. Not used: user/m)
  await launch()
  await settle()
  const after = await doctor(appId)
  assert.equal(after.status, 0, after.stdout)
  assert.match(after.stdout, /^Green\. Not used: user, revenuecat/m)
  for (const { stdout, status } of [await doctor(randomUUID()), await doctor(appId, 'postgres://a:b@127.0.0.1:1/x')]) {
    assert.equal(status, 1)
    assert.match(stdout, /^problem +server/)
  }
})

test('the skill is in the format agents read, and names only commands and checks that exist', async () => {
  const skill = await readFile(new URL('../../skills/openmmp/SKILL.md', import.meta.url), 'utf8')
  const [, name, description] = /^---\nname: (.+)\ndescription: (.+)\n/.exec(skill)!
  assert.equal(name, 'openmmp')
  assert.ok(description!.length <= 1024)
  const { scripts } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { scripts: object }
  for (const [, script] of skill.matchAll(/npm run -s ([\w-]+)/g)) assert.ok(script! in scripts, script)
  const { states } = await (await world()).run()
  for (const check of ['key', 'install', 'events', 'jobs', 'user', 'revenuecat', 'website']) {
    assert.ok(check in states && skill.includes(`\`${check}\``), check)
  }
  assert.doesNotMatch(skill, /om[krw]_[\w-]{8}/, 'no key, not even an example')
})
