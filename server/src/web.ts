import { randomUUID } from 'node:crypto'
import type pg from 'pg'
import { z } from 'zod'
import { withApp, type Client } from './db.ts'
import { text, uuid } from './ingest.ts'

const UTM = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'] as const
type Utm = { [name in (typeof UTM)[number]]?: string | undefined }

const host = text(253).transform((value) => value.toLowerCase())
const page = z.string().min(1).max(512).regex(/^[^?#\0]+$/, 'must be a path, without a query')
  .transform((value) => value.replace(/(.)\/+$/, '$1'))

const viewSchema = z.object({
  id: uuid,
  page: page.refine((value) => value.startsWith('/'), 'must start with /'),
  version: text(100).nullish(),
  host,
  referrer_host: host.nullish(),
  utm: z.partialRecord(z.enum(UTM), text(200)).default({}),
  ad: z.boolean().default(false),
  visitor_id: uuid.nullish(),
})
const clickSchema = z.object({
  id: uuid,
  store: z.enum(['app_store', 'play_store']),
  store_id: text(200),
  cta: text(100).nullish(),
  campaign_token: text(100).nullish(),
  user_id: text(256).nullish(),
})
/** One view, and the click made on it if there was one. Sending the view again is harmless. */
export const webMessage = z.object({ key: z.string().max(100), view: viewSchema, click: clickSchema.optional() })

const linkSchema = z.object({
  page,
  v: text(100).optional(),
  cta: text(100).optional(),
  utm_source: text(200).optional(),
  utm_medium: text(200).optional(),
  utm_campaign: text(200).optional(),
  utm_content: text(200).optional(),
  utm_term: text(200).optional(),
})

/**
 * The ct= value for a page version: a readable part, then a hash so that two
 * pages never share one. Apple allows 30 characters and ignores case.
 * Keep in step with packages/web/openmmp.js; a test compares them.
 */
export function campaignToken(path: string, version?: string | null): string {
  let hash = 0x811c9dc5
  for (const char of `${path}\n${encodeURIComponent(version ?? '')}`) hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193)
  const slug = (value: string, max: number) =>
    value.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, max).replace(/^-|-$/g, '')
  const v = slug(version ?? '', 8)
  return [slug(path, 21 - v.length) || 'home', v, (hash >>> 0).toString(36).padStart(7, '0')].filter(Boolean).join('-')
}

const AI = ['chatgpt.com', 'chat.openai.com', 'perplexity.ai', 'claude.ai', 'gemini.google.com', 'copilot.microsoft.com', 'chat.deepseek.com', 'grok.com', 'meta.ai']
const SEARCH = /(^|\.)(google|bing|duckduckgo|yahoo|ecosia|baidu|yandex|kagi|search\.brave)\.[a-z.]{2,6}$/
const SOCIAL = ['facebook.com', 'instagram.com', 'threads.net', 'threads.com', 'x.com', 'twitter.com', 't.co', 'reddit.com', 'linkedin.com', 'lnkd.in',
  'pinterest.com', 'tiktok.com', 'youtube.com', 'youtu.be', 'bsky.app', 'news.ycombinator.com']
const within = (name: string, domain: string) => name === domain || name.endsWith(`.${domain}`)

/** What the site says about itself (utm) comes first, then the referring site. */
export function trafficSource({ host, referrer_host: from, utm, ad }:
  { host?: string | undefined; referrer_host?: string | null | undefined; utm: Utm; ad?: boolean }): string {
  const medium = utm.utm_medium?.toLowerCase() ?? ''
  if (ad || /^(cpc|ppc|cpm|cpv|cpa|paid.*|display|ads?)$/.test(medium)) return 'paid'
  if (/^e-?mail$|^newsletter$/.test(medium)) return 'email'
  if (/^social/.test(medium)) return 'social'
  // Many people tag links utm_source=instagram rather than instagram.com.
  const named = utm.utm_source?.toLowerCase()
  for (const name of [named && !named.includes('.') ? `${named}.com` : named, from]) {
    // A site tagged "google" is a campaign there, not a search result.
    if (!name || name === 'google.com' && named) continue
    if (AI.some((domain) => within(name, domain))) return 'ai_assistant'
    if (SOCIAL.some((domain) => within(name, domain))) return 'social'
    if (SEARCH.test(name)) return 'search'
  }
  if (utm.utm_source) return 'campaign'
  if (!from) return 'direct'
  const bare = host?.replace(/^www\./, '')
  return bare && (within(from, bare) || within(bare, from.replace(/^www\./, ''))) ? 'internal' : 'referral'
}

/** Crawlers that run scripts and mail scanners that open links. Not a fraud filter. */
export const isBot = (agent: string | undefined) =>
  !agent || /bot\b|crawl|spider|slurp|headless|preview|scanner|facebookexternalhit|^(curl|wget|python|go-http|node)/i.test(agent)

interface Click {
  id: string
  viewId: string | null
  page: string
  version: string | null
  source: string
  cta: string | null
  store: 'app_store' | 'play_store'
  token: string | null
  userId?: string | null | undefined
}

async function storeClick(db: Client, appId: string, click: Click) {
  const { rowCount } = await db.query(
    `insert into mmp.web_clicks (app_id, click_id, view_id, page, page_version, source, cta, store, campaign_token, clicked_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, now()) on conflict do nothing`,
    [appId, click.id, click.viewId, click.page, click.version, click.source, click.cta, click.store, click.token])
  // A token the site chose itself may stand for many pages, so only ours is mapped.
  if (rowCount && click.token === campaignToken(click.page, click.version)) {
    await db.query(
      'insert into mmp.web_campaigns (app_id, token, page, page_version) values ($1, $2, $3, $4) on conflict do nothing',
      [appId, click.token, click.page, click.version])
  }
  if (rowCount && click.userId) {
    await db.query('insert into mmp.web_click_users (app_id, click_id, user_id) values ($1, $2, $3)', [appId, click.id, click.userId])
  }
  // Far longer than from a click to the first sign-in in the app.
  await db.query(`delete from mmp.web_click_users where stored_at < now() - interval '90 days'`)
}

/** Returns a reason when the click is for someone else's app. */
export function storeWeb(pool: pg.Pool, appId: string, { view, click }: z.infer<typeof webMessage>): Promise<string | undefined> {
  return withApp(pool, appId, async (db) => {
    const app = (await db.query<{ platform: string; store_id: string }>('select platform, store_id from mmp.apps')).rows[0]!
    if (click && (click.store_id !== app.store_id || (click.store === 'app_store') !== (app.platform === 'ios'))) {
      return 'click: the store link is for another app'
    }
    const source = trafficSource(view)
    const stored = (await db.query<{ page: string; page_version: string | null; source: string }>(
      `insert into mmp.web_page_views as v (app_id, view_id, visitor_id, page, page_version, source, referrer_host, utm, viewed_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, now())
       on conflict (app_id, view_id) do update set visitor_id = coalesce(v.visitor_id, excluded.visitor_id)
       returning page, page_version, source`,
      [appId, view.id, view.visitor_id ?? null, view.page, view.version ?? null, source, view.referrer_host ?? null, JSON.stringify(view.utm)])).rows[0]!
    if (click) {
      await storeClick(db, appId, {
        id: click.id, viewId: view.id, page: stored.page, version: stored.page_version, source: stored.source,
        cta: click.cta ?? null, store: click.store, token: click.campaign_token?.toLowerCase() ?? null,
        // On Android the click travels through Google Play. An old one found by user ID would look like a no from the website there.
        userId: app.platform === 'ios' ? click.user_id : null,
      })
    }
    return undefined
  })
}

/**
 * The store address for a short link such as /r/<app id>?page=newsletter-12.
 * Built from the app's own store ID, so it cannot send anyone elsewhere.
 * Undefined when there is no such app. A bad parameter costs the tracking, not the visit.
 */
export function followLink(
  pool: pg.Pool, appId: string, query: Record<string, string | undefined>, { referrer, record }: { referrer?: string | undefined; record: boolean },
): Promise<string | undefined> {
  return withApp(pool, appId, async (db) => {
    const app = (await db.query<{ platform: string; store_id: string; apple_provider_token: string | null }>(
      'select platform, store_id, apple_provider_token from mmp.apps')).rows[0]
    if (!app) return undefined
    const ios = app.platform === 'ios'
    const url = new URL(ios ? `https://apps.apple.com/app/id${app.store_id}` : 'https://play.google.com/store/apps/details')
    if (!ios) url.searchParams.set('id', app.store_id)
    const link = linkSchema.safeParse({ ...query, page: query.page ?? 'link' })
    if (!link.success) return url.href

    const { page, v: version, cta, ...utm } = link.data
    const id = randomUUID()
    const token = campaignToken(page, version)
    if (ios && app.apple_provider_token) {
      url.searchParams.set('pt', app.apple_provider_token)
      url.searchParams.set('ct', token)
      url.searchParams.set('mt', '8')
    } else if (!ios) {
      const values = { utm_source: 'link', utm_campaign: token, ...utm, ...(record && { openmmp_click: id }) }
      url.searchParams.set('referrer', new URLSearchParams(
        Object.entries(values).filter((entry): entry is [string, string] => entry[1] !== undefined)).toString())
    }
    if (record) {
      await storeClick(db, appId, {
        id, viewId: null, page, version: version ?? null, cta: cta ?? null, store: ios ? 'app_store' : 'play_store',
        source: trafficSource({ referrer_host: referrer && URL.parse(referrer)?.hostname, utm }),
        token: !ios || app.apple_provider_token ? token : null,
      })
    }
    return url.href
  })
}
