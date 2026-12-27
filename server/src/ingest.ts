import type pg from 'pg'
import { z } from 'zod'
import { APPLE_ADS_ATTEMPTS } from './apple-ads.ts'
import { withApp, type Client } from './db.ts'
import { enqueue } from './jobs.ts'
import { storeAccountClick, storeMetaReferrer, storePaste, storePlayReferrer } from './referrers.ts'

// iOS writes UUIDs in capitals; keep one spelling so text comparisons work.
export const uuid = z.uuid().transform((value) => value.toLowerCase())
// Postgres text cannot hold a NUL character.
export const text = (max: number) => z.string().min(1).max(max).refine((value) => !value.includes('\0'), 'contains a NUL character')
const time = z.iso.datetime({ offset: true }).transform((value) => new Date(value))

const installItem = z.object({
  type: z.literal('install'),
  install_id: uuid,
  first_open_at: time,
  installed_at: time.nullish(),
  is_reinstall: z.boolean().nullish(),
  app_version: text(64).nullish(),
  os_version: text(64).nullish(),
  device_model: text(128).nullish(),
  tracking_status: z.enum(['authorized', 'denied', 'restricted', 'not_determined', 'unavailable']).nullish(),
  environment: z.enum(['production', 'test']).default('production'),
})
const eventItem = z.object({
  type: z.literal('event'),
  event_id: uuid,
  install_id: uuid,
  name: text(128),
  occurred_at: time,
  properties: z.record(z.string(), z.unknown()).default({})
    .refine((value) => JSON.stringify(value).length <= 16_384, 'larger than 16 KB')
    .refine((value) => !JSON.stringify(value).includes('\\u0000'), 'contains a NUL character'),
})
const userItem = z.object({
  type: z.literal('user'),
  install_id: uuid,
  user_id: text(256),
  linked_at: time,
})
const appleAdsItem = z.object({
  type: z.literal('apple_ads'),
  install_id: uuid,
  token: z.string().max(4096).regex(/^[A-Za-z0-9+/=]+$/, 'not an AdServices token'),
})
// Times here come from Google and Meta, not from the phone's clock, so they are not corrected.
const playItem = z.object({
  type: z.literal('play_referrer'),
  install_id: uuid,
  referrer: z.string().max(8192).refine((value) => !value.includes('\0'), 'contains a NUL character'),
  clicked_at: time.nullish(),
})
const metaItem = z.object({
  type: z.literal('meta_referrer'),
  install_id: uuid,
  referrer: text(8192).nullable(),
  is_click: z.boolean().nullish(),
  engaged_at: time.nullish(),
})
const pasteItem = z.object({ type: z.literal('paste'), install_id: uuid, click_id: uuid })
const item = z.discriminatedUnion('type', [installItem, eventItem, userItem, appleAdsItem, playItem, metaItem, pasteItem])
type Item = z.infer<typeof item>

/** Items are checked one by one later, so a bad one does not sink the batch. */
export const envelope = z.object({ sent_at: time, items: z.array(z.unknown()).min(1).max(100) })

export interface ItemResult {
  index: number
  /** rejected means sending it again will not help. */
  status: 'stored' | 'duplicate' | 'rejected'
  error?: string
}

/** A phone clock this close to ours is left alone. */
const CLOCK_SLACK_MS = 60_000

export async function ingest(
  pool: pg.Pool,
  appId: string,
  batch: z.infer<typeof envelope>,
  country: string | null,
  now = new Date(),
): Promise<ItemResult[]> {
  const drift = now.getTime() - batch.sent_at.getTime()
  const offset = Math.abs(drift) > CLOCK_SLACK_MS ? drift : 0

  return withApp(pool, appId, async (db) => {
    const results: ItemResult[] = []
    for (const [index, raw] of batch.items.entries()) {
      const parsed = item.safeParse(raw)
      if (!parsed.success) {
        const issue = parsed.error.issues[0]!
        results.push({ index, status: 'rejected', error: `${issue.path.join('.') || 'item'}: ${issue.message}` })
        continue
      }
      await db.query('savepoint item')
      try {
        results.push({ index, ...await store(db, appId, parsed.data, { offset, now, country }) })
        await db.query('release savepoint item')
      } catch (error) {
        // Class 22 is "this value can't be stored". Anything else is our problem: fail the batch so the SDK retries.
        if (!(error as { code?: string }).code?.startsWith('22')) throw error
        await db.query('rollback to savepoint item')
        results.push({ index, status: 'rejected', error: 'a value cannot be stored' })
      }
    }
    return results
  })
}

async function store(
  db: Client,
  appId: string,
  data: Item,
  { offset, now, country }: { offset: number; now: Date; country: string | null },
): Promise<Omit<ItemResult, 'index'>> {
  // Nothing has happened later than now, whatever the phone says. The stored
  // offset is what was actually added, so subtracting it gives the phone's time.
  const correct = (device: Date) => {
    const at = new Date(Math.min(device.getTime() + offset, now.getTime()))
    return { at, offset: at.getTime() - device.getTime() }
  }

  if (data.type === 'install') {
    const opened = correct(data.first_open_at)
    const { rowCount } = await db.query(
      `insert into mmp.installs (app_id, install_id, first_open_at, clock_offset_ms, is_reinstall, app_version,
         os_version, device_model, country, tracking_status, environment, installed_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) on conflict do nothing`,
      [appId, data.install_id, opened.at, opened.offset, data.is_reinstall ?? null, data.app_version ?? null,
        data.os_version ?? null, data.device_model ?? null, country, data.tracking_status ?? null, data.environment,
        data.installed_at ? correct(data.installed_at).at : null])
    if (!rowCount) return { status: 'duplicate' }
    await enqueue(db, appId, 'decide', { install_id: data.install_id })
    return { status: 'stored' }
  }

  const known = await db.query('select from mmp.installs where install_id = $1', [data.install_id])
  if (!known.rowCount) return { status: 'rejected', error: 'install_id: unknown install; send the install first' }

  if (data.type === 'event') {
    const occurred = correct(data.occurred_at)
    const { rowCount } = await db.query(
      `insert into mmp.events (app_id, event_id, install_id, name, occurred_at, clock_offset_ms, properties)
       values ($1, $2, $3, $4, $5, $6, $7) on conflict do nothing`,
      [appId, data.event_id, data.install_id, data.name, occurred.at, occurred.offset, JSON.stringify(data.properties)])
    return { status: rowCount ? 'stored' : 'duplicate' }
  }

  if (data.type !== 'user') {
    const platform = data.type === 'apple_ads' || data.type === 'paste' ? 'ios' : 'android'
    const app = await db.query('select from mmp.apps where platform = $1', [platform])
    if (!app.rowCount) return { status: 'rejected', error: `type: ${data.type} is only for ${platform} apps` }
  }
  if (data.type === 'play_referrer') {
    const isNew = await storePlayReferrer(db, appId, data.install_id, data.referrer, data.clicked_at ?? null)
    return { status: isNew ? 'stored' : 'duplicate' }
  }
  if (data.type === 'meta_referrer') {
    const isNew = await storeMetaReferrer(db, appId, data.install_id,
      { referrer: data.referrer, isClick: data.is_click ?? null, at: data.engaged_at ?? null })
    return { status: isNew ? 'stored' : 'duplicate' }
  }
  if (data.type === 'paste') {
    return { status: await storePaste(db, appId, data.install_id, data.click_id) ? 'stored' : 'duplicate' }
  }
  if (data.type === 'apple_ads') {
    const { rowCount } = await db.query(
      `select from mmp.signals where install_id = $1 and source = 'apple_adservices' and status <> 'error'
       union all select from mmp.jobs where app_id = $2 and kind = 'apple_ads' and status = 'queued' and payload->>'install_id' = $1::text`,
      [data.install_id, appId])
    if (rowCount) return { status: 'duplicate' }
    // The token lives only in the job, which is deleted once Apple has answered.
    await enqueue(db, appId, 'apple_ads', { install_id: data.install_id, token: data.token }, APPLE_ADS_ATTEMPTS)
    return { status: 'stored' }
  }

  const { rowCount } = await db.query(
    `insert into mmp.install_users (app_id, install_id, user_id, linked_at) values ($1, $2, $3, $4) on conflict do nothing`,
    [appId, data.install_id, data.user_id, correct(data.linked_at).at])
  if (rowCount) await storeAccountClick(db, appId, data.install_id, data.user_id)
  return { status: rowCount ? 'stored' : 'duplicate' }
}
