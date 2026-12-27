import { readRunning, RulesError, type Channel, type Rules } from '@openmmp/engine'
import type pg from 'pg'
import { NOT_KNOWN } from './apple-postbacks.ts'
import { withApp, type Client } from './db.ts'
import { RequestError } from './turns.ts'

/**
 * ok: seen working. waiting: started, or always needed, and not seen yet. problem: something
 * arrived or ran, and shows a fault. not used: nobody has begun with it, which is fine.
 */
export type State = 'ok' | 'waiting' | 'problem' | 'not used'
export interface Check {
  check: string
  state: State
  evidence: string
  /** The one thing to do. Null when nothing is, or when an earlier check comes first. */
  next: string | null
}
type Result = Omit<Check, 'check'>

/** How many of the newest installs of each kind are looked into: quick, and about now. */
const NEWEST = 200
/** Fewer real installs or purchases than this can all be odd ones. */
const ENOUGH = 10

const COMPOSE = 'docker compose exec -T server npm run -s'
const PSQL = 'docker compose exec -T postgres psql -U openmmp -c'

/**
 * Runs every check for one app. Reads only. Coding agents with a shell read the answer, and the
 * SDK key is public, so nothing a stranger can write is repeated: no event, page or user names.
 */
export function runChecks(pool: pg.Pool, appId: string, hasAppleKey = !!process.env.APPLE_KEY_ID) {
  return withApp(pool, appId, async (db) => {
    await db.query(`set local transaction_read_only = on; set local statement_timeout = '15s'; set local time zone 'UTC'`)
    const facts = await read(db, appId)
    const checks = judge(appId, facts, hasAppleKey)
    return {
      app: { id: appId, name: facts.app.name, platform: facts.app.platform },
      checked_at: facts.app.now.toISOString(),
      green: checks.every(({ state }) => state === 'ok' || state === 'not used'),
      checks,
    }
  })
}

type Environment = { environment: 'test' | 'production' }

async function read(db: Client, appId: string) {
  const all = async <T extends pg.QueryResultRow>(sql: string, values: unknown[] = []) => (await db.query<T>(sql, values)).rows
  const [app] = await all<{
    name: string; platform: 'ios' | 'android'; now: Date; has_revenuecat: boolean; has_meta_key: boolean; running: string[] | null
    windows: Rules['windows'] | null
  }>(
    `select name, platform, now() as now, revenuecat_key_hash is not null as has_revenuecat, meta_key is not null as has_meta_key,
       rules->'running_channels' as running, rules->'windows' as windows
     from mmp.apps left join lateral (
       select rules from mmp.rule_sets where activated_at <= now() order by activated_at desc, version desc limit 1) live on true`)
  if (!app) throw new RequestError('no app with that ID')

  const installs = await all<Environment & { total: number; latest: Date; newest: string[] }>(
    `select environment, count(*)::int as total, max(received_at) as latest,
       (array_agg(install_id order by received_at desc))[1:${NEWEST}] as newest
     from mmp.installs group by 1`)
  const newest = [installs.flatMap((one) => one.newest)]
  const events = await all<Environment & { sessions: number; own: number; latest: Date }>(
    `select i.environment, count(*) filter (where e.name = 'session_start')::int as sessions,
       count(*) filter (where e.name <> 'session_start')::int as own, max(e.received_at) as latest
     from mmp.events e join mmp.installs i using (app_id, install_id) where install_id = any($1) group by 1`, newest)
  const users = await all<Environment & { installs: number; latest: Date }>(
    `select i.environment, count(distinct install_id)::int as installs, max(u.linked_at) as latest
     from mmp.install_users u join mmp.installs i using (app_id, install_id) where install_id = any($1) group by 1`, newest)
  // An error that holds "attribution" is the made-up answer Apple gives phones in developer mode.
  const answers = await all<Environment & {
    apple_match: number; apple_none: number; apple_sample: number; apple_failed: number; apple_error: string | null; apple_latest: boolean[] | null; play: number; meta: number
    pasted: number; pasted_unknown: number; account: number
  }>(
    `select i.environment,
       count(*) filter (where source = 'apple_adservices' and status = 'match')::int as apple_match,
       count(*) filter (where source = 'apple_adservices' and status = 'no_match')::int as apple_none,
       count(*) filter (where source = 'apple_adservices' and status = 'error' and raw ? 'attribution')::int as apple_sample,
       count(*) filter (where source = 'apple_adservices' and status = 'error' and not raw ? 'attribution')::int as apple_failed,
       (array_agg(raw->>'error' order by signal_id desc) filter (where source = 'apple_adservices' and raw ? 'error'))[1] as apple_error,
       (array_agg(status = 'error' and not raw ? 'attribution' order by signal_id desc) filter (where source = 'apple_adservices'))[1:3] as apple_latest,
       count(*) filter (where source = 'play_referrer' or method in ('referrer', 'play_referrer'))::int as play,
       count(*) filter (where source = 'meta_referrer' and method is null)::int as meta,
       count(*) filter (where method = 'paste' and engaged_at is not null)::int as pasted,
       count(*) filter (where method = 'paste' and engaged_at is null)::int as pasted_unknown,
       count(distinct install_id) filter (where method = 'account')::int as account
     from mmp.signals s join mmp.installs i using (app_id, install_id) where install_id = any($1) group by 1`, newest)

  const [web] = await all<{ views: number; clicks: number; latest_view: Date | null; latest_click: Date | null; has_token: boolean | null; signed_in: number }>(
    `select v.*, c.*, (select campaign_token is not null from mmp.web_clicks order by clicked_at desc limit 1) as has_token,
       (select count(*)::int from mmp.web_click_users where stored_at > now() - interval '7 days') as signed_in
     from (select count(*) filter (where viewed_at > now() - interval '7 days')::int as views, max(viewed_at) as latest_view from mmp.web_page_views) v,
          (select count(*) filter (where clicked_at > now() - interval '7 days')::int as clicks, max(clicked_at) as latest_click from mmp.web_clicks) c`)
  const networks = await all<{ network: string; installs: number; latest: Date }>(
    `select s.network, count(distinct install_id)::int as installs, max(coalesce(s.engaged_at, i.first_open_at)) as latest from mmp.signals s join mmp.installs i using (app_id, install_id)
     where i.environment = 'production' and i.received_at > now() - interval '7 days' and s.status = 'match'
       and s.network in ('apple_ads', 'google_ads', 'meta_ads', 'website') group by 1 order by 1`)
  const [meta] = await all<{ problem: string | null; received_at: Date }>(
    `select raw->>'problem' as problem, received_at from mmp.signals
     where source = 'meta_referrer' and status = 'match' and received_at > now() - interval '30 days' order by signal_id desc limit 1`)
  const [reports] = await all<{ count: number; newest: string | null; fetched_at: Date | null; is_recent: boolean | null }>(
    `select count(distinct (period, as_of))::int as count, max(as_of)::text as newest, max(fetched_at) as fetched_at,
       max(fetched_at) > now() - interval '3 days' as is_recent
     from mmp.reported_totals where reporter = 'app_store_campaign'`)
  const [postbacks] = await all<{ real: number; networks: number; test: number; unsigned: number; not_known: number; latest: Date | null }>(
    `select count(*) filter (where signature_valid and environment = 'production')::int as real,
       count(distinct ad_network_id) filter (where signature_valid and environment = 'production')::int as networks,
       count(*) filter (where signature_valid and environment = 'test')::int as test, max(received_at) filter (where signature_valid) as latest,
       count(*) filter (where not signature_valid and received_at > now() - interval '30 days')::int as unsigned,
       count(*) filter (where problem = $1 and received_at > now() - interval '30 days')::int as not_known
     from mmp.apple_postbacks`, [NOT_KNOWN])
  // The queue serves every app, so row-level security does not narrow this one.
  const jobs = await all<{ kind: string; status: 'queued' | 'failed'; count: number; overdue: number; error: string | null }>(
    `select kind, status, count(*)::int as count,
       count(*) filter (where status = 'queued' and run_at < now() - interval '15 minutes')::int as overdue,
       (array_agg(last_error order by job_id desc) filter (where last_error is not null))[1] as error
     from mmp.jobs where app_id = $1 group by 1, 2 order by 1, 2`, [appId])
  // Otherwise Postgres can pick a plan that compares every purchase with every install.
  await db.query('set local enable_nestloop = off')
  const purchases = await all<Environment & { events: number; linked: number; since: number; latest: Date }>(
    `with first as (
       select i.environment, min(u.linked_at) as at from mmp.install_users u join mmp.installs i using (app_id, install_id) group by 1)
     select r.environment, count(*)::int as events, count(r.install_id)::int as linked, max(r.occurred_at) as latest,
       count(*) filter (where r.kind in ('trial', 'purchase', 'one_time_purchase') and r.occurred_at > first.at)::int as since
     from mmp.revenue r left join first using (environment) group by 1 order by 1 desc`)
  return { app, installs, events, users, answers, purchases, web: web!, networks, meta, reports: reports!, postbacks: postbacks!, jobs }
}

const counted = (count: number, one: string) => `${count} ${one}${count === 1 ? '' : 's'}`
/** Error texts can be long and span lines. */
const short = (text: string | null) => (text ?? 'not known').replace(/\s+/g, ' ').slice(0, 300)
const kind = ({ environment }: Environment) => (environment === 'test' ? 'test' : 'real')

function judge(appId: string, facts: Awaited<ReturnType<typeof read>>, hasAppleKey: boolean): Check[] {
  const { app, installs, events, users, answers, purchases, web, meta, reports, postbacks, jobs } = facts
  const isIos = app.platform === 'ios'
  let entries: ReturnType<typeof readRunning>[] = []
  let unreadable: string | undefined
  try {
    entries = (app.running ?? []).map(readRunning)
  } catch (error) {
    if (!(error instanceof RulesError)) throw error
    unreadable = error.message
  }
  const now = app.now.getTime()
  const running = [...new Set(entries.filter(({ from, to }) => from <= now && now < to).map(({ channel }) => channel))]
  const isRunning = (channel: Channel) => running.includes(channel)
  /** Whether the list explains something seen then. Like the engine, it lets a channel that ended count until its window has passed. */
  const isListed = (name: string, seen: Date) => entries.some(({ channel, from, to }) => channel === name && from <= now
    && seen.getTime() < to + Math.max(app.windows?.[channel === 'apple_ads' ? 'apple_ads_click' : 'click'] ?? 0, app.windows?.view ?? 0))
  const real = installs.find((one) => one.environment === 'production')?.total ?? 0
  const isEnough = real >= ENOUGH

  const ok = (evidence: string, next: string | null = null): Result => ({ state: 'ok', evidence, next })
  const waiting = (evidence: string, next: string | null): Result => ({ state: 'waiting', evidence, next })
  const problem = (evidence: string, next: string): Result => ({ state: 'problem', evidence, next })
  const notUsed = (evidence: string, next: string | null): Result => ({ state: 'not used', evidence, next })

  const at = (time: Date | null) => {
    if (!time) return 'never'
    const minutes = Math.max(0, Math.round((app.now.getTime() - time.getTime()) / 60_000))
    const ago = minutes < 120 ? counted(minutes, 'minute') : minutes < 2880 ? counted(Math.round(minutes / 60), 'hour') : counted(Math.round(minutes / 1440), 'day')
    return `${time.toISOString().slice(0, 16).replace('T', ' ')} UTC (${ago} ago)`
  }
  /** What the newest installs did, test and real apart. */
  const newest = <T extends Environment>(rows: T[], say: (row: T) => string, nothing: string) => installs.map((one) => {
    const row = rows.find(({ environment }) => environment === one.environment)
    return `Newest ${counted(one.newest.length, `${kind(one)} install`)}: ${row ? say(row) : nothing}.`
  }).join(' ')

  function key() {
    const latest = [...installs.map((one) => one.latest), web.latest_view].filter((time) => time !== null).sort((a, b) => b.getTime() - a.getTime())[0]
    if (latest) return ok(`Data last arrived with this app's SDK key ${at(latest)}.`)
    return waiting("Nothing has arrived with this app's SDK key. Requests with a wrong key are refused and not recorded.",
      `Try the key: curl -s -H "Authorization: Bearer $OPENMMP_KEY" https://YOUR-DOMAIN/v1/installs/00000000-0000-4000-8000-000000000000/attribution `
      + '- "unknown install" means the key is right, "unknown SDK key" that it is wrong.')
  }

  function install() {
    if (!installs.length) {
      return waiting('No install has arrived.',
        'Call OpenMMP.init and OpenMMP.start when the app starts (sdks/flutter/README.md), then run a debug build: flutter run. If nothing arrives, its log has a line with "openMMP:".')
    }
    const each = installs.map((one) => `${counted(one.total, `${kind(one)} install`)}, latest ${at(one.latest)}, ID ${one.newest[0]}.`).join(' ')
    return ok(real ? each : `${each} No real one yet, which is normal until a version with the SDK is in the store.`)
  }

  function sentEvents() {
    if (!installs.length) return waiting('Comes after the first install.', null)
    const evidence = newest(events, (one) => `${counted(one.sessions, 'session')} and ${counted(one.own, 'event')} of your own, latest ${at(one.latest)}`, 'no events')
    return events.length ? ok(evidence) : waiting(evidence, "Record one: await OpenMMP.track('test_event');")
  }

  const sameId = 'Give both the same ID, before the purchase: await Purchases.logIn(userId); await OpenMMP.setUserId(userId); '
    + 'In an app without sign-in: await OpenMMP.setUserId(await Purchases.appUserID);'

  function user() {
    const evidence = installs.length ? newest(users, (one) => `${one.installs} with a user ID, latest ${at(one.latest)}`, 'none has a user ID') : 'No install has arrived.'
    if (users.length) return ok(evidence)
    if (!app.has_revenuecat) return notUsed(evidence, 'Needed only to link purchases, and website visitors who sign in: await OpenMMP.setUserId(userId);')
    return waiting(evidence, installs.length ? sameId : null)
  }

  function revenuecat() {
    if (!purchases.length) {
      return app.has_revenuecat
        ? waiting('A key is set, but no purchase has arrived. RevenueCat\'s test events are answered and not recorded.',
          `In RevenueCat, Integrations, Webhooks: the URL is https://YOUR-DOMAIN/v1/webhooks/revenuecat/${appId}, for production and sandbox, and "Send test event" shows 200. Then make a test purchase in a debug build.`)
        : notUsed('No RevenueCat key is set.', `Only if you use RevenueCat: ${COMPOSE} set-secret -w @openmmp/server -- --app ${appId} --name revenuecat (prints a secret), then docs/revenue.md.`)
    }
    const evidence = purchases.map((one) => `${one.environment === 'test' ? 'Sandbox' : 'Real'}: ${counted(one.events, 'purchase event')}, ${one.linked} linked to an install, latest ${at(one.latest)}.`).join(' ')
    const lost = (environment: string, atLeast: number) => purchases.some((one) => one.environment === environment && one.since >= atLeast
      && (environment === 'test' ? !one.linked : one.linked * 10 < one.since))
    // Someone testing has the new version. Customers may not have it yet, so theirs prove nothing.
    if (lost('test', 1)) return problem(`${evidence} The app has linked users, and a sandbox purchase after that belongs to none of them.`, sameId)
    if (lost('production', ENOUGH)) return waiting(`${evidence} Customers on a version without the SDK cannot be linked.`, `If most have the new version: ${sameId}`)
    if (purchases.some((one) => one.linked)) return ok(evidence)
    return waiting(evidence, 'Make a test purchase in a debug build, after setUserId was called.')
  }

  /** From real installs once they say anything, so that a test phone cannot hide a fault. */
  const speaking = (count: (one: (typeof answers)[number]) => number) =>
    ['production', 'test'].map((name) => answers.find((one) => one.environment === name && count(one))).find((one) => one)

  function appleAds() {
    const one = speaking((row) => row.apple_match + row.apple_none + row.apple_sample + row.apple_failed)
    const queued = jobs.find((job) => job.kind === 'apple_ads' && job.status === 'queued')
    const evidence = [
      one && `Newest ${kind(one)} installs: Apple named a campaign ${counted(one.apple_match, 'time')}, said no ${counted(one.apple_none, 'time')}`
        + `, sent its developer-mode sample ${counted(one.apple_sample, 'time')} and gave no usable answer ${counted(one.apple_failed, 'time')}.`,
      one?.apple_error && `Last reason: ${short(one.apple_error)}.`,
      queued && `${counted(queued.count, 'token')} waiting for Apple${queued.error ? `, last answer: ${short(queued.error)}` : ''}.`,
    ].filter(Boolean).join(' ') || 'No phone has sent an Apple Ads token. Simulators have none.'
    // It may have worked before and be cut off now.
    const isCutOff = one?.apple_latest?.length === 3 && one.apple_latest.every(Boolean) && !/invalid|answered/.test(one.apple_error ?? '')
    if (one && one.apple_match + one.apple_none + one.apple_sample && !(isCutOff && isRunning('apple_ads'))) return ok(evidence)
    if (!isRunning('apple_ads')) return notUsed(evidence, 'The day you start Apple Ads, add "apple_ads from <that day>" to running_channels (docs/rules.md).')
    const reason = one?.apple_error ?? queued?.error
    if (reason && !/invalid|answered/.test(reason)) {
      return problem(evidence, `See whether the server reaches Apple; any number means yes: docker compose exec -T server node -e "fetch('https://api-adservices.apple.com/').then((r) => console.log(r.status), console.log)"`)
    }
    if (queued) return waiting(evidence, 'Nothing to do. Apple can need up to a day; run this again later.')
    if (one) return problem(evidence, 'Apple was reached, but did not take the token. Delete the app from an iPhone and install it again: it sends a new one.')
    return isEnough ? problem(`${evidence} There are ${real} real installs.`, 'Real iPhones send one by themselves. Update the openmmp package in the app and release it.')
      : waiting(evidence, 'Run the app once on a real iPhone.')
  }

  /** Never a problem by itself: anyone can send a false one, and only ads outside Apple's own bring real ones. */
  function applePostbacks() {
    const { real: signed, networks, test, unsigned, not_known } = postbacks
    const evidence = (signed || test ? `Signed by Apple: ${counted(signed, 'real postback')} from ${counted(networks, 'ad network')} and ${counted(test, 'test postback')}, latest ${at(postbacks.latest)}.`
      : 'No postback signed by Apple has arrived.') + (unsigned ? ` Not counted: ${unsigned} without a valid signature in 30 days.` : '')
    const update = not_known ? `${not_known} of them may be real, but this version cannot check them. Update openMMP.` : null
    // Apple says that such ads ran. Without them in the list, installs they bring are taken for organic.
    const isInRules = entries.some(({ channel }) => channel !== 'apple_ads' && channel !== 'website')
    if (signed && !isInRules) {
      return ok(evidence, `Ads outside Apple's own brought these, but running_channels has none, so installs from them may count as organic. If they are Google, Meta, TikTok or Snap ads, list them, such as "meta_ads from <the day they began>". ${editRules}`)
    }
    if (signed || test) return ok(evidence, update)
    return notUsed(evidence, update ?? 'Only for ads in other apps or on the web, such as Meta or TikTok: docs/postbacks.md.')
  }

  function googlePlay() {
    const one = speaking((row) => row.play)
    if (one) return ok(`Newest ${kind(one)} installs: Google Play answered ${counted(one.play, 'time')}.`)
    if (isEnough) return problem(`Google Play said nothing about the newest of ${real} real installs.`, 'Update the openmmp package in the app and release it.')
    return notUsed('Google Play has said nothing about an install. Emulators without the Play Store cannot ask it.',
      'To see it work, run the app on a phone or an emulator with the Play Store.')
  }

  function metaAds() {
    const setKey = `echo "$META_KEY" | ${COMPOSE} set-secret -w @openmmp/server -- --app ${appId} --name meta-key`
    if (meta?.problem) {
      const evidence = `The latest install from a Meta ad, ${at(meta.received_at)}, has no campaign: ${short(meta.problem)}.`
      return app.has_meta_key ? waiting(`${evidence} A key is set now.`, `If you have replaced it since, wait for the next install from a Meta ad. If not, set the right one: ${setKey}`)
        : problem(evidence, `Set the key from Meta's app dashboard: ${setKey}`)
    }
    // Google Play can name a Meta ad too, but only Meta's apps can say that there was none.
    const [evidence, next] = [`meta_ads is running, by the rules, but Meta's apps have said nothing about a real install. There are ${real}.`, "Pass your Facebook app ID: OpenMMP.init(..., metaAppId: '...')"]
    if (isRunning('meta_ads') && isEnough && !answers.some((row) => row.environment === 'production' && row.meta)) return problem(evidence, `${next}, and release the app.`)
    if (meta) return ok(`Latest install from a Meta ad, with its campaign: ${at(meta.received_at)}.`)
    const one = speaking((row) => row.meta)
    if (one) return ok(`Newest ${kind(one)} installs: Meta's apps answered ${counted(one.meta, 'time')}.`)
    if (!isRunning('meta_ads')) return notUsed("Meta's apps have said nothing about an install.", 'When you run Meta ads, pass metaAppId to OpenMMP.init and add "meta_ads from <the day they start>" to running_channels (docs/rules.md).')
    return waiting(evidence, `${next}, and run the app on a phone that has Facebook or Instagram.`)
  }

  function website() {
    const found = speaking((row) => row.pasted + row.pasted_unknown + row.account)
    const evidence = `${counted(web.views, 'page view')} and ${counted(web.clicks, 'store click')}${web.signed_in ? ` (${web.signed_in} by signed-in visitors)` : ''} in 7 days. `
      + `Latest view: ${at(web.latest_view)}. Latest click: ${at(web.latest_click)}.`
      + (found ? ` Newest ${kind(found)} installs: ${found.pasted} recognised by a pasted link and ${found.account} by a user ID.` : '')
    // One can be a blocked request. All of them is a fault.
    if (found?.pasted_unknown && !found.pasted) {
      return problem(`${evidence} The app got ${counted(found.pasted_unknown, 'pasted link')} whose click never arrived here.`,
        "Use the SDK key of this same app in the page's script and in the app. In the browser, tapping the store link must send a POST to /v1/web that is not blocked.")
    }
    if (!web.latest_view && !web.latest_click) return notUsed('No page view and no store click has arrived.', 'Only if you have a website: add the script from docs/web.md to every page.')
    if (!web.latest_click) return waiting(evidence, `Open the site in an ordinary browser, not a headless one, and tap a link to the store page of this app. The link must have its ${isIos ? 'Apple ID' : 'package name'}.`)
    if (isIos && !web.has_token) {
      return problem(`${evidence} The latest click carried no campaign, so Apple cannot count what it led to.`,
        'Add your Apple provider token (docs/web.md says where to find it): data-apple-provider="1234567" in the script. '
        + `For short links: ${PSQL} "update mmp.apps set apple_provider_token = '1234567' where app_id = '${appId}'"`)
    }
    return ok(evidence)
  }

  function appleReports() {
    const failure = jobs.findLast((job) => job.kind === 'apple_reports' && job.error)
    const evidence = `${reports.count ? `${counted(reports.count, 'report')} imported, the newest of ${reports.newest}, last import ${at(reports.fetched_at)}.` : 'No report has been imported.'}`
      + `${failure ? ` The server's own import failed: ${short(failure.error)}.` : hasAppleKey ? ' The server has a key.' : ''}`
    if (reports.is_recent) return ok(evidence)
    // The key is for the whole server, so it does not show that this app wants the reports.
    if (!reports.count && !web.latest_click) return notUsed(evidence, 'Only for App Store totals by web page: docs/web.md, part 4.')
    const next = `Import now and see what Apple says: ${COMPOSE} apple-reports -w @openmmp/server -- --app ${appId}`
    if (failure) return problem(evidence, next)
    return reports.count || hasAppleKey ? waiting(evidence, `${next} - the first reports take Apple one to two days.`)
      : notUsed(evidence, 'For downloads and sales by web page: docs/web.md, part 4.')
  }

  const editRules = `Print the rules, change them, preview and activate, as in docs/rules.md: ${COMPOSE} rules -w @openmmp/server -- --app ${appId} > openmmp.yaml`

  function channels() {
    if (!app.running) return problem('The app has no active rules, so nothing can be decided.', `Look for one without a date: ${PSQL} "select version, activated_at from mmp.rule_sets where app_id = '${appId}'"`)
    if (unreadable) return problem(`${short(unreadable)}. No install can be decided.`, `Correct the list. ${editRules}`)
    const seen = new Map(facts.networks.map(({ network, installs: count, latest }) => [network, { what: counted(count, 'real install'), latest }]))
    if (web.views || web.clicks) {
      const site = seen.get('website')
      seen.set('website', {
        what: [site?.what, counted(web.views, 'page view'), counted(web.clicks, 'store click')].filter(Boolean).join(', '),
        latest: new Date(Math.max(...[site?.latest, web.latest_view, web.latest_click].map((time) => time?.getTime() ?? 0))),
      })
    }
    const missing = [...seen].filter(([name, { latest }]) => !isListed(name, latest)).map(([name]) => name)
    const canBeSeen = isIos ? ['apple_ads', 'website'] : ['google_ads', 'meta_ads', 'website']
    const silent = running.filter((name) => canBeSeen.includes(name) && !seen.has(name))
    const hidden = running.filter((name) => !canBeSeen.includes(name))
    const evidence = `running_channels: ${app.running.join(', ') || 'none'}. Seen in 7 days: ${[...seen].map(([name, { what }]) => `${name} (${what})`).join(', ') || 'none'}.`
      + (hidden.length ? ` Never visible on ${isIos ? 'iOS' : 'Android'}, so keep it listed while it runs: ${hidden.join(', ')}.` : '')
    if (missing.length) {
      return problem(`${evidence} While ${missing.join(' and ')} is not listed for these days, installs from there that cannot be recognised may count as organic.`,
        `List it with the day it began${entries.some(({ channel }) => missing.includes(channel)) ? ', beside the entry that ended' : ''}, such as "${missing[0]} from ${app.now.toISOString().slice(0, 10)}". ${editRules}`)
    }
    return ok(evidence, silent.length ? `Not seen: ${silent.join(', ')}. Only if you do not run it, give it the day it ended, or take it off if it never ran, because it can turn organic installs into unknown ones. ${editRules}` : null)
  }

  function background() {
    const failed = jobs.filter((job) => job.status === 'failed' && job.kind !== 'apple_reports') // that one has its own check
    if (failed.length) {
      return problem(`${failed.map((job) => `${job.count} failed: ${job.kind}, last reason: ${short(job.error)}`).join('. ')}.`,
        `Correct the reason, then run them again: ${PSQL} "update mmp.jobs set status = 'queued', attempts = 0, last_error = null, run_at = now() where status = 'failed' and app_id = '${appId}'"`)
    }
    const sum = (count: (job: (typeof jobs)[number]) => number) => jobs.reduce((total, job) => total + count(job), 0)
    if (sum((job) => job.overdue)) return problem(`${counted(sum((job) => job.overdue), 'job')} should have run more than 15 minutes ago.`, 'See why the server is not working through them: docker compose logs --tail 100 server')
    const retried = jobs.find((job) => job.kind === 'decide' && job.error)
    if (retried) return waiting(`Deciding where an install came from failed and will be tried again. Last reason: ${short(retried.error)}.`, 'Run this again in a few minutes. If it stays, correct the reason.')
    return ok(`None failed, ${sum((job) => (job.status === 'queued' ? job.count : 0))} in the queue.`)
  }

  const results: Record<string, Result> = {
    server: ok('The database answers.'), key: key(), install: install(), events: sentEvents(), user: user(), revenuecat: revenuecat(),
    ...(isIos ? { apple_ads: appleAds(), apple_postbacks: applePostbacks() } : { google_play: googlePlay(), meta_ads: metaAds() }),
    website: website(), ...(isIos && { apple_reports: appleReports() }), channels: channels(), jobs: background(),
  }
  return Object.entries(results).map(([check, result]) => ({ check, ...result }))
}
