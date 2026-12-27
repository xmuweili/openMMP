import assert from 'node:assert/strict'
import { generateKeyPairSync, randomUUID, verify } from 'node:crypto'
import { after, test } from 'node:test'
import { gzipSync } from 'node:zlib'
import pg from 'pg'
import { AppleAnalytics, importCampaignTotals, parseTable } from '../src/apple-analytics.ts'
import { appleFromEnv, appleImportJob, queueAppleImports } from '../src/apple-schedule.ts'
import { withApp } from '../src/db.ts'
import { Worker } from '../src/jobs.ts'
import { createReader } from '../src/readers.ts'
import { campaignToken } from '../src/web.ts'
import { insertApp, testDatabase } from './database.ts'

const { url, pool } = await testDatabase()
after(() => pool.end())

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
const key = { keyId: 'KEY', issuerId: 'ISSUER', privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() }

type Instance = { report: 'downloads' | 'purchases' | 'exact-installs' | 'exact-sales'; granularity: string; processingDate: string; files: string[] }
/** Answers like Apple's API, one instance per page to exercise paging. */
function fakeApple(instances: Instance[]) {
  const requests: string[] = []
  const API = 'https://api.appstoreconnect.apple.com'
  const fetcher = (async (input: string | URL, init?: RequestInit) => {
    const to = new URL(input)
    requests.push(`${init?.method ?? 'GET'} ${to.pathname}`)
    const authorization = (init?.headers as Record<string, string> | undefined)?.authorization
    if (to.origin === 'https://files.example') {
      assert.equal(authorization, undefined, 'the key must not reach the file host')
      const [, i, n] = to.pathname.split('/')
      return new Response(gzipSync(instances[Number(i)]!.files[Number(n)]!))
    }
    assert.equal(to.origin, API)
    const [head, body, signature] = authorization!.replace('Bearer ', '').split('.') as [string, string, string]
    assert.ok(verify('sha256', Buffer.from(`${head}.${body}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')))
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString())
    assert.ok(claims.exp - claims.iat <= 20 * 60)

    if (init?.method === 'POST') return Response.json({ data: { id: 'new-request' } }, { status: 201 })
    if (to.pathname.endsWith('/analyticsReportRequests')) {
      return Response.json({ data: [{ id: 'stopped', attributes: { stoppedDueToInactivity: true } }, { id: 'live', attributes: { stoppedDueToInactivity: false } }] })
    }
    if (to.pathname.endsWith('/reports')) {
      return Response.json({ data: Object.entries({ 'App Downloads Standard': 'exact-installs', 'App Downloads Detailed': 'downloads',
        'App Store Purchases Standard': 'exact-sales', 'App Store Purchases Detailed': 'purchases' }).map(([name, id]) => ({ id, attributes: { name } })) })
    }
    if (to.pathname.endsWith('/instances')) {
      const mine = instances.map((instance, i) => ({ instance, i })).filter(({ instance }) => to.pathname.includes(instance.report))
      const at = Number(to.searchParams.get('cursor') ?? 0)
      const next = mine[at + 1] && `${API}${to.pathname}?cursor=${at + 1}`
      return Response.json({ data: mine.slice(at, at + 1).map(({ instance, i }) => ({ id: `i${i}`, attributes: instance })), links: { next } })
    }
    const i = Number(/analyticsReportInstances\/i(\d+)\/segments/.exec(to.pathname)![1])
    return Response.json({ data: instances[i]!.files.map((_, n) => ({ id: `s${n}`, attributes: { url: `https://files.example/${i}/${n}` } })) })
  }) as typeof fetch
  return { apple: new AppleAnalytics(key, fetcher), requests }
}

const downloads = (...rows: [string, string, string, number][]) =>
  ['Date\tDownload Type\tCampaign\tCounts', ...rows.map((row) => row.join('\t'))].join('\n') + '\n'
const purchases = (...rows: [string, string, number, number, number][]) =>
  ['Campaign\tDate\tPurchases\tSales in USD\tProceeds in USD\tPaying Users', ...rows.map(([day, ...rest]) => [rest[0], day, ...rest.slice(1), 5].join('\t'))].join('\n')

const token = campaignToken('/blog', 'b')
const hidden = campaignToken('/blog', 'a')
async function appWithClicks() {
  const appId = await insertApp(pool)
  await withApp(pool, appId, async (db) => {
    for (const [campaign, version] of [[token, 'b'], [hidden, 'a']]) {
      await db.query(`insert into mmp.web_campaigns (app_id, token, page, page_version) values ($1, $2, '/blog', $3)`, [appId, campaign, version])
      await db.query(`insert into mmp.web_clicks (app_id, click_id, page, page_version, store, campaign_token, clicked_at)
        values ($1, $2, '/blog', $3, 'app_store', $4, '2026-11-15T12:00Z')`, [appId, randomUUID(), version, campaign])
    }
  })
  return appId
}
const totals = (appId: string, period: string) => withApp(pool, appId, async (db) => (await db.query(
  `select day::text, page, page_version, clicks::int, installs::float8, revenue_usd::float8, proceeds_usd::float8
   from mmp.web_page_totals where period = $1 order by day, page_version`, [period])).rows)

test('revenue by page version comes out of Apple\'s reports', async () => {
  const appId = await appWithClicks()
  const { apple, requests } = fakeApple([
    { report: 'downloads', granularity: 'MONTHLY', processingDate: '2026-12-05', files: [
      downloads(['2026-11-01', 'First-time download', token.toUpperCase(), 12], ['2026-11-01', 'Redownload', token, 7], ['2026-11-01', 'Auto-update', token, 500]),
      downloads(['2026-11-01', 'First-time Download', token, 8], ['2026-11-01', 'First-time download', '', 300])] },
    { report: 'purchases', granularity: 'MONTHLY', processingDate: '2026-12-05', files: [
      purchases(['2026-11-01', token, 6, 59.94, 50.95], ['2026-11-01', token, -1, -9.99, -8.49])] },
  ])
  const request = await apple.activeRequest('123')
  assert.equal(request, 'live')
  assert.deepEqual(await importCampaignTotals(pool, appId, apple, request), { imported: 2, missing: [] })
  assert.deepEqual(await totals(appId, 'month'), [
    // Apple said nothing about version a. That is not zero.
    { day: '2026-11-01', page: '/blog', page_version: 'a', clicks: 1, installs: null, revenue_usd: null, proceeds_usd: null },
    { day: '2026-11-01', page: '/blog', page_version: 'b', clicks: 1, installs: 20, revenue_usd: 49.95, proceeds_usd: 42.46 },
  ])
  const before = requests.length
  assert.equal((await importCampaignTotals(pool, appId, apple, request)).imported, 0)
  assert.ok(requests.slice(before).every((path) => !path.includes('segments')), 'nothing is downloaded twice')
})

test('a newer report replaces the older one for the same day, even for campaigns it leaves out', async () => {
  const appId = await appWithClicks()
  const first = { report: 'downloads' as const, granularity: 'DAILY', processingDate: '2026-11-16', files: [
    downloads(['2026-11-15', 'First-time download', token, 6], ['2026-11-15', 'First-time download', hidden, 5], ['2026-11-14', 'First-time download', token, 9])] }
  const second = { ...first, processingDate: '2026-11-17', files: [downloads(['2026-11-15', 'First-time download', token, 8])] }
  // Newest first, to show the order of import does not matter.
  await importCampaignTotals(pool, appId, fakeApple([second, first]).apple, 'live')
  assert.deepEqual((await totals(appId, 'day')).map((row) => [row.day, row.page_version, row.installs]), [
    ['2026-11-14', 'b', 9], ['2026-11-15', 'a', null], ['2026-11-15', 'b', 8]])
})

test("Apple's exact totals are kept apart, by day, and a quiet day is zero", async () => {
  const appId = await appWithClicks()
  const exact = { granularity: 'DAILY', processingDate: '2026-11-17' }
  const { apple } = fakeApple([
    { ...exact, report: 'exact-installs', files: ['Date\tDownload Type\tCounts\n2026-11-16\tFirst-time download\t3\n2026-11-16\tRedownload\t2\n2026-11-16\tAuto-update\t90\n'] },
    { ...exact, report: 'exact-sales', files: ['Date\tPurchases\tSales in USD\tProceeds in USD\n'] },
    { ...exact, report: 'exact-sales', granularity: 'MONTHLY', files: ['not read'] },
  ])
  assert.deepEqual(await importCampaignTotals(pool, appId, apple, 'live'), { imported: 2, missing: [] })
  const { rows } = await pool.query(`select day::text, metric, value::float8 as value from mmp.reported_totals where app_id = $1 and reporter = 'app_store' and metric in ('installs', 'redownloads', 'revenue') order by 1, 2`, [appId])
  assert.deepEqual(rows.map((row) => [row.day, row.metric, row.value]), [
    ['2026-11-15', 'installs', 0], ['2026-11-15', 'redownloads', 0], ['2026-11-15', 'revenue', 0],
    ['2026-11-16', 'installs', 3], ['2026-11-16', 'redownloads', 2], ['2026-11-16', 'revenue', 0]])
  assert.ok((await totals(appId, 'day')).every((row) => row.installs === null), 'the campaign view does not take them in')
  assert.equal((await importCampaignTotals(pool, appId, apple, 'live')).imported, 0, 'an empty report is not fetched again')
})

test('a report that changed shape fails loudly and stores nothing', async () => {
  const appId = await appWithClicks()
  for (const file of ['Date\tDownload Type\tCounts\n2026-11-01\tRedownload\t5', 'Date\tDownload Type\tCampaign\tTotal\n2026-11-01\tRedownload\tx\t5']) {
    const { apple } = fakeApple([{ report: 'downloads', granularity: 'DAILY', processingDate: '2026-11-02', files: [file] }])
    await assert.rejects(importCampaignTotals(pool, appId, apple, 'live'), /Apple may have changed it/)
  }
  assert.equal((await pool.query('select from mmp.reported_totals where app_id = $1', [appId])).rowCount, 0)
})

test('Apple\'s own error is passed on, and links to other hosts are not followed', async () => {
  const refuses = new AppleAnalytics(key, async () => Response.json({ errors: [{ detail: 'Wrong role' }] }, { status: 403 }))
  await assert.rejects(refuses.startReports('123'), /403 .*Wrong role/)
  const strays = new AppleAnalytics(key, async () => Response.json({ data: [], links: { next: 'https://evil.example/' } }))
  await assert.rejects(strays.reports('live'), /evil\.example/)
})

test('tables with quotes, commas and Windows line ends', () => {
  assert.deepEqual(parseTable('﻿Name,Counts\r\n"a ""b"", c",1\r\n\r\n'), [{ name: 'a "b", c', counts: '1' }])
  assert.deepEqual(parseTable('Name\tCounts\na,b\t1'), [{ name: 'a,b', counts: '1' }])
})

test('a reader sees its own page totals and nobody else\'s', async () => {
  const [mine, other] = [await appWithClicks(), await appWithClicks()]
  const login = await createReader(pool, mine)
  const client = new pg.Client({ connectionString: Object.assign(new URL(url), { username: login.user, password: login.password }).href })
  await client.connect()
  try {
    await client.query(`select set_config('mmp.app_id', $1, false)`, [other])
    for (const relation of ['web_page_totals', 'web_campaigns']) {
      const { rows } = await client.query(`select distinct app_id from mmp.${relation}`)
      assert.deepEqual(rows, [{ app_id: mine }], relation)
    }
  } finally {
    await client.end()
  }
})

test('the server queues one import per iOS app and runs it', async () => {
  const appId = await appWithClicks()
  await queueAppleImports(pool)
  await queueAppleImports(pool)
  const jobs = async () => (await pool.query(`select from mmp.jobs where app_id = $1`, [appId])).rowCount
  assert.equal(await jobs(), 1)
  const { apple } = fakeApple([{ report: 'downloads', granularity: 'MONTHLY', processingDate: '2026-12-05', files: [
    downloads(['2026-11-01', 'First-time download', token, 12])] }])
  const worker = new Worker(pool, { apple_reports: appleImportJob(pool, apple) })
  while (await worker.runOne());
  assert.equal(await jobs(), 0)
  assert.equal((await totals(appId, 'month'))[1].installs, 12)
})

test('the Apple key comes from a file or the environment, and half a setup is an error', async () => {
  assert.equal(await appleFromEnv({}), undefined)
  // Compose passes unset values on as empty.
  assert.equal(await appleFromEnv({ APPLE_KEY_ID: '', APPLE_ISSUER_ID: '', APPLE_KEY: '' }), undefined)
  await assert.rejects(appleFromEnv({ APPLE_KEY_ID: 'KEY' }), /APPLE_ISSUER_ID/)
  assert.ok(await appleFromEnv({ APPLE_KEY_ID: 'KEY', APPLE_ISSUER_ID: 'ISSUER', APPLE_KEY: key.privateKey.replaceAll('\n', '\\n') }))
})
