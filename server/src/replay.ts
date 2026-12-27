import type pg from 'pg'
import { formatRules, parseRules, RulesError, type Receipt, type Rules } from '@openmmp/engine'
import { withApp, withSnapshot } from './db.ts'
import { decideInstalls, liveRules } from './decide-install.ts'
import { cents, UNPRICED } from './reports.ts'
import { RequestError } from './turns.ts'

const BATCH = 1000
const MAX_MOVES = 20
const EXAMPLES = 2

interface Credit {
  outcome: 'attributed' | 'organic' | 'unknown'
  network: string | null
  campaign_id: string | null
  campaign: string | null
}
interface Money { installs: number; usd: number | null; unpriced: number }
interface Move extends Money { from: Credit; to: Credit; examples: string[] }
type Line = Omit<Credit, 'outcome'> & { outcome: Credit['outcome'] | 'pending'; install_id: string; usd: number | null; unpriced: number }

/** Networks rename campaigns: one ID is one campaign, whatever its name. */
const key = ({ outcome, network, campaign_id, campaign }: Credit) => JSON.stringify([outcome, network, campaign_id, campaign_id ? null : campaign])

const why = ({ considered, unanswered }: Receipt) => [
  ...considered.map(({ source, verdict, reason }) => `${source} ${verdict}: ${reason}`),
  ...unanswered.map(({ channel, reason }) => `${channel} unanswered: ${reason}`),
]

const nothing = (): Money => ({ installs: 0, usd: null, unpriced: 0 })
function add(sum: Money, { usd, unpriced }: Line) {
  sum.installs++
  if (usd !== null) sum.usd = (sum.usd ?? 0) + usd
  sum.unpriced += unpriced
}

function read(yaml: string): Rules {
  try {
    return parseRules(yaml)
  } catch (error) {
    throw error instanceof RulesError ? new RequestError(`rules: ${error.message}`) : error
  }
}

/** The rules in force, as openmmp.yaml. */
export const showLive = (pool: pg.Pool, appId: string) => withApp(pool, appId, async (db) => {
  const { version, rules } = await liveRules(db, appId)
  return { live: { version, rules: formatRules(rules) } }
})

/** What other rules would move in the report. Decides everything again beside the live results, in a transaction that cannot write. */
export async function preview(pool: pg.Pool, appId: string, yaml: string, { maxMs }: { maxMs?: number } = {}) {
  const rules = read(yaml)
  const giveUpAt = Date.now() + (maxMs ?? Infinity)
  return withSnapshot(pool, appId, async (db) => {
    await db.query(`set local statement_timeout = ${maxMs ?? 0}; set local enable_nestloop = off; set local cursor_tuple_fraction = 1`)
    const live = await liveRules(db, appId)
    const knowsMoney = !!(await db.query(`select from mmp.revenue_events where environment = 'production' limit 1`)).rowCount
    // Only new installs, because the report credits no others to a source. A
    // cursor, because all of them at once might not fit in memory. "materialized",
    // because filtering the view itself can make Postgres work out its first line
    // again for every install.
    await db.query(
      `declare line no scroll cursor for
       with people as materialized (
         select install_id, kind, outcome, network, campaign_id, campaign from mmp.install_sources
       ), money as (
         select r.install_id, sum(r.amount_usd)::float8 as usd, (count(*) filter (where ${UNPRICED}))::int as unpriced
         from mmp.revenue r where r.environment = 'production' and r.install_id is not null group by 1)
       select install_id, outcome, network, campaign_id, campaign, usd, coalesce(unpriced, 0) as unpriced
       from people left join money using (install_id)
       where kind = 'new' order by install_id`)

    const outcomes = { attributed: { now: 0, new: 0 }, organic: { now: 0, new: 0 }, unknown: { now: 0, new: 0 } }
    const [all, moved] = [nothing(), nothing()]
    const moves = new Map<string, Move>()
    let pending = 0
    for (;;) {
      if (Date.now() > giveUpAt) throw new RequestError('there are too many installs to do this here; the owner can preview with a command, which has no time limit (docs/rules.md)')
      const lines = (await db.query<Line>(`fetch ${BATCH} from line`)).rows
      if (lines.length === 0) break
      const decided = await decideInstalls(db, appId, lines.map((line) => line.install_id), rules)
      for (const [index, line] of lines.entries()) {
        const { receipt, winner } = decided[index]! // both are ordered by install
        if (line.outcome === 'pending') { pending++; continue }
        const from: Credit = { outcome: line.outcome, network: line.network, campaign_id: line.campaign_id, campaign: line.campaign }
        const to: Credit = { outcome: receipt.outcome, network: winner?.network ?? null, campaign_id: winner?.campaign_id ?? null, campaign: winner?.campaign ?? null }
        outcomes[from.outcome].now++
        outcomes[to.outcome].new++
        add(all, line)
        const [a, b] = [key(from), key(to)]
        if (a === b) continue
        add(moved, line)
        const move = moves.get(a + b) ?? { from, to, ...nothing(), examples: [] }
        moves.set(a + b, move)
        add(move, line)
        if (move.examples.length < EXAMPLES) move.examples.push(line.install_id)
      }
    }

    const largest = [...moves.values()].sort((a, b) => b.installs - a.installs || Math.abs(b.usd ?? 0) - Math.abs(a.usd ?? 0))
    const kept = largest.slice(0, MAX_MOVES)
    const ids = kept.flatMap((move) => move.examples)
    const before = new Map((await db.query<{ install_id: string; receipt: Receipt }>(
      `select distinct on (a.install_id) a.install_id, a.receipt from mmp.attributions a join mmp.rule_sets r using (app_id, rule_set_id)
       where a.install_id = any($1::uuid[]) and r.activated_at <= now() order by a.install_id, r.activated_at desc, r.version desc`, [ids])).rows.map((row) => [row.install_id, row.receipt]))
    const after = new Map((await decideInstalls(db, appId, ids, rules)).map((one) => [one.install_id, one.receipt]))

    // As in the report: nothing recorded is only zero if purchases are arriving and none lacks a price.
    const money = ({ installs, usd, unpriced }: Money) => ({
      installs, revenue_usd: usd !== null ? cents(usd) : knowsMoney && !unpriced ? 0 : null, purchases_without_price: unpriced,
    })
    const notes = [
      all.installs === 0 ? 'No new install has been decided yet, so this says nothing about these rules.' : moved.installs === 0 && 'Nothing would move.',
      pending > 0 && `${pending} new installs are waiting for their first decision and are not counted here.`,
      !knowsMoney && 'No real purchase has arrived, so the money that would move is not known.',
      moved.unpriced > 0 && `${moved.unpriced} purchases or refunds of installs that would move came without a price, so the true revenue differs from what is shown.`,
    ].filter((note) => typeof note === 'string')
    return {
      live: { version: live.version, rules: formatRules(live.rules) }, new_rules: formatRules(rules), notes,
      counted: money(all), moved: money(moved), outcomes,
      moves: kept.map(({ from, to, examples, ...sum }) => ({
        from, to, ...money(sum),
        examples: examples.map((id) => ({ install_id: id, now: why(before.get(id)!), new: why(after.get(id)!) })),
      })),
      moves_left_out: largest.length - kept.length,
    }
  })
}
