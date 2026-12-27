import type pg from 'pg'
import { z } from 'zod'
import { countPostbacks } from './apple-postbacks.ts'
import { withApp, type Client } from './db.ts'
import { RequestError } from './turns.ts'

export const DAY = 86_400_000
/** How long a new install gets to pay before versions or campaigns are compared. */
const WINDOW_DAYS = 14
const MAX_ROWS = 40
/** Below this many paying installs, a ranking is mostly luck. */
const MIN_PAYERS = 10

export const time = (day: string) => Date.parse(`${day}T00:00:00Z`)
export const day = (at: Date | number) => new Date(at).toISOString().slice(0, 10)

export const reportInput = z.strictObject({
  by: z.enum(['campaign', 'page', 'version', 'source', 'network']).default('campaign'),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
})
export type ReportInput = z.infer<typeof reportInput>

export interface Row {
  credit: 'attributed' | 'organic' | 'unknown' | 'pending' | 'existing_user' | 'reinstall' | 'not_linked'
  network: string | null
  campaign_id?: string | null
  campaign?: string | null
  page?: string | null
  page_version?: string | null
  page_source?: string | null
  views?: number
  store_clicks?: number
  new_installs: number | null
  trials: number | null
  revenue_received_usd: number | null
  purchases_without_price: number
  first_14_days: { installs: number; paid: number; paid_percent_range: [number, number]; revenue_usd: number | null } | null
}

export interface VersionTest {
  page: string
  ahead: string | null
  settled: boolean
  installs_needed_per_version: number | null
}

/** Columns of mmp.install_sources for each split. Fixed text, never input. */
const DIMENSIONS: Record<ReportInput['by'], Record<string, string>> = {
  page: { page: 'page' },
  version: { page: 'page', page_version: 'page_version' },
  source: { page_source: 'page_source' },
  network: {},
  // Networks rename campaigns: one ID is one campaign, under one of its names.
  campaign: {
    campaign_id: 'campaign_id',
    campaign: 'case when campaign_id is null then campaign else max(campaign) over (partition by network, campaign_id) end',
  },
}
/** The same splits in the web tables, which have their own column names. */
const WEB: Partial<Record<ReportInput['by'], string>> = { page: 'page', version: 'page, page_version', source: 'source' }

const IN_PERIOD = 'r.occurred_at >= $1 and r.occurred_at < $2'
// Stores can date a purchase slightly before the first open.
const EARLY = `r.occurred_at >= p.first_open_at - interval '1 day' and r.occurred_at < p.first_open_at + interval '${WINDOW_DAYS} days'`
const PAID = `'purchase', 'trial_conversion', 'renewal', 'one_time_purchase'`
export const UNPRICED = `r.amount_usd is null and r.kind in (${PAID}, 'refund', 'refund_reversed')`

function mainQuery(by: ReportInput['by']): string {
  const names = Object.keys(DIMENSIONS[by]).map((name) => `, ${name}`).join('')
  const chosen = Object.entries(DIMENSIONS[by]).map(([name, sql]) => `, case when kind = 'new' then ${sql} end as ${name}`).join('')
  const web = (table: string, at: string, counts: string) => WEB[by] ? `
      union all select 'attributed', 'website', ${WEB[by]}, false, false, null, null, null, null, null, null, ${counts}
      from mmp.${table} where ${at} >= $1 and ${at} < $2` : ''
  return `
    with people as (
      select install_id, first_open_at, case when kind = 'new' then outcome else kind end as credit,
        case when kind = 'new' then network end as network${chosen},
        first_open_at >= $1 and first_open_at < $2 as is_opened
      from mmp.install_sources
    ), money as ( -- added up per install before joining, so nothing counts twice
      select r.install_id,
        sum(r.amount_usd) filter (where ${IN_PERIOD}) as received,
        sum(r.amount_usd) filter (where ${EARLY}) as early,
        bool_or(${EARLY} and r.kind in (${PAID}) and r.amount_usd is distinct from 0) as has_paid,
        bool_or(${EARLY} and r.kind = 'trial') as had_trial,
        count(*) filter (where ${UNPRICED} and ${IN_PERIOD}) as unpriced,
        count(*) filter (where ${UNPRICED} and ${EARLY}) as early_unpriced
      from mmp.revenue r left join people p using (install_id)
      where r.environment = 'production' group by r.install_id
    ), facts as (
      select coalesce(credit, 'not_linked') as credit, network${names},
        coalesce(is_opened, false) as is_opened,
        coalesce(is_opened and first_open_at >= $3::timestamptz and first_open_at <= $4, false) as is_mature,
        had_trial, has_paid, early, early_unpriced, received, unpriced, 0 as views, 0 as clicks
      from people full join money using (install_id)${web('web_page_views', 'viewed_at', '1, 0')}${web('web_clicks', 'clicked_at', '0, 1')}
    )
    select credit, network${names},
      count(*) filter (where is_opened)::int as opened,
      count(*) filter (where is_opened and had_trial)::int as trials,
      count(*) filter (where is_mature)::int as mature,
      count(*) filter (where is_mature and has_paid)::int as paid,
      (sum(early) filter (where is_mature))::float8 as early,
      coalesce(sum(early_unpriced) filter (where is_mature), 0)::int as early_unpriced,
      sum(received)::float8 as received, coalesce(sum(unpriced), 0)::int as unpriced,
      sum(views)::int as views, sum(clicks)::int as clicks
    from facts group by credit, network${names}
    having count(*) filter (where is_opened) > 0 or sum(received) is not null or sum(unpriced) > 0 or sum(views + clicks) > 0`
}

/** 95% Wilson range of a share, from 0 to 1. Honest for small numbers, where the usual one is not. */
export function shareRange(hits: number, of: number): [low: number, high: number] {
  const z = 1.96
  const share = hits / of
  const middle = share + z * z / (2 * of)
  const spread = z * Math.sqrt(share * (1 - share) / of + z * z / (4 * of * of))
  const scale = 1 + z * z / of
  return [Math.max(0, (middle - spread) / scale), Math.min(1, (middle + spread) / scale)]
}

/** The smallest number of installs of each version at which these shares would no longer look like luck. Null when no app will get there. */
function installsToSettle(better: number, worse: number): number | null {
  const isEnough = (of: number) => shareRange(better * of, of)[0] > shareRange(worse * of, of)[1]
  let high = 1
  while (!isEnough(high)) if ((high *= 2) > 1e9) return null
  for (let low = high / 2; high - low > 1;) {
    const middle = Math.floor((low + high) / 2)
    if (isEnough(middle)) high = middle
    else low = middle
  }
  return high
}

/** For each page with several versions: which one leads, and whether that could be luck. */
export function testVersions(rows: Row[]): VersionTest[] {
  const pages = Map.groupBy(
    rows.filter((row) => row.credit === 'attributed' && row.network === 'website' && row.page && row.first_14_days),
    (row) => row.page!)
  return [...pages].flatMap(([page, group]) => {
    if (group.length < 2) return []
    const versions = group.map(({ page_version, first_14_days: early }) => ({
      name: page_version ?? 'no version', of: early!.installs, paid: early!.paid,
      share: early!.paid / early!.installs, range: shareRange(early!.paid, early!.installs),
    })).sort((a, b) => b.share - a.share || b.of - a.of)
    const [first, ...others] = versions as [typeof versions[number], ...typeof versions]
    const settled = others.every((other) => first.range[0] > other.range[1])
    const isEnough = versions.reduce((sum, version) => sum + version.paid, 0) >= MIN_PAYERS
    let needed: number | null = null
    if (!settled && isEnough && others.every((other) => other.share < first.share)) {
      const each = others.map((other) => [installsToSettle(first.share, other.share), Math.min(first.of, other.of) + 1] as const)
      needed = each.reduce<number | null>((most, [size, floor]) => most === null || size === null ? null : Math.max(most, size, floor), 0)
    }
    return [{ page, ahead: others[0]!.share === first.share ? null : first.name, settled, installs_needed_per_version: needed }]
  })
}

export const cents = (value: number) => Math.round(value * 100) / 100 + 0
const cut = <T>(list: T[]) => ({ kept: list.slice(0, MAX_ROWS), left: Math.max(0, list.length - MAX_ROWS) })

/** Apple's own counts for its latest finished week or month. Anonymous, so never added to the rows. */
async function appleTotals(db: Client, end: Date, prefer: 'week' | 'month') {
  const latest = (await db.query<{ period: 'week' | 'month'; day: string }>(
    `select period, max(day)::text as day from mmp.reported_totals_latest
     where reporter = 'app_store_campaign' and metric = 'installs' and period in ('week', 'month')
       and day + ('1 ' || period)::interval <= $1::timestamptz at time zone 'UTC'
     group by period order by period = $2 desc limit 1`, [end, prefer])).rows[0]
  if (!latest) return null
  const without = (await db.query<{ installs: number | null; sales_usd: number | null }>(
    `select sum(value) filter (where metric = 'installs')::float8 as installs, sum(value) filter (where metric = 'revenue')::float8 as sales_usd
     from mmp.reported_totals_latest
     where reporter = 'app_store_campaign' and campaign_id = '' and period = $1 and day = $2::date`, [latest.period, latest.day])).rows[0]!
  const pages = (await db.query<{
    page: string | null; page_version: string | null; campaign_token: string; store_clicks: number; first_downloads: number | null
    measured: number; purchases: number | null; sales_usd: number | null; proceeds_usd: number | null
  }>(
    `select t.page, t.page_version, t.campaign_token, t.clicks::int as store_clicks, t.installs::float8 as first_downloads,
       coalesce(m.installs, 0)::int as measured, t.purchases::float8 as purchases, t.revenue_usd::float8 as sales_usd,
       t.proceeds_usd::float8 as proceeds_usd
     from mmp.web_page_totals t
     left join (select page, page_version, count(*) as installs
                from mmp.install_sources i join mmp.installs d using (install_id), coalesce(d.installed_at, d.first_open_at) as downloaded
                where kind = 'new' and network = 'website' and date_trunc($1, downloaded at time zone 'UTC') = $2::date
                  and exists (select from mmp.signals s where s.install_id = i.install_id and s.source = 'web_click'
                              and s.engaged_at > downloaded - interval '1 day') -- Apple counts no later downloads
                group by 1, 2) m on m.page = t.page and m.page_version is not distinct from t.page_version
     where t.period = $1 and t.day = $2::date
     order by t.revenue_usd desc nulls last, t.installs desc nulls last, t.clicks desc, t.campaign_token`, [latest.period, latest.day])).rows
    .map(({ measured, ...page }) => {
      // More were measured than Apple says when Apple's noise runs low. Its count is the ceiling.
      const known = page.first_downloads === null ? null : Math.min(measured, page.first_downloads)
      return { ...page, of_which_measured: known, only_in_total: known === null ? null : page.first_downloads! - known }
    })
  const sum = (pick: (page: typeof pages[number]) => number | null) => pages.reduce((total, page) => total + (pick(page) ?? 0), 0)
  const list = cut(pages)
  return {
    period: latest.period, starts: latest.day,
    first_downloads: sum((page) => page.first_downloads) + (without.installs ?? 0),
    of_which_measured: sum((page) => page.of_which_measured), only_in_total: sum((page) => page.only_in_total),
    without_campaign: without.installs ?? 0,
    sales_usd: without.sales_usd === null ? null : cents(sum((page) => page.sales_usd) + without.sales_usd),
    pages: list.kept, pages_left_out: list.left,
  }
}

interface Counted {
  credit: Row['credit']; network: string | null; opened: number; trials: number; mature: number; paid: number
  early: number | null; early_unpriced: number; received: number | null; unpriced: number; views: number; clicks: number
  [dimension: string]: unknown
}

/** Which ads, pages or sources bring installs and money. Every number is explained in docs/web.md. */
export async function report(pool: pg.Pool, appId: string, { by, from, to }: ReportInput, now = new Date()) {
  const last = to ?? day(from ? Math.min(now.getTime(), time(from) + 365 * DAY) : now)
  const first = from ?? day(time(last) - 29 * DAY)
  const [start, end] = [new Date(time(first)), new Date(time(last) + DAY)]
  if (start >= end) throw new RequestError('from must not be after to')
  if (end.getTime() - start.getTime() > 366 * DAY) throw new RequestError('a report covers at most 366 days')

  return withApp(pool, appId, async (db) => {
    await db.query(`set local statement_timeout = '15s'; set local time zone 'UTC'; set local enable_nestloop = off`)
    const app = (await db.query<{
      name: string; platform: 'ios' | 'android'; has_revenuecat: boolean; tracking_since: Date | null; purchases_since: Date | null
      running_channels: string[] | null
    }>(
      `select name, platform, revenuecat_key_hash is not null as has_revenuecat,
         (select min(received_at) from mmp.installs where environment = 'production') as tracking_since,
         (select min(received_at) from mmp.revenue_events where environment = 'production') as purchases_since,
         (select rules->'running_channels' from mmp.rule_sets where activated_at <= now()
          order by activated_at desc, version desc limit 1) as running_channels
       from mmp.apps`)).rows[0]
    if (!app) throw new RequestError('unknown app')
    const counted = (await db.query<Counted>(mainQuery(by), [start, end, app.purchases_since, new Date(now.getTime() - WINDOW_DAYS * DAY)])).rows

    // Nothing recorded is only zero if purchases were arriving by then and none lacks a price.
    const knowsMoney = app.purchases_since !== null && app.purchases_since < end
    const usd = (value: number | null, unpriced: number) => value !== null ? cents(value) : knowsMoney && !unpriced ? 0 : null
    const isNew = (line: Counted) => !['existing_user', 'reinstall', 'not_linked'].includes(line.credit)
    const all = counted.map((line): Row => {
      // On iOS few web visitors can be recognised, so "none measured" says nothing about how many there were.
      const isBlind = app.platform === 'ios' && line.network === 'website' && !line.opened
      const [low, high] = line.mature ? shareRange(line.paid, line.mature) : [0, 0]
      const percent = (share: number) => Math.round(share * 1000) / 10
      return {
        credit: line.credit,
        network: line.network,
        ...Object.fromEntries(Object.keys(DIMENSIONS[by]).map((name) => [name, line[name] as string | null])),
        ...(WEB[by] && { views: line.views, store_clicks: line.clicks }),
        new_installs: isBlind ? null : isNew(line) ? line.opened : 0,
        trials: isBlind || !isNew(line) || !knowsMoney ? null : line.trials,
        revenue_received_usd: isBlind && line.received === null ? null : usd(line.received, line.unpriced),
        purchases_without_price: line.unpriced,
        first_14_days: line.mature && isNew(line) ? {
          installs: line.mature, paid: line.paid, paid_percent_range: [percent(low), percent(high)], revenue_usd: usd(line.early, line.early_unpriced),
        } : null,
      }
    })

    const opened = (...credits: Row['credit'][]) =>
      counted.filter((line) => credits.includes(line.credit)).reduce((sum, line) => sum + line.opened, 0)
    const money = (lines: Counted[]) => usd(
      lines.some((line) => line.received !== null) ? lines.reduce((sum, line) => sum + (line.received ?? 0), 0) : null,
      lines.reduce((sum, line) => sum + line.unpriced, 0))
    const totals = {
      new_installs: opened('attributed', 'organic', 'unknown', 'pending'),
      attributed: opened('attributed'), organic: opened('organic'), unknown: opened('unknown'), pending: opened('pending'),
      existing_users: opened('existing_user'), reinstalls: opened('reinstall'),
      revenue_received_usd: money(counted), revenue_not_linked_usd: money(counted.filter((line) => line.credit === 'not_linked')),
      purchases_without_price: counted.reduce((sum, line) => sum + line.unpriced, 0),
    }
    const apple = app.platform === 'ios' ? await appleTotals(db, end, end.getTime() - start.getTime() < 28 * DAY ? 'week' : 'month') : null
    const isMeasured = app.platform === 'ios' && counted.some((line) => line.network === 'website' && line.opened)
    const postbacks = app.platform === 'ios' ? await countPostbacks(db, start, end) : null
    const mature = counted.filter(isNew).reduce((sum, line) => sum + line.mature, 0)
    const payers = counted.filter(isNew).reduce((sum, line) => sum + line.paid, 0)

    const list = cut(all.toSorted((a, b) =>
      (b.revenue_received_usd ?? -Infinity) - (a.revenue_received_usd ?? -Infinity) || (b.new_installs ?? -1) - (a.new_installs ?? -1)
      || (b.store_clicks ?? 0) - (a.store_clicks ?? 0) || (b.views ?? 0) - (a.views ?? 0)))

    const notes = [
      !app.tracking_since && 'No install has arrived yet, so installs are not measured. That is different from having none.',
      app.tracking_since && app.tracking_since > start
        && `Installs are known only since ${day(app.tracking_since)}. Earlier ones are missing, not zero.`,
      !app.has_revenuecat && !app.purchases_since ? 'Purchases are not connected, so there is no revenue to show. See docs/revenue.md.'
        : !app.purchases_since ? 'RevenueCat is connected, but no real purchase has arrived yet.'
          : app.purchases_since > start && `Purchases are known only since ${day(app.purchases_since)}.`,
      totals.unknown > 0 && `${totals.unknown} of ${totals.new_installs} new installs have an unknown source. They are not organic: something that `
        + `could have sent them gave no clear answer.${app.running_channels?.length ? ` Running, by the rules: ${app.running_channels.join(', ')}.` : ''}`,
      totals.revenue_not_linked_usd ? `$${totals.revenue_not_linked_usd} of $${totals.revenue_received_usd} is linked to no install.` : false,
      totals.purchases_without_price > 0 && `${totals.purchases_without_price} purchases or refunds came without a price, so the true revenue differs from what is shown.`,
      app.purchases_since && !mature ? `No new install here is ${WINDOW_DAYS} days old with purchases connected, so sources cannot be compared by what they earn yet.`
        : app.purchases_since && payers < MIN_PAYERS && `Of ${mature} new installs at least ${WINDOW_DAYS} days old, ${payers} paid in their first ${WINDOW_DAYS} days. That is too few to rank anything.`,
      app.platform === 'ios' && (apple
        ? 'For website visitors on iOS see "apple", which covers its own dates. An empty number means Apple gave none, not zero.'
        : `Apple has reported no finished week or month up to ${last}, so ${isMeasured ? 'how many installs the website brought is' : 'installs from the website are'} not known.`),
      isMeasured && 'On iOS the website rows hold only visitors who pasted the link in the app or signed in on both sides. The rest could not be recognised.',
      apple && apple.sales_usd === null && "Apple's sales for that period have not arrived yet.",
      postbacks && 'Apple\'s postbacks are under "apple_postbacks", by the day they arrived, which is days after the install. '
        + 'They are anonymous, and the same installs can be in the rows, so the two are never added together.',
      by === 'version' && 'Versions may have run on different dates, so season or traffic can explain a difference.',
    ].filter((note) => typeof note === 'string')

    return {
      app: { name: app.name, platform: app.platform }, by, from: first, to: last, notes, totals,
      rows: list.kept, rows_left_out: list.left,
      ...(by === 'version' && { version_tests: testVersions(all) }),
      apple,
      apple_postbacks: postbacks && { ...postbacks, rows: cut(postbacks.rows).kept, rows_left_out: cut(postbacks.rows).left },
    }
  })
}
