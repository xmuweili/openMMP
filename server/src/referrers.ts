import { createDecipheriv } from 'node:crypto'
import { z } from 'zod'
import type { Client } from './db.ts'
import { enqueue } from './jobs.ts'

interface Evidence {
  source: 'play_referrer' | 'meta_referrer' | 'web_click'
  method: string | null
  status: 'match' | 'no_match' | 'error'
  engagement?: 'click' | 'view' | null
  engagedAt?: Date | null
  network?: string | null
  campaignId?: string | null
  campaign?: string | null
  adGroupId?: string | null
  adGroup?: string | null
  adId?: string | null
  raw: Record<string, unknown>
}

const field = z.union([z.string(), z.number()]).transform(String).optional()
// Meta's names are older than its ads manager: what it now calls a campaign, ad
// set and ad are here a campaign group, campaign and adgroup.
const metaDetails = z.object({
  campaign_group_id: field, campaign_group_name: field, campaign_id: field, campaign_name: field, adgroup_id: field, ad_id: field,
})
const sealed = z.object({
  source: z.object({ data: z.string().regex(/^([0-9a-f]{2}){17,}$/i), nonce: z.string().regex(/^[0-9a-f]{24}$/i) }),
})

/** What Meta wrote into utm_content, or undefined when it wasn't Meta. */
function sealedByMeta(content: unknown) {
  try {
    return sealed.safeParse(typeof content === 'string' ? JSON.parse(content) : content).data?.source
  } catch {
    return undefined
  }
}

function openSealed({ data, nonce }: { data: string; nonce: string }, key: string | null) {
  if (!key) return { problem: 'no Meta key is set for this app' }
  try {
    const bytes = Buffer.from(data, 'hex')
    const cipher = createDecipheriv('aes-256-gcm', Buffer.from(key, 'hex'), Buffer.from(nonce, 'hex'))
    cipher.setAuthTag(bytes.subarray(-16))
    const details = JSON.parse(cipher.update(bytes.subarray(0, -16), undefined, 'utf8') + cipher.final('utf8')) as unknown
    return { details, ...metaDetails.parse(details) }
  } catch {
    return { problem: 'the Meta key does not open this' }
  }
}

/** Without the key it is still certain that Meta sent this install, just not which campaign. */
function fromMeta(
  content: { data: string; nonce: string }, key: string | null, base: Pick<Evidence, 'method' | 'engagement' | 'engagedAt'>, referrer: string,
): Evidence {
  const opened = openSealed(content, key)
  const evidence: Evidence = { ...base, source: 'meta_referrer', status: 'match', network: 'meta_ads', raw: { referrer } }
  if ('problem' in opened) return { ...evidence, raw: { referrer, problem: opened.problem } }
  return {
    ...evidence,
    campaignId: opened.campaign_group_id ?? null, campaign: opened.campaign_group_name ?? null,
    adGroupId: opened.campaign_id ?? null, adGroup: opened.campaign_name ?? null, adId: opened.ad_id ?? opened.adgroup_id ?? null,
    raw: { referrer, details: opened.details },
  }
}

const metaKey = async (db: Client) =>
  (await db.query<{ meta_key: string | null }>('select meta_key from mmp.apps')).rows[0]?.meta_key ?? null

/** One text from Google Play can come from our own link, Google Ads, Meta, or anyone who tagged a link. */
async function readPlay(db: Client, referrer: string, clickedAt: Date | null): Promise<Evidence> {
  const params = new URLSearchParams(referrer)
  const get = (name: string) => params.get(name) || null
  const base = { engagement: 'click', engagedAt: clickedAt } as const

  const clickId = get('openmmp_click')
  const click = clickId && (await db.query<{ page: string; page_version: string | null; source: string | null; cta: string | null; clicked_at: Date }>(
    'select page, page_version, source, cta, clicked_at from mmp.web_clicks where click_id = $1', [clickId.toLowerCase()])).rows[0]
  if (click) {
    const { clicked_at: engagedAt, ...details } = click
    return {
      ...base, source: 'web_click', method: 'referrer', status: 'match', network: 'website', engagedAt,
      campaign: click.page_version ? `${click.page} (${click.page_version})` : click.page,
      raw: { referrer, click_id: clickId.toLowerCase(), ...details },
    }
  }

  const content = sealedByMeta(get('utm_content'))
  if (content) return fromMeta(content, await metaKey(db), { ...base, method: 'play_referrer' }, referrer)

  const play: Pick<Evidence, 'source' | 'method' | 'raw'> = { source: 'play_referrer', method: null, raw: { referrer } }
  if (['gclid', 'gbraid', 'wbraid'].some(get)) {
    return { ...play, ...base, status: 'match', network: 'google_ads', campaign: get('utm_campaign') }
  }
  const from = get('utm_source')?.toLowerCase()
  // Play says this when it does not know, which is not the same as "no link".
  if (from === '(not set)') return { ...play, status: 'error' }
  if (!from || from === 'google-play') return { ...play, status: 'no_match' }
  return { ...play, ...base, status: 'match', network: from, campaign: get('utm_campaign') }
}

async function store(db: Client, appId: string, installId: string, item: Evidence) {
  await db.query(
    `insert into mmp.signals (app_id, install_id, source, method, status, engagement, engaged_at, network,
       campaign_id, campaign, ad_group_id, ad_group, ad_id, raw)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
    [appId, installId, item.source, item.method, item.status, item.engagement ?? null, item.engagedAt ?? null, item.network ?? null,
      item.campaignId ?? null, item.campaign ?? null, item.adGroupId ?? null, item.adGroup ?? null, item.adId ?? null, JSON.stringify(item.raw)])
  await enqueue(db, appId, 'decide', { install_id: installId })
}

/** False when this install's referrer was stored before. */
export async function storePlayReferrer(db: Client, appId: string, installId: string, referrer: string, clickedAt: Date | null) {
  const { rowCount } = await db.query(
    `select from mmp.signals where install_id = $1 and (source = 'play_referrer' or method in ('referrer', 'play_referrer'))`, [installId])
  if (rowCount) return false
  await store(db, appId, installId, await readPlay(db, referrer, clickedAt))
  return true
}

/** What the Facebook, Instagram or Facebook Lite app on the phone knows. A null referrer means they know of no ad. */
export async function storeMetaReferrer(
  db: Client, appId: string, installId: string, { referrer, isClick, at }: { referrer: string | null; isClick: boolean | null; at: Date | null },
) {
  const { rowCount } = await db.query(
    `select from mmp.signals where install_id = $1 and source = 'meta_referrer' and method is null`, [installId])
  if (rowCount) return false
  let evidence: Evidence = { source: 'meta_referrer', method: null, status: referrer ? 'error' : 'no_match', raw: { referrer } }
  let content: unknown
  try {
    content = referrer && (JSON.parse(referrer) as { utm_content?: unknown } | null)?.utm_content
  } catch { /* not the documented format: kept as an answer we could not read */ }
  const found = sealedByMeta(content)
  if (referrer && found) {
    const engagement = isClick === null ? null : isClick ? 'click' : 'view'
    evidence = fromMeta(found, await metaKey(db), { method: null, engagement, engagedAt: at }, referrer)
  }
  await store(db, appId, installId, evidence)
  return true
}
