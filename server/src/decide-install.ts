import type pg from 'pg'
import { decide, type Decision, type Install, type Rules, type Signal } from '@openmmp/engine'
import { withApp, type Client } from './db.ts'

export interface RuleSet {
  rule_set_id: string
  version: number
  rules: Rules
}

/** Not now(): that is when the transaction began, which can be before it had to wait for these rules to take over. */
export async function liveRules(db: Client, appId: string): Promise<RuleSet> {
  const live = (await db.query<RuleSet>(
    `select rule_set_id, version, rules from mmp.rule_sets where app_id = $1 and activated_at <= clock_timestamp()
     order by activated_at desc, version desc limit 1`, [appId])).rows[0]
  if (!live) throw new Error('the app has no active rules')
  return live
}

export type Decided = Decision & { install_id: string }

/**
 * Decides installs from what is stored about them. Live decisions, previews and new rules all come through here, so they cannot differ.
 * `forPhone` leaves out what is known only from a user ID; see the attribution endpoint in api.ts.
 * A match by user ID counts only for that user's first install, whichever phone signed in first.
 */
export async function decideInstalls(db: Client, appId: string, ids: string[], rules: Rules, forPhone = false): Promise<Decided[]> {
  const installs = (await db.query<Install & { install_id: string }>(
    `select install_id, platform, first_open_at from mmp.installs join mmp.apps using (app_id)
     where app_id = $1 and install_id = any($2::uuid[]) order by install_id`, [appId, ids])).rows
  // Ordering and tie-breaks need a number, and bigint arrives as a string.
  const signals = Map.groupBy((await db.query<Signal & { install_id: string }>(
    `select install_id, signal_id::float8 as signal_id, source, method, status, engagement, engaged_at, network, campaign_id, campaign
     from mmp.signals s where app_id = $1 and install_id = any($2::uuid[]) and (method is distinct from 'account' or not $3 and not exists (
       select from mmp.install_users u join mmp.installs o using (app_id, install_id) join mmp.installs i on i.app_id = s.app_id and i.install_id = s.install_id
       where u.app_id = s.app_id and u.user_id = s.raw->>'user_id' and o.environment = i.environment
         and (o.first_open_at, o.install_id) < (i.first_open_at, i.install_id)))`, [appId, ids, forPhone])).rows, (signal) => signal.install_id)
  return installs.map((install) => ({ install_id: install.install_id, ...decide(install, signals.get(install.install_id) ?? [], rules) }))
}

export async function saveDecisions(db: Client, appId: string, ruleSetId: string, decided: Decided[]): Promise<void> {
  await db.query(
    `insert into mmp.attributions
       (app_id, install_id, rule_set_id, outcome, winning_signal_id, network, campaign_id, campaign, receipt)
     select $1, d.install_id, $2, d.outcome, d.winning_signal_id, d.network, d.campaign_id, d.campaign, d.receipt
     from jsonb_to_recordset($3::jsonb) as d (install_id uuid, outcome text, winning_signal_id bigint, network text,
       campaign_id text, campaign text, receipt jsonb)
     on conflict (app_id, install_id, rule_set_id) do update set
       outcome = excluded.outcome, winning_signal_id = excluded.winning_signal_id, network = excluded.network,
       campaign_id = excluded.campaign_id, campaign = excluded.campaign, receipt = excluded.receipt, decided_at = now()`,
    [appId, ruleSetId, JSON.stringify(decided.map(({ install_id, receipt, winner }) => ({
      install_id, outcome: receipt.outcome, winning_signal_id: winner?.signal_id, network: winner?.network,
      campaign_id: winner?.campaign_id, campaign: winner?.campaign, receipt,
    })))])
}

/** Decides one install under the app's active rules and stores the receipt. */
export function decideInstall(pool: pg.Pool, appId: string, installId: string): Promise<void> {
  return withApp(pool, appId, async (db) => {
    // Waits while new rules are being put in force (activate-rules.ts), so that no signal is judged by the old ones only.
    await db.query('select pg_advisory_xact_lock_shared(hashtextextended($1, 0))', [appId])
    // Two decisions at once could let the one that read fewer signals write last.
    await db.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [`${appId}/${installId}`])
    const { rule_set_id, rules } = await liveRules(db, appId)
    await saveDecisions(db, appId, rule_set_id, await decideInstalls(db, appId, [installId], rules)) // none, if deleted since
  })
}
