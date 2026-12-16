// Imports App Store downloads and sales by campaign. Run it once a day.
//   npm run apple-reports -w @openmmp/server -- --app <app id> [--start] [--request <id>]
import { readFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { AppleAnalytics, importCampaignTotals } from './apple-analytics.ts'
import { createPool, withApp } from './db.ts'
import { migrate } from './migrate.ts'

const { values } = parseArgs({
  options: { app: { type: 'string' }, start: { type: 'boolean' }, request: { type: 'string' } },
})
const { DATABASE_URL, APPLE_KEY_ID, APPLE_ISSUER_ID, APPLE_KEY_FILE } = process.env
if (!DATABASE_URL) throw new Error('set DATABASE_URL')
if (!APPLE_KEY_ID || !APPLE_ISSUER_ID || !APPLE_KEY_FILE) {
  throw new Error('set APPLE_KEY_ID, APPLE_ISSUER_ID and APPLE_KEY_FILE (the .p8 file); see docs/web.md')
}
const appId = values.app
if (!appId) throw new Error('usage: --app <app id> [--start] [--request <id>]')

await migrate(DATABASE_URL)
const pool = createPool(DATABASE_URL)
try {
  const app = await withApp(pool, appId, async (db) =>
    (await db.query<{ platform: string; store_id: string }>('select platform, store_id from mmp.apps')).rows[0])
  if (app?.platform !== 'ios') throw new Error('no iOS app has that ID')
  const apple = new AppleAnalytics({
    keyId: APPLE_KEY_ID, issuerId: APPLE_ISSUER_ID, privateKey: await readFile(APPLE_KEY_FILE, 'utf8'),
  })

  let request = values.request ?? await apple.activeRequest(app.store_id)
  if (values.start && !request) {
    request = await apple.startReports(app.store_id)
    console.log(`Reports started, request ${request}. Apple needs 1 to 2 days for the first ones.`)
  } else if (!request) {
    throw new Error('Apple is not producing reports for this app yet. Run once with --start and an Admin key.')
  } else {
    const { imported, missing } = await importCampaignTotals(pool, appId, apple, request)
    console.log(`${imported} new report${imported === 1 ? '' : 's'} imported.`)
    if (missing.length > 0) console.log(`Apple has no detailed report yet for: ${missing.join(', ')}.`)
    const rows = await withApp(pool, appId, async (db) => (await db.query(
      `select day::text as month, coalesce(page, campaign_token) as page, page_version as version, clicks::int, installs::float8,
         purchases::float8, revenue_usd::float8 as revenue_usd
       from mmp.web_page_totals where period = 'month' order by day desc, revenue_usd desc nulls last, clicks desc limit 20`)).rows)
    if (rows.length > 0) console.table(rows)
    console.log('Empty means Apple reported nothing, usually fewer than 5 people. It does not mean zero.')
  }
} finally {
  await pool.end()
}
