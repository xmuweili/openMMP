import type pg from 'pg'
import { z } from 'zod'
import { withSnapshot, type Client } from './db.ts'
import { DAY, day, time, UNPRICED } from './reports.ts'
import { RequestError } from './turns.ts'

/** Apple's counts for a day are final two days later. */
const APPLE_DAYS = 2

export const reconcileInput = z.strictObject({
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  revenuecat_revenue_usd: z.number().min(-1e9).max(1e9).optional()
    .describe("Revenue from RevenueCat's Revenue chart for these days, in USD. Only a number the user gave you"),
  apple_ads_installs: z.int().min(0).max(1e9).optional()
    .describe('Installs (Total) from Apple Ads for these days. Only a number the user gave you'),
  // Not an offset or an abbreviation: Postgres reads the sign of the first the other way round.
  apple_ads_time_zone: z.string().max(64).regex(/^(UTC|[A-Za-z_]+\/[\w+/-]+)$/, 'must be UTC or a name such as America/New_York').optional()
    .describe('The time zone Apple Ads showed them in: UTC, or a name such as America/New_York'),
  apple_ads_campaign: z.string().regex(/^\d{1,20}$/, 'must be a campaign ID').optional()
    .describe('Campaign ID, to compare one Apple Ads campaign'),
})
export type ReconcileInput = z.infer<typeof reconcileInput>

/** Why one side counts something and the other does not. Only what a stored record shows; docs/reconcile.md lists the rest. */
const CAUSES = {
  test_install: 'The customer is known only from a test build.',
  existing_user: 'Had the app before it contained the SDK, so no source is credited.',
  reinstall: 'Had the app before, deleted it and came back, so no source is credited.',
  not_linked: 'Paid, but no install is known for the customer.',
  outranked: 'Apple said yes, but the rules gave the install to another source.',
  rejected: 'Apple said yes, but the rules do not accept it, for example because the ad was too long before.',
  undetermined: 'Apple said yes, but without a date or kind that the rules could check.',
  pending: "Not decided yet with Apple's answer.",
  time_zone: 'Falls in these days in one time zone and outside them in the other.',
  opened_on_another_day: 'Downloaded and first opened on different sides of the start or end. Apple counts the download, openMMP the first open.',
  before_the_sdk: 'Downloaded on days before the first install ever reached openMMP.',
  other_store: 'Sold outside the App Store.',
} as const
type Cause = keyof typeof CAUSES

/** What each side counts of the same installs or payments. Whole numbers, so that nothing is lost in adding up. */
interface Line { cause: Cause | null; theirs: number; ours: number }

export interface Comparison {
  compare: string
  unit: 'installs' | 'usd'
  theirs: { name: string; total: number }
  ours: { name: string; total: number }
  /** Theirs less ours. Everywhere, plus means that they have more. */
  gap: number
  causes: { cause: Cause; means: string; theirs: number; ours: number; gap: number }[]
  /** Null when theirs is only what reached openMMP: then nothing could be left over, and that is not a finding. */
  unexplained: { gap: number; percent_of_theirs: number | null } | null
  /** What the records say about the unexplained part without proving how much of it they explain. */
  clues: string[]
}

const TEN_THOUSANDTHS = 10_000
const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

/**
 * Every line has one cause, or none when both sides count it. So the causes cannot overlap, and
 * they add up to the gap once the part of their total that no line accounts for is called unexplained.
 */
function compare(
  title: string, unit: Comparison['unit'], theirs: { name: string; total?: number | undefined }, ours: string, lines: Line[], clues: (string | false)[],
): Comparison {
  const scale = unit === 'usd' ? TEN_THOUSANDTHS : 1
  const show = (value: number) => value / scale + 0
  const sum = (side: 'theirs' | 'ours') => lines.reduce((total, line) => total + line[side], 0)
  const total = theirs.total === undefined ? sum('theirs') : Math.round(theirs.total * scale)
  const left = total - sum('theirs')
  return {
    compare: title, unit,
    theirs: { name: theirs.name, total: show(total) }, ours: { name: ours, total: show(sum('ours')) },
    gap: show(total - sum('ours')),
    causes: lines.flatMap((line) => line.cause && (line.theirs || line.ours) ? [{
      cause: line.cause, means: CAUSES[line.cause], theirs: show(line.theirs), ours: show(line.ours), gap: show(line.theirs - line.ours),
    }] : []).sort((a, b) => Math.abs(b.gap) - Math.abs(a.gap)),
    unexplained: theirs.total === undefined ? null : { gap: show(left), percent_of_theirs: total ? Math.round(left / total * 1000) / 10 + 0 : null },
    clues: clues.filter((clue) => clue !== false),
  }
}

// Every real install with the day it was downloaded, as the phone tells it. Test builds do not come from the App Store.
const PEOPLE = `
  people as materialized (
    select s.install_id, s.kind, s.rules_version, i.first_open_at as opened, coalesce(i.installed_at, i.first_open_at) as downloaded, i.installed_at is null as is_undated
    from mmp.install_sources s join mmp.installs i using (install_id))`

interface AppleDay { day: string; metric: string; value: number }
interface Period { start: Date; end: Date; first: string; last: string }

/** Apple's totals for the app, or why they cannot be compared. They must be final for the whole period. */
async function appleDays(db: Client, { first, last }: Period, metrics: string[]): Promise<string | { rows: AppleDay[]; missing: string | false }> {
  const final = `reporter = 'app_store' and period = 'day' and as_of >= day + ${APPLE_DAYS}`
  // Apple may make no sales report for days without sales, so how far its reports reach is asked of downloads too.
  const reach = (await db.query<{ first: string; last: string; has_any: boolean }>(
    `select min(day)::text as first, max(day)::text as last, bool_or(metric = any($1)) as has_any from mmp.reported_totals_latest where ${final}`, [metrics])).rows[0]!
  if (!reach.has_any) return 'Apple has sent no totals for the app yet. They come with the import in docs/web.md, part 4.'
  if (first < reach.first || last > reach.last) return `Apple's totals are complete from ${reach.first} to ${reach.last}. Choose days within that.`
  const { rows } = await db.query<AppleDay>(
    `select day::text, metric, value::float8 as value from mmp.reported_totals_latest where ${final} and metric = any($1) and day between $2 and $3`, [metrics, first, last])
  const missing = (time(last) - time(first)) / DAY + 1 - new Set(rows.map((row) => row.day)).size
  return { rows, missing: missing > 0 && `Apple's numbers lack ${count(missing, 'day')} of these. Either nothing happened then, or a report was not imported.` }
}

async function downloads(db: Client, period: Period, trackingSince: Date) {
  const apple = await appleDays(db, period, ['installs', 'redownloads'])
  if (typeof apple === 'string') return apple
  const began = day(trackingSince)
  const lines = (await db.query<Line & { undated: number; early: number }>(
    `with ${PEOPLE}, sides as (
       select *, downloaded >= $1 and downloaded < $2 as is_theirs, kind = 'new' and opened >= $1 and opened < $2 as is_ours from people)
     select case when is_theirs and kind <> 'new' then kind when is_theirs <> is_ours then 'opened_on_another_day' end as cause,
       count(*) filter (where is_theirs)::int as theirs, count(*) filter (where is_ours)::int as ours,
       count(*) filter (where is_undated)::int as undated,
       count(*) filter (where is_theirs and downloaded < $3::date)::int as early
     from sides where is_theirs or is_ours group by 1`, [period.start, period.end, began])).rows
  const total = (pick: (row: AppleDay) => boolean) => apple.rows.reduce((sum, row) => sum + (pick(row) ? row.value : 0), 0)
  // Nothing could be measured on days before the first install arrived. People of those days who opened the app later have a line already.
  const early = total((row) => row.day < began) - lines.reduce((sum, line) => sum + line.early, 0)
  const undated = lines.reduce((sum, line) => sum + line.undated, 0)
  return compare('downloads', 'installs',
    { name: `Apple's downloads: ${total((row) => row.metric === 'installs')} first-time and ${total((row) => row.metric === 'redownloads')} again`, total: total(() => true) },
    'new installs in openMMP', [...lines, { cause: 'before_the_sdk', theirs: Math.max(0, early), ours: 0 }],
    [apple.missing, undated > 0 && `${count(undated, 'install')} came without a download date, so the first open stands in for it.`])
}

async function appleAds(db: Client, { start, end, first, last }: Period, input: ReconcileInput) {
  const { apple_ads_installs: given, apple_ads_time_zone: zone = 'UTC', apple_ads_campaign: campaign = null } = input
  const theirs = (await db.query<{ start: Date; end: Date }>(
    `select $1::date::timestamp at time zone $3 as start, ($2::date + 1)::timestamp at time zone $3 as end`, [first, last, zone])).rows[0]!
  const lines = (await db.query<Line>(
    `with ${PEOPLE}, claims as ( -- what Apple told the phones, and what the rules in force made of it
       select distinct on (s.install_id) s.install_id, s.campaign_id, a.winning_signal_id is not distinct from s.signal_id as has_won,
         (select one->>'verdict' from jsonb_array_elements(a.receipt->'considered') one where (one->>'signal_id')::bigint = s.signal_id) as verdict
       from mmp.signals s join people p using (install_id)
       left join mmp.rule_sets r on r.version = p.rules_version
       left join mmp.attributions a on a.install_id = s.install_id and a.rule_set_id = r.rule_set_id
       where s.source = 'apple_adservices' and s.status = 'match'
       order by s.install_id, has_won desc, s.signal_id desc
     ), sides as (
       select *, downloaded >= $3 and downloaded < $4 as is_theirs, downloaded >= $1 and downloaded < $2 as is_downloaded,
         kind = 'new' and has_won and opened >= $1 and opened < $2 as is_ours
       from people join claims using (install_id) where $5::text is null or campaign_id = $5)
     select case
         when is_theirs and kind <> 'new' then kind
         when is_theirs and not has_won then case when verdict in ('outranked', 'rejected', 'undetermined') then verdict else 'pending' end
         when is_theirs <> is_ours then case when is_downloaded = is_ours then 'time_zone' else 'opened_on_another_day' end
       end as cause, count(*) filter (where is_theirs)::int as theirs, count(*) filter (where is_ours)::int as ours
     from sides where is_theirs or is_ours group by 1`, [start, end, theirs.start, theirs.end, campaign])).rows
  const { silent, has_any: hasAny } = (await db.query<{ silent: number; has_any: boolean }>(
    `with ${PEOPLE}, answered as materialized (select distinct install_id from mmp.signals where source = 'apple_adservices' and status <> 'error')
     select count(*)::int as silent, exists (select from answered) as has_any
     from people left join answered a using (install_id) where a.install_id is null and downloaded >= $1 and downloaded < $2`, [theirs.start, theirs.end])).rows[0]!
  if (given === undefined && !hasAny) return 'Apple has not said yes or no about any install.'
  // Apple also says yes to someone who comes back within 30 days of an ad, without a new one. Whether Apple Ads counts that is not
  // documented, so beside its own total such a yes proves nothing.
  const back = given === undefined ? 0 : lines.find((line) => line.cause === 'reinstall')?.theirs ?? 0
  return compare(campaign ? `apple_ads campaign ${campaign}` : 'apple_ads', 'installs',
    { name: given === undefined ? 'installs Apple said yes for, when their phones asked' : `the number given for Apple Ads, days in ${zone}`, total: given },
    'new installs credited to Apple Ads', back ? lines.filter((line) => line.cause !== 'reinstall') : lines,
    [
      silent > 0 && `Apple gave no yes or no for ${count(silent, 'install')} that began in these days${campaign ? ', of any campaign' : ''}.`,
      back > 0 && `Apple said yes for ${count(back, 'reinstall')}. It can repeat the yes of the first install, so Apple Ads may not count them.`,
    ])
}

const AMOUNT = `coalesce(round(sum(r.amount_usd) * ${TEN_THOUSANDTHS}), 0)::float8`

async function revenue(db: Client, { start, end }: Period, given: number | undefined, clues: (string | false)[]) {
  const lines = (await db.query<Line>(
    `with sources as materialized (select install_id, kind from mmp.install_sources)
     select case when r.install_id is null then 'not_linked' when s.kind is null then 'test_install' when s.kind <> 'new' then s.kind end as cause,
       ${AMOUNT} as theirs, case when s.kind = 'new' then ${AMOUNT} else 0 end as ours
     from mmp.revenue r left join sources s using (install_id)
     where r.environment = 'production' and r.occurred_at >= $1 and r.occurred_at < $2 group by 1, s.kind`, [start, end])).rows
  return compare('revenue', 'usd', { name: given === undefined ? 'what RevenueCat sent openMMP' : 'the number given for RevenueCat', total: given },
    'revenue from new installs, which the report shows by source', lines, clues)
}

async function appStoreSales(db: Client, period: Period, clues: (string | false)[]) {
  const apple = await appleDays(db, period, ['revenue'])
  if (typeof apple === 'string') return apple
  const lines = (await db.query<Line & { foreign_usd: number }>(
    `with r as (
       select *, raw->>'store' not in ('APP_STORE', 'MAC_APP_STORE') as is_other from mmp.revenue_events
       where environment = 'production' and occurred_at >= $1 and occurred_at < $2)
     select case when is_other then 'other_store' end as cause, case when is_other then 0 else ${AMOUNT} end as theirs, ${AMOUNT} as ours,
       coalesce(sum(abs(amount_usd)) filter (where currency <> 'USD'), 0)::float8 as foreign_usd
     from r group by is_other`, [period.start, period.end])).rows
  const foreign = Math.round(lines.reduce((sum, line) => sum + (line.cause ? 0 : line.foreign_usd), 0))
  return compare('app_store_sales', 'usd', { name: "Apple's sales in the App Store", total: apple.rows.reduce((sum, row) => sum + row.value, 0) },
    'what RevenueCat sent openMMP', lines,
    [apple.missing, foreign > 0 && `About $${foreign} was paid in other currencies, and Apple and RevenueCat each convert them in their own way.`, ...clues])
}

/** Puts openMMP's numbers beside what Apple and RevenueCat count, and sorts the gap into causes. Explained in docs/reconcile.md. */
export async function reconcile(pool: pg.Pool, appId: string, input: ReconcileInput, now = new Date()) {
  const { revenuecat_revenue_usd: usd, apple_ads_installs: installs, apple_ads_time_zone: zone, apple_ads_campaign: campaign } = input
  if ((usd !== undefined || installs !== undefined) && !(input.from && input.to)) throw new RequestError('give from and to: the days the number is for')
  if ((installs === undefined) !== (zone === undefined)) {
    throw new RequestError('give apple_ads_installs and apple_ads_time_zone together: UTC if you chose it in Apple Ads, otherwise the time zone of the account')
  }
  const last = input.to ?? day(now.getTime() - (APPLE_DAYS + 1) * DAY)
  const first = input.from ?? day(time(last) - 29 * DAY)
  const period = { first, last, start: new Date(time(first)), end: new Date(time(last) + DAY) }
  if (period.start >= period.end) throw new RequestError('from must not be after to')
  if (period.end.getTime() - period.start.getTime() > 366 * DAY) throw new RequestError('a comparison covers at most 366 days')

  return withSnapshot(pool, appId, async (db) => {
    await db.query(`set local statement_timeout = '15s'; set local time zone 'UTC'; set local enable_nestloop = off`)
    const app = (await db.query<{ name: string; platform: 'ios' | 'android'; tracking_since: Date | null; purchases_since: Date | null; unpriced: number }>(
      `select name, platform, (select min(received_at) from mmp.installs where environment = 'production') as tracking_since,
         (select min(received_at) from mmp.revenue_events where environment = 'production') as purchases_since,
         (select count(*)::int from mmp.revenue_events r
          where r.environment = 'production' and r.occurred_at >= $1 and r.occurred_at < $2 and ${UNPRICED}) as unpriced
       from mmp.apps`, [period.start, period.end])).rows[0]
    if (!app) throw new RequestError('unknown app')
    const { platform, tracking_since: tracking, purchases_since: purchases, unpriced } = app
    const isIos = platform === 'ios'
    if (!isIos && (installs !== undefined || campaign)) throw new RequestError('Apple Ads has no installs for an Android app')
    if (zone && !(await db.query('select from pg_timezone_names where lower(name) = lower($1)', [zone])).rowCount) throw new RequestError(`unknown time zone ${zone}`)

    const noInstall = 'No real install had reached openMMP by then.'
    const noPurchase = 'No real purchase had reached openMMP by then.'
    const isTracking = tracking && tracking < period.end
    const isSelling = purchases && purchases < period.end
    const clues = [
      isSelling && purchases > period.start && `The first purchase reached openMMP on ${day(purchases)}. Earlier ones are missing.`,
      unpriced > 0 && `${count(unpriced, 'purchase or refund', 'purchases or refunds')} without a price, counted as nothing here.`,
    ].filter((clue) => typeof clue === 'string')
    const results = {
      ...(isIos && {
        downloads: isTracking ? await downloads(db, period, tracking) : noInstall,
        apple_ads: isTracking ? await appleAds(db, period, input) : noInstall,
      }),
      revenue: isSelling ? await revenue(db, period, usd, clues) : noPurchase,
      ...(isIos && { app_store_sales: isSelling ? await appStoreSales(db, period, clues) : noPurchase }),
    }
    const notes = [
      'gap is theirs less ours, so plus means they have more. The causes and what is unexplained add up to it exactly.',
      'unexplained is what remains after setting plus against minus, so even a small one can hide several things. clues are facts that may be part of it, not proof. '
        + 'Usual reasons that nothing here can prove are in docs/reconcile.md.',
      now < period.end && 'These days are not over yet, so every number can still change.',
      typeof results.revenue === 'object' && usd === undefined
        && "revenue covers only what RevenueCat sent. To find what never arrived, give the total of its Revenue chart.",
      typeof results.apple_ads === 'object' && installs === undefined
        && 'apple_ads covers only installs that reached openMMP. To find what never arrived, give Installs (Total) from Apple Ads.',
      !isIos && "Google Play's own numbers are not imported, so on Android only revenue is compared.",
    ].filter((note) => typeof note === 'string')
    return {
      app: { name: app.name, platform }, from: first, to: last, notes,
      comparisons: Object.values(results).filter((one) => typeof one === 'object'),
      not_compared: Object.entries(results).flatMap(([what, why]) => typeof why === 'string' ? [{ compare: what, why }] : []),
    }
  })
}
