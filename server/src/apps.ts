import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type pg from 'pg'
import { parseRules } from '@openmmp/engine'

/** Keys are long and random, so a plain hash is enough; there is nothing to guess. */
export const hashKey = (key: string) => createHash('sha256').update(key).digest('hex')

export interface NewApp {
  name: string
  platform: 'ios' | 'android'
  storeId: string
  rulesYaml: string
  /** The pt= value in a campaign link made in App Store Connect. */
  appleProviderToken?: string | undefined
}

/** Registers an app with its first rule set. The SDK key is only ever returned here. */
export async function createApp(pool: pg.Pool, app: NewApp): Promise<{ appId: string; sdkKey: string }> {
  const rules = parseRules(app.rulesYaml)
  const appId = randomUUID()
  const sdkKey = `omk_${randomBytes(24).toString('base64url')}`
  await pool.query(
    `with app as (
       insert into mmp.apps (app_id, name, platform, store_id, sdk_key_hash, apple_provider_token)
       values ($1, $2, $3, $4, $5, $7) returning app_id)
     insert into mmp.rule_sets (app_id, version, rules, activated_at) select app_id, 1, $6, now() from app`,
    [appId, app.name, app.platform, app.storeId, hashKey(sdkKey), JSON.stringify(rules), app.appleProviderToken ?? null],
  )
  return { appId, sdkKey }
}
