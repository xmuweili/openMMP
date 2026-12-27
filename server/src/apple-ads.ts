import type pg from 'pg'
import { z } from 'zod'
import { withApp } from './db.ts'
import { enqueue, type Handler } from './jobs.ts'

/** Ten seconds after the first try, then doubling, this ends within the 24 hours a token lasts. */
export const APPLE_ADS_ATTEMPTS = 14

const id = z.number().int().positive().transform(String)
const answer = z.discriminatedUnion('attribution', [
  z.object({ attribution: z.literal(false) }),
  z.object({
    attribution: z.literal(true),
    orgId: id.optional(),
    campaignId: id,
    adGroupId: id.optional(),
    keywordId: id.optional(),
    adId: id.optional(),
    conversionType: z.string().max(32).optional(),
    claimType: z.string().optional(),
    clickDate: z.string().optional(),
    impressionDate: z.string().optional(),
  }),
])
type Match = Extract<z.infer<typeof answer>, { attribution: true }>

/** What Apple answers phones in developer mode. It says "attributed", but no ad was involved. */
const isSample = (match: Match) => match.orgId === '1234567890' && match.campaignId === '1234567890'

function describe(match: Match) {
  const engagement = { Click: 'click', Impression: 'view' }[match.claimType ?? ''] ?? null
  const at = new Date((engagement === 'view' ? match.impressionDate : match.clickDate) ?? NaN)
  return {
    engagement,
    engaged_at: Number.isNaN(at.getTime()) ? null : at,
    method: match.conversionType?.toLowerCase() ?? null,
  }
}

/** Trades the token from the phone for Apple's answer, and keeps the answer as a signal. */
export function appleAdsJob(pool: pg.Pool, request: typeof fetch = fetch): Handler {
  return async ({ app_id: appId, payload, attempts }) => {
    const installId = String(payload.install_id)
    const isNeeded = await withApp(pool, appId, async (db) => (await db.query(
      `select from mmp.installs where install_id = $1 and not exists (
         select from mmp.signals where install_id = $1 and source = 'apple_adservices' and status <> 'error')`,
      [installId])).rowCount)
    if (!isNeeded) return // deleted, or answered before

    let raw: unknown
    let match: Match | undefined
    let status: 'match' | 'no_match' | 'error' = 'error'
    try {
      const response = await request('https://api-adservices.apple.com/api/v1/', {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: String(payload.token),
        signal: AbortSignal.timeout(10_000),
      })
      if (response.status === 400) {
        raw = { error: 'Apple says the token is invalid' }
      } else {
        // 404 often means "not ready yet", so it is worth asking again like any failure.
        if (response.status !== 200) throw new Error(`Apple answered ${response.status}`)
        raw = await response.json()
        const parsed = answer.parse(raw)
        if (!parsed.attribution) status = 'no_match'
        else if (!isSample(parsed)) [status, match] = ['match', parsed]
      }
    } catch (error) {
      if (attempts < APPLE_ADS_ATTEMPTS) throw error
      raw = { error: `no usable answer in ${attempts} tries: ${(error as Error).message}`.slice(0, 1000) }
    }

    const { engagement, engaged_at, method } = match ? describe(match) : { engagement: null, engaged_at: null, method: null }
    await withApp(pool, appId, async (db) => {
      await db.query(
        `insert into mmp.signals (app_id, install_id, source, method, status, engagement, engaged_at, network,
           campaign_id, ad_group_id, keyword_id, ad_id, raw)
         values ($1, $2, 'apple_adservices', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [appId, installId, method, status, engagement, engaged_at, match ? 'apple_ads' : null, match?.campaignId ?? null,
          match?.adGroupId ?? null, match?.keywordId ?? null, match?.adId ?? null, JSON.stringify(raw)])
      await enqueue(db, appId, 'decide', { install_id: installId })
    })
  }
}
