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
  /** Channels that could be sending installs. Decides organic versus unknown. */
  running_channels: Channel[]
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
    running_channels: list(root.running_channels, CHANNELS, 'running_channels'),
  }
}
