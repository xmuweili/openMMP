import { readFile } from 'node:fs/promises'
import type pg from 'pg'
import { AppleAnalytics, importCampaignTotals } from './apple-analytics.ts'
import { withApp } from './db.ts'
import type { Handler } from './jobs.ts'

/** Reads the key from the environment. Undefined when Apple reports are not set up. */
export async function appleFromEnv(env: NodeJS.ProcessEnv = process.env): Promise<AppleAnalytics | undefined> {
  const { APPLE_KEY_ID: keyId, APPLE_ISSUER_ID: issuerId, APPLE_KEY, APPLE_KEY_FILE } = env
  if (!keyId && !issuerId && !APPLE_KEY && !APPLE_KEY_FILE) return undefined
  if (!keyId || !issuerId || !(APPLE_KEY || APPLE_KEY_FILE)) {
    throw new Error('set APPLE_KEY_ID, APPLE_ISSUER_ID and either APPLE_KEY or APPLE_KEY_FILE; see docs/web.md')
  }
  // Some hosts keep settings on one line, with \n written out.
  const privateKey = APPLE_KEY ? APPLE_KEY.replaceAll('\\n', '\n') : await readFile(APPLE_KEY_FILE!, 'utf8')
  return new AppleAnalytics({ keyId, issuerId, privateKey })
}

/** Queues an import for every iOS app that has none waiting. Forgets ones that failed for good: a fault that is still there shows again at once. */
export async function queueAppleImports(pool: pg.Pool): Promise<void> {
  await pool.query(`delete from mmp.jobs where kind = 'apple_reports' and status = 'failed'`)
  await pool.query(`insert into mmp.jobs (app_id, kind)
    select app_id, 'apple_reports' from mmp.apps a where platform = 'ios'
      and not exists (select from mmp.jobs j where j.app_id = a.app_id and j.kind = 'apple_reports' and j.status = 'queued')`)
}

export const appleImportJob = (pool: pg.Pool, apple: AppleAnalytics): Handler => async ({ app_id: appId }) => {
  const app = await withApp(pool, appId, async (db) =>
    (await db.query<{ store_id: string }>('select store_id from mmp.apps')).rows[0]!)
  const request = await apple.activeRequest(app.store_id)
  if (!request) {
    // Trying again would not help: a person has to start them.
    console.warn(`app ${appId}: Apple is not producing reports yet; run apple-reports with --start`)
    return
  }
  const { imported, missing } = await importCampaignTotals(pool, appId, apple, request)
  if (imported > 0) console.log(`app ${appId}: ${imported} Apple reports imported`)
  if (missing.length > 0) console.warn(`app ${appId}: Apple has no detailed report yet for ${missing.join(', ')}`)
}
