import { serve } from '@hono/node-server'
import { getConnInfo } from '@hono/node-server/conninfo'
import { appleAdsJob } from './apple-ads.ts'
import { appleFromEnv, appleImportJob, queueAppleImports } from './apple-schedule.ts'
import { createApi } from './api.ts'
import { createPool } from './db.ts'
import { decideInstall } from './decide-install.ts'
import { Worker } from './jobs.ts'
import { migrate } from './migrate.ts'

const { DATABASE_URL, PORT = '8080', CLIENT_IP_HEADER, COUNTRY_HEADER } = process.env
if (!DATABASE_URL) throw new Error('set DATABASE_URL')
const apple = await appleFromEnv()

const applied = await migrate(DATABASE_URL)
if (applied.length > 0) console.log(`applied ${applied.join(', ')}`)
const pool = createPool(DATABASE_URL)

// Only name a header that your own proxy always sets; callers can forge any other.
const api = createApi(pool, {
  clientIp: (c) => (CLIENT_IP_HEADER && c.req.header(CLIENT_IP_HEADER)) || getConnInfo(c).remote.address || 'unknown',
  country: (c) => (COUNTRY_HEADER ? c.req.header(COUNTRY_HEADER) : undefined),
})
const worker = new Worker(pool, {
  decide: (job) => decideInstall(pool, job.app_id, String(job.payload.install_id)),
  apple_ads: appleAdsJob(pool),
  ...(apple && { apple_reports: appleImportJob(pool, apple) }),
})
worker.start()

// Apple adds a report a day. Asking more often only shortens the wait, and
// reports already imported are not downloaded again.
const importApple = () => queueAppleImports(pool).catch((error: Error) => console.error('could not queue Apple imports:', error.message))
const appleTimer = apple && setInterval(importApple, 6 * 3600 * 1000)
if (apple) void importApple()

const server = serve({ fetch: api.fetch, port: Number(PORT) }, ({ port }) => console.log(`listening on :${port}`))

let stopping = false
async function stop() {
  if (stopping) return
  stopping = true
  clearInterval(appleTimer)
  await new Promise((resolve) => server.close(resolve))
  await worker.stop()
  await pool.end()
}
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
