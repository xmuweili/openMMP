// npm run reconcile -w @openmmp/server -- --app <app id> [--from 2026-11-01] [--to 2026-11-30]
//   [--revenuecat-revenue-usd 1234.56] [--apple-ads-installs 210 --apple-ads-time-zone America/New_York] [--apple-ads-campaign <id>]
import { parseArgs } from 'node:util'
import { createPool } from './db.ts'
import { reconcile, reconcileInput } from './gaps.ts'
import { uuid } from './ingest.ts'

const string = { type: 'string' } as const
const { values } = parseArgs({
  options: {
    app: string, from: string, to: string, 'revenuecat-revenue-usd': string,
    'apple-ads-installs': string, 'apple-ads-time-zone': string, 'apple-ads-campaign': string,
  },
})
const url = process.env.DATABASE_URL
if (!url) throw new Error('set DATABASE_URL')
// An empty or misspelled number must not become zero.
const number = (value: string | undefined) => value === undefined ? undefined : Number(value.trim() || NaN)
const input = reconcileInput.parse({
  from: values.from, to: values.to, revenuecat_revenue_usd: number(values['revenuecat-revenue-usd']),
  apple_ads_installs: number(values['apple-ads-installs']), apple_ads_time_zone: values['apple-ads-time-zone'], apple_ads_campaign: values['apple-ads-campaign'],
})
const pool = createPool(url)
try {
  console.log(JSON.stringify(await reconcile(pool, uuid.parse(values.app), input), null, 2))
} finally {
  await pool.end()
}
