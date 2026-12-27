import { parse } from 'yaml'

export const SOURCES = ['apple_adservices', 'meta_referrer', 'play_referrer', 'google_ads_api', 'web_click'] as const
export const CHANNELS = ['apple_ads', 'google_ads', 'meta_ads', 'tiktok_ads', 'snap_ads', 'website'] as const
export const ENGAGEMENTS = ['click', 'view'] as const

export type Source = (typeof SOURCES)[number]
export type Channel = (typeof CHANNELS)[number]
export type Engagement = (typeof ENGAGEMENTS)[number]

/** Attribution rules, as stored with a rule set. Durations are milliseconds. */
export interface Rules {
  windows: { click: number; view: number; apple_ads_click: number }
  /** Which engagement types count, best first. Ties go to the most recent. */
  priority: Engagement[]
  sources: Source[]
  /** Channels that could be sending installs, with the days they ran if not always. Decides organic versus unknown. See readRunning. */
  running_channels: string[]
}

export class RulesError extends Error {}

const UNITS = { m: 60_000, h: 3_600_000, d: 86_400_000 }

function duration(value: unknown, path: string): number {
  const match = typeof value === 'string' ? /^(\d{1,4})([mhd])$/.exec(value) : null
  if (!match) throw new RulesError(`${path} must be a duration such as 7d, 24h or 30m`)
  return Number(match[1]) * UNITS[match[2] as keyof typeof UNITS]
}

function list<T extends string>(value: unknown, allowed: readonly T[], path: string): T[] {
  if (!Array.isArray(value)) throw new RulesError(`${path} must be a list`)
  for (const item of value) {
    if (!allowed.includes(item)) {
      throw new RulesError(`${path} has ${JSON.stringify(item)}; allowed: ${allowed.join(', ')}`)
    }
  }
  if (new Set(value).size !== value.length) throw new RulesError(`${path} lists something twice`)
  return value
}

function keys(value: unknown, allowed: string[], path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new RulesError(`${path} must be a map`)
  for (const key of allowed) if (!(key in value)) throw new RulesError(`${path} is missing ${key}`)
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new RulesError(`${path} has unknown key ${key}`)
  return value as Record<string, unknown>
}

/**
 * One entry of running_channels: "website", "meta_ads from 2026-12-27" or
 * "meta_ads from 2026-12-27 to 2027-01-31". Days are UTC and both count. Without
 * dates, starting a campaign would make every install before it look uncertain.
 */
export function readRunning(entry: unknown): { channel: Channel; from: number; to: number } {
  const [, channel, from, to] = (typeof entry === 'string' && /^(\w+)(?: from (\S+))?(?: to (\S+))?$/.exec(entry)) || []
  if (!CHANNELS.includes(channel as Channel)) {
    throw new RulesError(`running_channels has ${JSON.stringify(entry)}; allowed: ${CHANNELS.join(', ')}, each with "from 2026-12-27" and "to 2027-01-31" if it did not always run`)
  }
  const day = (text: string) => {
    const time = Date.parse(`${text}T00:00:00Z`)
    if (Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== text) throw new RulesError(`running_channels has ${JSON.stringify(entry)}, and ${text} is not a day such as 2026-12-27`)
    return time
  }
  const days = { from: from ? day(from) : -Infinity, to: to ? day(to) + UNITS.d : Infinity }
  if (days.from >= days.to) throw new RulesError(`running_channels has ${JSON.stringify(entry)}, which ends before it begins`)
  return { channel: channel as Channel, ...days }
}

function running(value: unknown): string[] {
  if (!Array.isArray(value)) throw new RulesError('running_channels must be a list')
  value.forEach(readRunning)
  if (new Set(value).size !== value.length) throw new RulesError('running_channels lists something twice')
  return value
}

/** Reads openmmp.yaml. Strict on purpose: a typo must not quietly change results. */
export function parseRules(yaml: string): Rules {
  let document: unknown
  try {
    document = parse(yaml)
  } catch (error) {
    throw new RulesError(`not valid YAML: ${(error as Error).message}`)
  }
  const root = keys(document, ['version', 'windows', 'priority', 'sources', 'running_channels'], 'rules')
  if (root.version !== 1) throw new RulesError('version must be 1')
  const windows = keys(root.windows, ['click', 'view', 'apple_ads_click'], 'windows')
  const priority = list(root.priority, ENGAGEMENTS, 'priority')
  if (priority.length === 0) throw new RulesError('priority must not be empty')
  return {
    windows: {
      click: duration(windows.click, 'windows.click'),
      view: duration(windows.view, 'windows.view'),
      apple_ads_click: duration(windows.apple_ads_click, 'windows.apple_ads_click'),
    },
    priority,
    sources: list(root.sources, SOURCES, 'sources'),
    running_channels: running(root.running_channels),
  }
}

/** Writes rules as openmmp.yaml. parseRules reads back exactly the same. */
export function formatRules({ windows, priority, sources, running_channels }: Rules): string {
  const span = (ms: number) => {
    const unit = (['d', 'h', 'm'] as const).find((one) => ms % UNITS[one] === 0)!
    return `${ms / UNITS[unit]}${unit}`
  }
  return `version: 1
windows:
  click: ${span(windows.click)}
  view: ${span(windows.view)}
  apple_ads_click: ${span(windows.apple_ads_click)}
priority: [${priority.join(', ')}]
sources: [${sources.join(', ')}]
running_channels: [${running_channels.join(', ')}]
`
}
