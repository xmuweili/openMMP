import type pg from 'pg'
import type { Rules } from '@openmmp/engine'
import { decideInstalls, liveRules, saveDecisions } from './decide-install.ts'

const BATCH = 1000

/**
 * Puts new rules in force, for past installs too. All in one transaction, so
 * everyone sees the old results until it ends and the new ones after, and if it
 * stops halfway nothing has changed. Runs as the database's owner: the server's
 * own role may not write rules.
 */
export async function activateRules(pool: pg.Pool, appId: string, rules: Rules): Promise<{ version: number; replaced: number }> {
  const db = await pool.connect()
  try {
    await db.query('begin')
    // Waits for this app's decisions under way and holds up new ones until the end. Every signal
    // queues a decision, so what arrives meanwhile is decided afterwards, by the new rules.
    await db.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [appId])
    const live = await liveRules(db, appId)
    const next = (await db.query<{ rule_set_id: string; version: number }>(
      `insert into mmp.rule_sets (app_id, version, rules) select $1, max(version) + 1, $2 from mmp.rule_sets where app_id = $1
       returning rule_set_id, version`, [appId, JSON.stringify(rules)])).rows[0]!

    for (let last = '00000000-0000-0000-0000-000000000000'; ;) {
      // Locked, so that nobody deletes an install between reading and writing it.
      const ids = (await db.query<{ install_id: string }>(
        `select install_id from mmp.installs where app_id = $1 and install_id > $2 order by install_id limit ${BATCH} for key share`,
        [appId, last])).rows.map((row) => row.install_id)
      if (ids.length === 0) break
      await saveDecisions(db, appId, next.rule_set_id, await decideInstalls(db, appId, ids, rules))
      last = ids.at(-1)!
    }

    // The results just replaced stay, for queries that began before this ends.
    // Older ones can be worked out again and would slow down every report. Not
    // before the loop: someone deleting an install could then wait for us and we for them.
    await db.query('delete from mmp.attributions where app_id = $1 and rule_set_id not in ($2, $3)', [appId, live.rule_set_id, next.rule_set_id])
    // Last, so that a report under way keeps to the old rules throughout.
    await db.query('update mmp.rule_sets set activated_at = clock_timestamp() where rule_set_id = $1', [next.rule_set_id])
    await db.query('commit')
    return { version: next.version, replaced: live.version }
  } finally {
    db.release(true) // closes the connection, which undoes whatever was not committed
  }
}
