// Apple's App Store analytics reports: downloads and sales by campaign token.
// https://developer.apple.com/documentation/analytics-reports
import { sign } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import type pg from 'pg'
import { withApp } from './db.ts'

export interface AppleKey {
  keyId: string
  issuerId: string
  /** The .p8 file's contents. */
  privateKey: string
}

const API = 'https://api.appstoreconnect.apple.com'

interface Resource<A> { id: string; attributes: A }

export class AppleAnalytics {
  readonly #key: AppleKey
  readonly #fetch: typeof fetch
  #token: { value: string; until: number } | undefined

  constructor(key: AppleKey, fetcher: typeof fetch = fetch) {
    this.#key = key
    this.#fetch = fetcher
  }

  #authorization(): string {
    const now = Math.floor(Date.now() / 1000)
    if (!this.#token || this.#token.until < now + 60) {
      const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
      const until = now + 15 * 60 // Apple allows 20 minutes
      const unsigned = `${part({ alg: 'ES256', kid: this.#key.keyId, typ: 'JWT' })}.${part({ iss: this.#key.issuerId, iat: now, exp: until, aud: 'appstoreconnect-v1' })}`
      const signature = sign('sha256', Buffer.from(unsigned), { key: this.#key.privateKey, dsaEncoding: 'ieee-p1363' })
      this.#token = { value: `${unsigned}.${signature.toString('base64url')}`, until }
    }
    return `Bearer ${this.#token.value}`
  }

  async #call(url: URL, body?: object): Promise<any> {
    // Page links come from responses; the key must never follow one elsewhere.
    if (url.origin !== API) throw new Error(`Apple sent a link to ${url.origin}`)
    const response = await this.#fetch(url, {
      signal: AbortSignal.timeout(60_000),
      headers: { authorization: this.#authorization(), ...(body && { 'content-type': 'application/json' }) },
      ...(body && { method: 'POST', body: JSON.stringify(body) }),
    })
    if (!response.ok) {
      const problem = await response.json().catch(() => undefined) as { errors?: { title?: string; detail?: string }[] } | undefined
      const reason = problem?.errors?.map((e) => e.detail ?? e.title).join('; ')
      throw new Error(`Apple answered ${response.status} to ${body ? 'POST' : 'GET'} ${url.pathname}${reason ? `: ${reason}` : ''}`)
    }
    return response.json()
  }

  async #list<A>(path: string, filters: Record<string, string> = {}): Promise<Resource<A>[]> {
    const found: Resource<A>[] = []
    let next: URL | undefined = new URL(`${path}?${new URLSearchParams({ ...filters, limit: '200' })}`, API)
    while (next) {
      const page: { data: Resource<A>[]; links?: { next?: string } } = await this.#call(next)
      found.push(...page.data)
      next = page.links?.next ? new URL(page.links.next) : undefined
    }
    return found
  }

  /** Asks Apple to start producing reports. Once per app, with an Admin key. The first takes 1 to 2 days. */
  async startReports(storeId: string): Promise<string> {
    const { data } = await this.#call(new URL('/v1/analyticsReportRequests', API), {
      data: {
        type: 'analyticsReportRequests',
        attributes: { accessType: 'ONGOING' },
        relationships: { app: { data: { type: 'apps', id: storeId } } },
      },
    })
    return data.id
  }

  async activeRequest(storeId: string): Promise<string | undefined> {
    const requests = await this.#list<{ stoppedDueToInactivity?: boolean }>(
      `/v1/apps/${encodeURIComponent(storeId)}/analyticsReportRequests`, { 'filter[accessType]': 'ONGOING' })
    return requests.find((request) => !request.attributes.stoppedDueToInactivity)?.id
  }

  reports(requestId: string) {
    return this.#list<{ name: string }>(`/v1/analyticsReportRequests/${encodeURIComponent(requestId)}/reports`, { 'filter[category]': 'COMMERCE' })
  }

  instances(reportId: string) {
    return this.#list<{ granularity: string; processingDate: string }>(`/v1/analyticsReports/${encodeURIComponent(reportId)}/instances`)
  }

  /** Every row of one report instance. It may be split over several files. */
  async rows(instanceId: string): Promise<Record<string, string>[]> {
    const segments = await this.#list<{ url: string }>(`/v1/analyticsReportInstances/${encodeURIComponent(instanceId)}/segments`)
    if (segments.length === 0) throw new Error('Apple listed a report without its files; try again later')
    const rows: Record<string, string>[] = []
    for (const { attributes } of segments) {
      // The address is already signed. Our key is not sent with it.
      const response = await this.#fetch(attributes.url, { signal: AbortSignal.timeout(300_000) })
      if (!response.ok) throw new Error(`downloading a report file failed with ${response.status}`)
      const file = Buffer.from(await response.arrayBuffer())
      rows.push(...parseTable((file[0] === 0x1f && file[1] === 0x8b ? gunzipSync(file) : file).toString('utf8')))
    }
    return rows
  }
}

/** Reads tab- or comma-separated text with a header line. Apple says to go by column name, not position. */
export function parseTable(source: string): Record<string, string>[] {
  const input = source.replace(/^﻿/, '')
  const separator = input.slice(0, input.search(/\r?\n|$/)).includes('\t') ? '\t' : ','
  const lines: string[][] = []
  let line: string[] = []
  let cell = ''
  let quoted = false
  const endLine = () => {
    line.push(cell)
    if (line.length > 1 || line[0] !== '') lines.push(line)
    line = []
    cell = ''
  }
  for (let i = 0; i < input.length; i++) {
    const char = input[i]!
    if (quoted) {
      if (char !== '"') cell += char
      else if (input[i + 1] === '"') { cell += '"'; i++ } else quoted = false
    } else if (char === '"' && cell === '') quoted = true
    else if (char === separator) { line.push(cell); cell = '' }
    else if (char === '\n') endLine()
    else if (char !== '\r') cell += char
  }
  endLine()
  const [header = [], ...body] = lines
  return body.map((cells) => Object.fromEntries(header.map((name, i) => [name.trim().toLowerCase(), cells[i] ?? ''])))
}

type Metric = 'installs' | 'redownloads' | 'purchases' | 'revenue' | 'proceeds'
interface Report {
  name: RegExp
  metrics: Metric[]
  read: (row: Record<string, string>) => Partial<Record<Metric, string | undefined>>
}

// Only the detailed reports have the campaign column.
const REPORTS: Report[] = [{
  name: /^app (store )?downloads detailed$/i,
  metrics: ['installs', 'redownloads'],
  read: (row) => {
    const type = row['download type']?.toLowerCase()
    return type === 'first-time download' ? { installs: row.counts } : type === 'redownload' ? { redownloads: row.counts } : {}
  },
}, {
  name: /^app store purchases detailed$/i,
  metrics: ['purchases', 'revenue', 'proceeds'],
  read: (row) => ({ purchases: row.purchases, revenue: row['sales in usd'], proceeds: row['proceeds in usd'] }),
}]

export interface Total { day: string; campaign: string; metric: Metric; value: number }

/** Adds a report's rows up by day and campaign. Campaign '' is everything without one. */
export function addUp(report: Report, rows: Record<string, string>[]): Total[] {
  const totals = new Map<string, Total>()
  const add = (day: string, campaign: string, metric: Metric, value: number) => {
    const key = JSON.stringify([day, campaign, metric])
    const total = totals.get(key) ?? { day, campaign, metric, value: 0 }
    total.value += value
    totals.set(key, total)
  }
  for (const row of rows) {
    const day = row.date
    if (!day || !/^\d{4}-\d\d-\d\d$/.test(day) || row.campaign === undefined) {
      throw new Error(`the report has no usable ${row.campaign === undefined ? 'Campaign' : 'Date'} column; Apple may have changed it`)
    }
    // Always present, so a campaign that a newer report leaves out stops showing its old number.
    for (const metric of report.metrics) add(day, '', metric, 0)
    for (const [metric, value] of Object.entries(report.read(row))) {
      const number = value === undefined || value === '' ? NaN : Number(value)
      if (!Number.isFinite(number)) throw new Error(`the report has no usable number for ${metric}; Apple may have changed it`)
      add(day, row.campaign.trim().toLowerCase(), metric as Metric, number)
    }
  }
  return [...totals.values()]
}

const PERIODS: Record<string, string> = { DAILY: 'day', WEEKLY: 'week', MONTHLY: 'month' }

/** Imports every report instance not imported before. Safe to run again at any time. */
export async function importCampaignTotals(
  pool: pg.Pool, appId: string, apple: AppleAnalytics, requestId: string,
): Promise<{ imported: number; missing: string[] }> {
  const available = await apple.reports(requestId)
  const missing: string[] = []
  let imported = 0
  for (const report of REPORTS) {
    const found = available.find(({ attributes }) => report.name.test(attributes.name))
    if (!found) {
      missing.push(report.metrics[0]!)
      continue
    }
    const done = new Set(await withApp(pool, appId, async (db) => (await db.query<{ instance: string }>(
      `select distinct period || ' ' || as_of::text as instance from mmp.reported_totals
       where reporter = 'app_store_campaign' and metric = $1`, [report.metrics[0]])).rows.map((row) => row.instance)))
    for (const { id, attributes } of await apple.instances(found.id)) {
      const period = PERIODS[attributes.granularity]
      if (!period || done.has(`${period} ${attributes.processingDate}`)) continue
      const totals = addUp(report, await apple.rows(id))
      await withApp(pool, appId, (db) => db.query(
        `insert into mmp.reported_totals (app_id, reporter, period, as_of, day, campaign_id, metric, value)
         select $1, 'app_store_campaign', $2, $3, t.day, t.campaign, t.metric, round(t.value, 4)
         from jsonb_to_recordset($4) as t (day date, campaign text, metric text, value numeric)
         on conflict do nothing`,
        [appId, period, attributes.processingDate, JSON.stringify(totals)]))
      imported++
    }
  }
  return { imported, missing }
}
