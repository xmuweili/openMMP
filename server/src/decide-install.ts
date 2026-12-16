import type pg from 'pg'
import { decide, type Install, type Rules, type Signal } from '@openmmp/engine'
import { withApp } from './db.ts'

/** Decides one install under the app's active rules and stores the receipt. */
export function decideInstall(pool: pg.Pool, appId: string, installId: string): Promise<void> {
  return withApp(pool, appId, async (db) => {
    // Two decisions at once could let the one that read fewer signals write last.
    await db.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [`${appId}/${installId}`])
    const install = (await db.query<Install>(
      `select platform, first_open_at from mmp.installs join mmp.apps using (app_id) where install_id = $1`, [installId])).rows[0]
    if (!install) return // deleted since the job was queued
    const ruleSet = (await db.query<{ rule_set_id: string; rules: Rules }>(
      `select rule_set_id, rules from mmp.rule_sets where activated_at <= now()
       order by activated_at desc, version desc limit 1`)).rows[0]
    if (!ruleSet) throw new Error('the app has no active rules')
    // Ordering and tie-breaks need a number, and bigint arrives as a string.
    const signals = (await db.query<Signal>(
      `select signal_id::float8 as signal_id, source, method, status, engagement, engaged_at, network, campaign_id, campaign
       from mmp.signals where install_id = $1`, [installId])).rows

    const { receipt, winner } = decide(install, signals, ruleSet.rules)
    await db.query(
      `insert into mmp.attributions
         (app_id, install_id, rule_set_id, outcome, winning_signal_id, network, campaign_id, campaign, receipt)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       on conflict (app_id, install_id, rule_set_id) do update set
         outcome = excluded.outcome, winning_signal_id = excluded.winning_signal_id, network = excluded.network,
         campaign_id = excluded.campaign_id, campaign = excluded.campaign, receipt = excluded.receipt, decided_at = now()`,
      [appId, installId, ruleSet.rule_set_id, receipt.outcome, winner?.signal_id ?? null,
        winner?.network ?? null, winner?.campaign_id ?? null, winner?.campaign ?? null, JSON.stringify(receipt)])
  })
}
