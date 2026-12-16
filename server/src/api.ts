import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type pg from 'pg'
import { hashKey } from './apps.ts'
import { withApp, withoutApp } from './db.ts'
import { envelope, ingest, uuid } from './ingest.ts'
import { RateLimit } from './rate-limit.ts'

export interface ApiOptions {
  /** The caller's address, for rate limits only. Never stored. */
  clientIp: (c: Context) => string
  /** Two-letter country, when a proxy in front provides one. */
  country?: (c: Context) => string | undefined
  requestsPerMinute?: number
}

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

  // Per address rather than per key: the key is public, so a limit on it would
  // let one person shut out every user of an app.
  api.use('/v1/*', async (c, next) => {
    if (!limit.allow(clientIp(c))) {
      c.header('Retry-After', '60')
      return c.json({ error: 'too many requests' }, 429)
    }
    const key = /^Bearer (omk_[\w-]+)$/.exec(c.req.header('authorization') ?? '')?.[1]
    const appId = key && await withoutApp(pool, async (db) =>
      (await db.query<{ app_id: string | null }>('select mmp.app_for_sdk_key($1) as app_id', [hashKey(key)])).rows[0]?.app_id)
    if (!appId) return c.json({ error: 'unknown SDK key' }, 401)
    c.set('appId', appId)
    return next()
  })

  const tooLarge = (c: Context) => c.json({ error: 'body is larger than 1 MB' }, 413)
  api.post('/v1/batch', bodyLimit({ maxSize: 1_000_000, onError: tooLarge }), async (c) => {
    const body = envelope.safeParse(await c.req.json().catch(() => undefined))
    if (!body.success) {
      const issue = body.error.issues[0]!
      return c.json({ error: `${issue.path.join('.') || 'body'}: ${issue.message}` }, 400)
    }
    const code = country?.(c)
    const results = await ingest(pool, c.get('appId'), body.data, code && /^[A-Z]{2}$/.test(code) ? code : null)
    return c.json({ results })
  })

  const installId = (c: Context) => uuid.safeParse(c.req.param('id')).data

  api.get('/v1/installs/:id/attribution', async (c) => {
    const id = installId(c)
    const row = id && await withApp(pool, c.get('appId'), async (db) => (await db.query(
      `select a.receipt, r.version as rules_version, a.decided_at
       from mmp.installs i
       left join (mmp.attributions a join mmp.rule_sets r using (app_id, rule_set_id)) using (app_id, install_id)
       where install_id = $1 order by r.activated_at desc nulls last limit 1`, [id])).rows[0])
    if (!row) return c.json({ error: 'unknown install' }, 404)
    if (!row.receipt) return c.json({ status: 'pending' }, 202)
    return c.json({ status: 'decided', ...row.receipt, rules_version: row.rules_version, decided_at: row.decided_at })
  })

  // Answers the same whether or not the install existed, so a retry succeeds.
  api.delete('/v1/installs/:id', async (c) => {
    const id = installId(c)
    if (id) {
      await withApp(pool, c.get('appId'), async (db) => {
        await db.query('update mmp.revenue_events set install_id = null where install_id = $1', [id])
        await db.query(`delete from mmp.jobs where app_id = $1 and payload->>'install_id' = $2`, [c.get('appId'), id])
        await db.query('delete from mmp.installs where install_id = $1', [id])
      })
    }
    return c.body(null, 204)
  })

  return api
}
