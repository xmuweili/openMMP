import { timingSafeEqual } from 'node:crypto'
import type pg from 'pg'
import { z } from 'zod'
import { hashKey } from './apps.ts'
import { withApp } from './db.ts'

const clean = z.string().max(1000).refine((value) => !value.includes('\0'))
const amount = z.number().nullish()

/** Loose, because RevenueCat adds fields and event types without notice. */
export const webhook = z.object({
  event: z.looseObject({
    id: clean,
    type: clean,
    event_timestamp_ms: z.number().int().positive(),
    app_user_id: clean.nullish(),
    original_app_user_id: clean.nullish(),
    aliases: z.array(clean).nullish(),
    store: clean.nullish(),
    environment: clean.nullish(),
    period_type: clean.nullish(),
    product_id: clean.nullish(),
    purchased_at_ms: z.number().int().positive().nullish(),
    price: amount,
    price_in_purchased_currency: amount,
    currency: clean.nullish(),
    is_trial_conversion: z.boolean().nullish(),
    cancel_reason: clean.nullish(),
  }),
})
type Event = z.infer<typeof webhook>['event']

/** What an event means for revenue, or undefined when it means nothing. */
function kindOf(event: Event): { kind: string; isMoney: boolean } | undefined {
  // Access given away in the dashboard looks like a purchase otherwise.
  const isGift = event.store === 'PROMOTIONAL' || event.period_type === 'PROMOTIONAL'
  switch (event.type) {
    case 'INITIAL_PURCHASE':
      if (isGift) return { kind: 'grant', isMoney: false }
      return { kind: event.period_type === 'TRIAL' ? 'trial' : 'purchase', isMoney: true }
    case 'NON_RENEWING_PURCHASE':
      return isGift ? { kind: 'grant', isMoney: false } : { kind: 'one_time_purchase', isMoney: true }
    case 'RENEWAL':
      return { kind: event.is_trial_conversion ? 'trial_conversion' : 'renewal', isMoney: true }
    case 'REFUND_REVERSED':
      return { kind: 'refund_reversed', isMoney: true }
    case 'CANCELLATION':
      // The same event covers "won't renew", which takes no money back.
      return (event.price ?? 0) < 0 || event.cancel_reason === 'CUSTOMER_SUPPORT'
        ? { kind: 'refund', isMoney: true } : { kind: 'cancellation', isMoney: false }
    case 'UNCANCELLATION':
    case 'EXPIRATION':
    case 'BILLING_ISSUE':
    case 'PRODUCT_CHANGE':
      return { kind: event.type.toLowerCase(), isMoney: false }
    default:
      return undefined
  }
}

/** One RevenueCat project can hold the iOS and the Android app; each is an app of its own here. */
const PLATFORM: Record<string, string> = { APP_STORE: 'ios', MAC_APP_STORE: 'ios', PLAY_STORE: 'android' }

export async function isRevenueCat(pool: pg.Pool, appId: string, header: string | undefined): Promise<boolean> {
  if (!header) return false
  const stored = await withApp(pool, appId, async (db) =>
    (await db.query<{ revenuecat_key_hash: string | null }>('select revenuecat_key_hash from mmp.apps')).rows[0]?.revenuecat_key_hash)
  return !!stored && timingSafeEqual(Buffer.from(stored), Buffer.from(hashKey(header.replace(/^Bearer /, ''))))
}

export async function storeRevenue(pool: pg.Pool, appId: string, event: Event): Promise<'stored' | 'duplicate' | 'ignored'> {
  const meaning = kindOf(event)
  if (!meaning) return 'ignored'
  return withApp(pool, appId, async (db) => {
    const platform = PLATFORM[event.store ?? '']
    if (platform && !(await db.query('select from mmp.apps where platform = $1', [platform])).rowCount) return 'ignored'

    const { kind, isMoney } = meaning
    // Can hold names and email addresses, which we have no use for.
    const { subscriber_attributes: _, ...raw } = event
    // A refund, and taking one back, count on the day they happen.
    const at = (!kind.startsWith('refund') && isMoney && event.purchased_at_ms) || event.event_timestamp_ms
    const ids = new Set([event.app_user_id, event.original_app_user_id, ...event.aliases ?? []].filter((id): id is string => !!id))
    const { rowCount } = await db.query(
      `insert into mmp.revenue_events (app_id, source, source_id, user_id, user_ids, kind, product_id,
         amount_usd, currency, amount_local, environment, occurred_at, raw)
       values ($1, 'revenuecat', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) on conflict do nothing`,
      [appId, event.id, event.app_user_id ?? null, [...ids], kind, event.product_id ?? null,
        isMoney ? event.price ?? null : null, event.currency ?? null, isMoney ? event.price_in_purchased_currency ?? null : null,
        event.environment === 'SANDBOX' ? 'test' : 'production', new Date(at), JSON.stringify(raw)])
    return rowCount ? 'stored' : 'duplicate'
  })
}
