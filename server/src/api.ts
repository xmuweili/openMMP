import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { originValidationResponse } from '@modelcontextprotocol/server'
import type { Rules } from '@openmmp/engine'
import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type pg from 'pg'
import type { ZodError } from 'zod'
import { POSTBACK_PATHS, storePostback } from './apple-postbacks.ts'
import { hashKey } from './apps.ts'
import { withApp, withoutApp } from './db.ts'
import { decideInstalls } from './decide-install.ts'
import { envelope, ingest, uuid } from './ingest.ts'
import { createMcp } from './mcp.ts'
import { RateLimit } from './rate-limit.ts'
import { isRevenueCat, storeRevenue, webhook } from './revenuecat.ts'
import { followLink, isBot, storeWeb, webMessage } from './web.ts'

const webScript = readFileSync(fileURLToPath(import.meta.resolve('@openmmp/web/openmmp.js')), 'utf8')

export interface ApiOptions {
  /** The caller's address, for rate limits only. Never stored. */
  clientIp: (c: Context) => string
  /** Two-letter country, when a proxy in front provides one. */
  country?: (c: Context) => string | undefined
  requestsPerMinute?: number
}

const describe = ({ issues: [issue] }: ZodError) => `${issue!.path.join('.') || 'body'}: ${issue!.message}`

export function createApi(pool: pg.Pool, { clientIp, country, requestsPerMinute = 120 }: ApiOptions) {
  const api = new Hono<{ Variables: { appId: string } }>()
  const limit = new RateLimit(requestsPerMinute)

  api.onError((error, c) => {
    console.error(`${c.req.method} ${c.req.path} failed:`, error)
    return c.json({ error: 'internal error' }, 500)
  })
  api.notFound((c) => c.json({ error: 'not found' }, 404))

  api.get('/healthz', async (c) => {
    await pool.query('select 1')
    return c.json({ ok: true })
  })

  const tooLarge = (c: Context) => c.json({ error: 'body is larger than 1 MB' }, 413)
  const tooMany = (c: Context) => {
    c.header('Retry-After', '60')
    return c.json({ error: 'too many requests' }, 429)
  }
  const appForKey = (key: string) => withoutApp(pool, async (db) =>
    (await db.query<{ app_id: string | null }>('select mmp.app_for_sdk_key($1) as app_id', [hashKey(key)])).rows[0]?.app_id)

  api.get('/openmmp.js', (c) => c.body(webScript, 200, {
    'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=3600',
    'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin',
  }))

  // Short links for email, social posts and QR codes. Reaching the store matters
  // more than counting, so a bot, a prefetch or a busy address is sent on uncounted.
  api.get('/r/:app', async (c) => {
    const appId = uuid.safeParse(c.req.param('app')).data
    const record = c.req.method === 'GET' && !c.req.header('sec-purpose')?.includes('prefetch')
      && !isBot(c.req.header('user-agent')) && limit.allow(clientIp(c))
    const url = appId && await followLink(pool, appId, c.req.query(), { referrer: c.req.header('referer'), record })
    if (!url) return c.json({ error: 'unknown app' }, 404)
    c.header('Cache-Control', 'no-store')
    return c.redirect(url, 302)
  })

  // Before the key check below: browsers can't add that header without asking
  // permission first, so the key is in the body.
  api.post('/v1/web', bodyLimit({ maxSize: 16_384, onError: (c) => c.json({ error: 'body is larger than 16 KB' }, 413) }), async (c) => {
    if (!limit.allow(clientIp(c))) return tooMany(c)
    if (isBot(c.req.header('user-agent'))) return c.body(null, 204)
    const message = webMessage.safeParse(await c.req.json().catch(() => undefined))
    if (!message.success) return c.json({ error: describe(message.error) }, 400)
    const appId = await appForKey(message.data.key)
    if (!appId) return c.json({ error: 'unknown SDK key' }, 401)
    const refused = await storeWeb(pool, appId, message.data)
    return refused ? c.json({ error: refused }, 400) : c.body(null, 204)
  })

  const mcp = createMcp(pool)
  api.all('/mcp', async (c) => {
    // Assistants are not web pages, so a request from one is refused and no CORS headers are sent.
    const refused = originValidationResponse(c.req.raw, [])
    if (refused) return refused
    const key = /^Bearer (omr_[\w-]{43})$/.exec(c.req.header('authorization') ?? '')?.[1]
    const appId = key && await withoutApp(pool, async (db) =>
      (await db.query<{ app_id: string | null }>('select mmp.app_for_mcp_key($1) as app_id', [hashKey(key)])).rows[0]?.app_id)
    // Per app once the key is right: hosted assistants all call from a few addresses.
    if (!limit.allow(appId || clientIp(c))) return tooMany(c)
    if (!appId) {
      c.header('WWW-Authenticate', 'Bearer')
      return c.json({ error: 'unknown MCP key; see docs/assistant.md' }, 401)
    }
    return mcp.fetch(c.req.raw, { authInfo: { token: '', clientId: appId, scopes: [] } })
  })

  // iPhones send these, through the domain named in the app (edge/). There is no key: Apple's signature
  // says what is real. Apple tries again only without a 200, so that comes after storing.
  const unsigned = new RateLimit(100, 3_600_000)
  for (const [path, schema] of Object.entries(POSTBACK_PATHS)) {
    api.post(path, bodyLimit({ maxSize: 4096, onError: (c) => c.json({ error: 'body is larger than 4 KB' }, 413) }), async (c) => {
      const body: unknown = await c.req.json().catch(() => undefined)
      const postback = schema.safeParse(body)
      if (!postback.success) return c.json({ error: describe(postback.error) }, 400)
      // Anyone can send these, so they may not fill the disk. 500, because it is the one answer after
      // which Apple promises to send both kinds again, should they be real after all.
      if (postback.data.problem && !unsigned.allow('all')) return c.json({ error: 'too many without a valid signature' }, 500)
      return c.json({ status: await storePostback(pool, postback.data, body), signature_valid: !postback.data.problem })
    })
  }

  // Not limited once the key is right: every customer's event comes from the same few addresses.
  // RevenueCat takes any answer but exactly 200 for a failure and sends the event again.
  api.post('/v1/webhooks/revenuecat/:app', bodyLimit({ maxSize: 1_000_000, onError: tooLarge }), async (c) => {
    const appId = uuid.safeParse(c.req.param('app')).data
    if (!appId || !await isRevenueCat(pool, appId, c.req.header('authorization'))) {
      return limit.allow(clientIp(c)) ? c.json({ error: 'unknown app or wrong Authorization header' }, 401) : tooMany(c)
    }
    const body = webhook.safeParse(await c.req.json().catch(() => undefined))
    if (!body.success) return c.json({ error: describe(body.error) }, 400)
    return c.json({ status: await storeRevenue(pool, appId, body.data.event) })
  })

  // Per address rather than per key: the key is public, so a limit on it would
  // let one person shut out every user of an app.
  api.use('/v1/*', async (c, next) => {
    if (!limit.allow(clientIp(c))) return tooMany(c)
    const key = /^Bearer (omk_[\w-]+)$/.exec(c.req.header('authorization') ?? '')?.[1]
    const appId = key && await appForKey(key)
    if (!appId) return c.json({ error: 'unknown SDK key' }, 401)
    c.set('appId', appId)
    return next()
  })

  api.post('/v1/batch', bodyLimit({ maxSize: 1_000_000, onError: tooLarge }), async (c) => {
    const body = envelope.safeParse(await c.req.json().catch(() => undefined))
    if (!body.success) return c.json({ error: describe(body.error) }, 400)
    const code = country?.(c)
    const results = await ingest(pool, c.get('appId'), body.data, code && /^[A-Z]{2}$/.test(code) ? code : null)
    return c.json({ results })
  })

  const installId = (c: Context) => uuid.safeParse(c.req.param('id')).data

  // Anyone with the public key can say that their install belongs to any user. So matches by user
  // ID are left out here, as if there were none, or this would tell when that user tapped a link.
  api.get('/v1/installs/:id/attribution', async (c) => {
    const id = installId(c)
    const appId = c.get('appId')
    const found = id && await withApp(pool, appId, async (db) => {
      const install = (await db.query<{ version: number | null; rules: Rules | null }>(
        `select r.version, r.rules
         from mmp.installs i
         left join (mmp.attributions a join mmp.rule_sets r using (app_id, rule_set_id)) using (app_id, install_id)
         where install_id = $1 order by r.activated_at desc nulls last limit 1`, [id])).rows[0]
      if (!install) return undefined
      const [decided] = install.rules ? await decideInstalls(db, appId, [id], install.rules, true) : []
      return { version: install.version, receipt: decided?.receipt }
    })
    if (!found) return c.json({ error: 'unknown install' }, 404)
    if (!found.receipt) return c.json({ status: 'pending' }, 202)
    // Signals are numbered across all installs, so a gap in the numbers would show that one was left out.
    const considered = found.receipt.considered.map(({ signal_id: _, ...rest }) => rest)
    return c.json({ status: 'decided', ...found.receipt, considered, rules_version: found.version })
  })

  // Answers the same whether or not the install existed, so a retry succeeds.
  api.delete('/v1/installs/:id', async (c) => {
    const id = installId(c)
    if (id) {
      await withApp(pool, c.get('appId'), async (db) => {
        await db.query('update mmp.revenue_events set install_id = null where install_id = $1', [id])
        await db.query(`delete from mmp.jobs where app_id = $1 and payload->>'install_id' = $2`, [c.get('appId'), id])
        await db.query('delete from mmp.web_click_users where user_id in (select user_id from mmp.install_users where install_id = $1)', [id])
        await db.query('delete from mmp.installs where install_id = $1', [id])
      })
    }
    return c.body(null, 204)
  })

  return api
}
