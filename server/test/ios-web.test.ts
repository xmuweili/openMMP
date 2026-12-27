import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { after, test } from 'node:test'
import { createApi } from '../src/api.ts'
import { createApp } from '../src/apps.ts'
import { runChecks } from '../src/checks.ts'
import { decideInstall } from '../src/decide-install.ts'
import { Worker } from '../src/jobs.ts'
import { queryAsReader } from '../src/readers.ts'
import { report, reportInput } from '../src/reports.ts'
import { testDatabase } from './database.ts'

const { pool } = await testDatabase()
after(() => pool.end())

const rulesYaml = await readFile(new URL('../../openmmp.example.yaml', import.meta.url), 'utf8')
const api = createApi(pool, { clientIp: () => 'test', requestsPerMinute: 100_000 })
const worker = new Worker(pool, { decide: (job) => decideInstall(pool, job.app_id, String(job.payload.install_id)) })
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString()

interface Receipt {
  outcome: string; winner: Record<string, unknown> | null
  considered: { source: string; verdict: string; reason: string }[]; unanswered: { channel: string }[]
}

async function world(platform: 'ios' | 'android' = 'ios', running = 'website') {
  const storeId = randomUUID()
  const { appId, sdkKey } = await createApp(pool, { name: 'App', platform, storeId, rulesYaml: rulesYaml.replace('[website]', `[${running}]`), appleProviderToken: '99' })
  const headers = { authorization: `Bearer ${sdkKey}` }
  const send = async (...items: object[]) => {
    const response = await api.request('/v1/batch', { method: 'POST', headers, body: JSON.stringify({ sent_at: new Date(), items }) })
    return ((await response.json()) as { results: { status: string; error?: string }[] }).results.map((one) => one.error ?? one.status)
  }
  /** A tap on the store link, so many days ago. */
  const click = async (page: string, days = 0, user_id?: string) => {
    const id = randomUUID()
    const response = await api.request('/v1/web', { method: 'POST', headers: { 'user-agent': 'Mozilla/5.0' }, body: JSON.stringify({
      key: sdkKey, view: { id: randomUUID(), page, version: 'b', host: 'example.com' },
      click: { id, store: platform === 'ios' ? 'app_store' : 'play_store', store_id: storeId, user_id } }) })
    assert.equal(response.status, 204)
    await pool.query('update mmp.web_clicks set clicked_at = $2 where click_id = $1', [id, ago(days)])
    return id
  }
  const open = async (days = 0, { environment = 'production', installed }: { environment?: string; installed?: number } = {}) => {
    const install_id = randomUUID()
    assert.deepEqual(await send({ type: 'install', install_id, first_open_at: ago(days), environment, installed_at: installed && ago(installed) }), ['stored'])
    return install_id
  }
  const paste = (install_id: string, click_id: string) => send({ type: 'paste', install_id, click_id })
  const login = (install_id: string, user_id: string) => send({ type: 'user', install_id, user_id, linked_at: new Date() })
  /** What the owner sees, and what the phone is told. */
  const receipt = async (id: string) => {
    while (await worker.runOne());
    return (await pool.query<{ receipt: Receipt }>('select receipt from mmp.attributions where app_id = $1 and install_id = $2', [appId, id])).rows[0]!.receipt
  }
  const told = async (id: string) => (await (await api.request(`/v1/installs/${id}/attribution`, { headers })).json()) as Receipt
  const won = async (id: string) => {
    const { outcome, winner } = await receipt(id)
    return winner ? `${winner.method} ${winner.campaign}` : outcome
  }
  const forget = (id: string) => api.request(`/v1/installs/${id}`, { method: 'DELETE', headers })
  const website = async () => (await runChecks(pool, appId)).checks.find((one) => one.check === 'website')!
  return { appId, send, click, open, paste, login, receipt, told, won, forget, website }
}

test('a click pasted into the app gives the install its page, with a receipt', async () => {
  const { appId, click, open, paste, receipt, told } = await world()
  const id = await open()
  assert.equal((await receipt(id)).outcome, 'unknown')
  assert.deepEqual(await paste(id, (await click('/pricing', 2)).toUpperCase()), ['stored'])
  const { outcome, winner, considered } = await receipt(id)
  assert.equal(outcome, 'attributed')
  assert.deepEqual(winner, { source: 'web_click', method: 'paste', network: 'website', campaign_id: null, campaign: '/pricing (b)', engagement: 'click' })
  assert.match(considered[0]!.reason, /^click 2 days before install, window is 7 days$/)
  assert.equal((await told(id)).winner!.campaign, '/pricing (b)')
  assert.deepEqual(await paste(id, await click('/other')), ['duplicate'])

  const { rows, notes } = await report(pool, appId, reportInput.parse({ by: 'version' }))
  assert.deepEqual(rows.filter((row) => row.new_installs).map((row) => [row.page, row.page_version, row.new_installs]), [['/pricing', 'b', 1]])
  assert.ok(notes.some((note) => note.includes('pasted the link in the app or signed in')))
  const { rows: sources } = await report(pool, appId, reportInput.parse({ by: 'source' }))
  assert.equal(sources.find((row) => row.new_installs)!.page_source, 'direct')
})

test('a pasted click that is old, unknown or of another app credits nobody', async () => {
  const { click, open, paste, receipt } = await world()
  const old = await open()
  await paste(old, await click('/old', 8))
  assert.deepEqual([(await receipt(old)).outcome, (await receipt(old)).considered[0]!.verdict], ['unknown', 'rejected'])

  // Something brought them, so never organic, even where nothing is said to be running.
  const other = await world('ios', '')
  const id = await other.open()
  assert.equal((await other.receipt(id)).outcome, 'organic')
  assert.deepEqual(await other.paste(id, await click('/theirs')), ['stored'])
  assert.deepEqual([(await other.receipt(id)).outcome, (await other.receipt(id)).considered[0]!.verdict], ['unknown', 'undetermined'])

  const android = await world('android')
  assert.deepEqual(await android.paste(await android.open(), randomUUID()), ['type: paste is only for ios apps'])
})

test('a visitor who signs in on both sides is matched, however late the app says who it is', async () => {
  const { click, open, login, won } = await world()
  await click('/first', 9, 'u_1')
  await click('/pricing', 6, 'u_1')
  await click('/someone-else', 5.5, 'u_2')
  await click('/after-the-install', 1, 'u_1')
  const id = await open(5)
  assert.equal(await won(id), 'unknown')
  assert.deepEqual(await login(id, 'u_1'), ['stored'])
  assert.equal(await won(id), 'account /pricing (b)', 'the last click before the first open')
  assert.deepEqual(await login(id, 'u_1'), ['duplicate'])
})

test('the window runs from the click to the first open, not to the sign-in', async () => {
  const { click, open, login, receipt } = await world()
  await click('/pricing', 20, 'u_1')
  const id = await open(5)
  await login(id, 'u_1')
  const { outcome, considered } = await receipt(id)
  assert.deepEqual([outcome, considered[0]!.reason], ['unknown', 'click 15 days before install, window is 7 days'])
})

test('an anonymous ID first and the real one later still finds the click', async () => {
  const { click, open, login, won } = await world()
  await click('/pricing', 1, 'u_1')
  const id = await open()
  await login(id, '$RCAnonymousID:1')
  assert.equal(await won(id), 'unknown')
  await login(id, 'u_1')
  assert.equal(await won(id), 'account /pricing (b)')
})

test('someone who already had the app is not brought by the click, on this phone or a second one', async () => {
  const { click, open, login, won } = await world()
  const first = await open(10)
  await login(first, 'u_1')
  await click('/pricing', 1, 'u_1')
  const second = await open()
  await login(second, 'u_1')
  assert.deepEqual([await won(first), await won(second)], ['unknown', 'unknown'])

  // On the phone for a year, and now updated to a version with the SDK.
  await click('/pricing', 1, 'u_2')
  const updated = await open(0, { installed: 365 })
  await login(updated, 'u_2')
  assert.equal(await won(updated), 'unknown')
})

test('on Android a user ID is neither kept nor matched, so an old tap cannot rule the website out', async () => {
  const { appId, click, open, login, won } = await world('android')
  await click('/pricing', 20, 'u_1')
  assert.equal((await pool.query('select from mmp.web_click_users where app_id = $1', [appId])).rowCount, 0)
  const id = await open()
  await login(id, 'u_1')
  assert.equal(await won(id), 'unknown')
})

test('two phones after one click count once, and a test build does not take the place of a real install', async () => {
  const { click, open, login, won } = await world()
  await click('/pricing', 3, 'u_1')
  const [tried, phone, tablet] = [await open(2, { environment: 'test' }), await open(1), await open(0)]
  for (const id of [tried, phone, tablet]) await login(id, 'u_1')
  assert.deepEqual([await won(phone), await won(tablet)], ['account /pricing (b)', 'unknown'])
})

test('one tap counts once, also when the later phone signs in first', async () => {
  const { click, open, login, won } = await world()
  await click('/pricing', 3, 'u_1')
  const [phone, tablet] = [await open(1), await open(0)]
  await login(tablet, 'u_1')
  assert.equal(await won(tablet), 'account /pricing (b)', 'as far as anyone knows by then')
  await login(phone, 'u_1')
  assert.deepEqual([await won(phone), await won(tablet)], ['account /pricing (b)', 'unknown'])
})

test('nobody learns what another user did by claiming their ID with the public key', async () => {
  const { click, open, login, paste, receipt, told } = await world()
  await click('/secret-page', 1, 'victim')
  const [id, stranger] = [await open(), await open()]
  await login(id, 'victim')
  await login(stranger, 'nobody')
  assert.equal((await receipt(id)).winner!.campaign, '/secret-page (b)', 'the owner sees it')
  assert.equal((await told(id)).outcome, 'unknown')
  assert.deepEqual(await told(id), await told(stranger), 'the same answer as when there is nothing')

  await paste(id, await click('/pasted', 2))
  await receipt(id)
  assert.equal((await told(id)).winner!.campaign, '/pasted (b)', 'other evidence is still told')

  // Signals share one row of numbers, so those would show that something was left out.
  const [one, other] = [await open(), await open()]
  const unknownClick = randomUUID()
  await paste(one, unknownClick)
  await login(one, 'victim')
  await paste(other, unknownClick)
  assert.deepEqual(await told(one), await told(other))
  assert.doesNotMatch(JSON.stringify(await told(one)), /signal_id/)
})

test('user IDs of visitors are out of reach for assistants, and go when asked or after 90 days', async () => {
  const { appId, click, open, login, forget } = await world()
  const kept = async () => (await pool.query('select user_id from mmp.web_click_users where app_id = $1 order by 1', [appId])).rows.map((row) => row.user_id)
  const old = await click('/pricing', 0, 'long ago')
  assert.deepEqual(await kept(), ['long ago'])
  await pool.query(`update mmp.web_click_users set stored_at = now() - interval '91 days' where click_id = $1`, [old])
  await click('/pricing')
  assert.deepEqual(await kept(), [], 'also when the site has stopped sending user IDs')
  await click('/pricing', 0, 'u_1')
  await click('/pricing', 0, 'u_2')
  assert.deepEqual(await kept(), ['u_1', 'u_2'])
  await assert.rejects(queryAsReader(pool, appId, 'select * from mmp.web_click_users'), /permission denied/)
  await assert.rejects(queryAsReader(pool, appId, 'select user_id from mmp.web_clicks'), /does not exist/)

  const id = await open()
  await login(id, 'u_1')
  await forget(id)
  assert.deepEqual(await kept(), ['u_2'])
  assert.equal((await pool.query('select from mmp.web_clicks where app_id = $1', [appId])).rowCount, 4, 'the clicks stay, without a person')
})

test('doctor tells pasted links that lead nowhere from ones that work', async () => {
  const { appId, click, open, paste, login, website } = await world()
  const tap = async (user?: string) => {
    const id = await click('/pricing', 0, user)
    await pool.query(`update mmp.web_clicks set campaign_token = 'x' where app_id = $1`, [appId])
    return id
  }
  const id = await open(0, { environment: 'test' })
  await paste(await open(0, { environment: 'test' }), randomUUID())
  assert.equal((await website()).state, 'problem', 'also when the website itself was never seen')
  await tap('u_1')
  assert.match((await website()).evidence, /1 store click \(1 by signed-in visitors\)/)
  assert.equal((await website()).state, 'problem')
  await paste(id, await tap())
  await login(id, 'u_1')
  const { state, evidence, next } = await website()
  assert.deepEqual([state, next], ['ok', null])
  assert.match(evidence, /Newest test installs: 1 recognised by a pasted link and 1 by a user ID\.$/)
})
