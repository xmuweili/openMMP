import { readRunning, type Channel, type Engagement, type Rules, type Source } from './rules.ts'

export interface Install {
  platform: 'ios' | 'android'
  first_open_at: Date
}

/** One piece of evidence. `no_match` means the source answered "not mine"; `error` means it never answered. */
export interface Signal {
  signal_id: number
  source: Source
  method: string | null
  status: 'match' | 'no_match' | 'error'
  engagement: Engagement | null
  engaged_at: Date | null
  network: string | null
  campaign_id: string | null
  campaign: string | null
}

/**
 * accepted: won. outranked: valid, but another signal won. rejected: the rules exclude it.
 * undetermined: a match the rules can't be checked against. no_match, no_answer: see Signal.
 */
export type Verdict = 'accepted' | 'outranked' | 'rejected' | 'undetermined' | 'no_match' | 'no_answer'

export interface Considered {
  signal_id: number
  source: Source
  verdict: Verdict
  reason: string
}

export interface Receipt {
  outcome: 'attributed' | 'organic' | 'unknown'
  evidence: 'deterministic' | null
  winner: {
    source: Source
    method: string | null
    network: string | null
    campaign_id: string | null
    campaign: string | null
    engagement: Engagement
  } | null
  considered: Considered[]
  /** Running channels that could have sent this install but gave no answer. */
  unanswered: { channel: Channel; reason: string }[]
}

export interface Decision {
  receipt: Receipt
  winner: Signal | null
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/** Phone and server clocks disagree a little, so a click may look slightly later than the install. */
const CLOCK_TOLERANCE = 10 * MINUTE

/** Limits a source applies before it reports a match, so an undated match is at most this old. */
const SOURCE_LIMITS: Partial<Record<Source, Partial<Record<Engagement, number>>>> = {
  apple_adservices: { click: 30 * DAY, view: DAY },
  play_referrer: { click: 90 * DAY },
}

/**
 * Sources whose "no" rules a channel out. Any one is enough. An empty list means
 * nothing can: iOS gives no per-install answer for Meta or TikTok, and a missing
 * web click on iOS proves nothing, since most visitors won't paste or sign in.
 */
const CAN_RULE_OUT: Record<Channel, Record<Install['platform'], Source[]>> = {
  apple_ads: { ios: ['apple_adservices'], android: [] },
  google_ads: { ios: ['google_ads_api'], android: ['google_ads_api'] },
  meta_ads: { ios: [], android: ['meta_referrer'] },
  tiktok_ads: { ios: [], android: [] },
  snap_ads: { ios: [], android: [] },
  website: { ios: [], android: ['play_referrer', 'web_click'] },
}

function span(ms: number): string {
  const [size, unit] = ms >= DAY ? [DAY, 'day'] : ms >= HOUR ? [HOUR, 'hour'] : [MINUTE, 'minute']
  const value = Math.round((ms / size) * 10) / 10
  return `${value} ${unit}${value === 1 ? '' : 's'}`
}

function windowFor(signal: Signal, engagement: Engagement, rules: Rules): number {
  if (engagement === 'click' && signal.source === 'apple_adservices') return rules.windows.apple_ads_click
  return rules.windows[engagement]
}

/** Judges one signal on its own. "accepted" here means eligible to win. */
function judge(signal: Signal, install: Install, rules: Rules): { verdict: Verdict; reason: string } {
  const { engagement, source, status } = signal
  if (!rules.sources.includes(source)) return { verdict: 'rejected', reason: `${source} is not in the rules' sources` }
  if (status === 'error') return { verdict: 'no_answer', reason: 'the source did not answer' }
  if (status === 'no_match') {
    // Apple's own caveat. Worth repeating, because otherwise it looks like a certain no.
    const caveat = source === 'apple_adservices' ? ', or its ad group targets by age or gender, which Apple does not report' : ''
    return { verdict: 'no_match', reason: `the source says this install is not from it${caveat}` }
  }
  if (!engagement) return { verdict: 'undetermined', reason: 'the source does not say whether this was a click or a view' }
  if (!rules.priority.includes(engagement)) return { verdict: 'rejected', reason: `the rules do not count a ${engagement}` }

  const window = windowFor(signal, engagement, rules)
  if (!signal.engaged_at) {
    // For pre-orders Apple looks back up to 90 days, so its usual limit says nothing.
    const limit = signal.method === 'preorder' ? undefined : SOURCE_LIMITS[source]?.[engagement]
    if (limit !== undefined && limit <= window) {
      return { verdict: 'accepted', reason: `${engagement} with no date; the source only reports the last ${span(limit)}, window is ${span(window)}` }
    }
    return { verdict: 'undetermined', reason: `${engagement} with no date, so the ${span(window)} window cannot be checked` }
  }

  const age = install.first_open_at.getTime() - signal.engaged_at.getTime()
  if (age < -CLOCK_TOLERANCE) return { verdict: 'rejected', reason: `${engagement} ${span(-age)} after install` }
  const when = `${engagement} ${span(Math.max(age, 0))} before install, window is ${span(window)}`
  return { verdict: age <= window ? 'accepted' : 'rejected', reason: when }
}

/** Best first. The last steps only make the result the same every time. */
function compare(a: Signal, b: Signal, rules: Rules): { order: number; reason: string } {
  const engagement = rules.priority.indexOf(a.engagement!) - rules.priority.indexOf(b.engagement!)
  if (engagement) return { order: engagement, reason: `a ${engagement < 0 ? a.engagement : b.engagement} ranks first` }
  if (a.engaged_at && b.engaged_at) {
    const recent = b.engaged_at.getTime() - a.engaged_at.getTime()
    if (recent) return { order: recent, reason: 'the more recent one wins' }
  } else if (a.engaged_at || b.engaged_at) {
    return { order: a.engaged_at ? -1 : 1, reason: 'one with a date beats one without' }
  }
  const source = rules.sources.indexOf(a.source) - rules.sources.indexOf(b.source)
  if (source) return { order: source, reason: 'same time, so the order of sources in the rules decides' }
  return { order: b.signal_id - a.signal_id, reason: 'same source and time, so the latest answer wins' }
}

/**
 * Decides where an install came from. Pure: no clock, no network, no randomness,
 * so the same signals and rules always give the same receipt.
 */
export function decide(install: Install, signals: readonly Signal[], rules: Rules): Decision {
  const judged = [...signals]
    .sort((a, b) => a.signal_id - b.signal_id)
    .map((signal) => ({ signal, ...judge(signal, install, rules) }))

  const eligible = judged.filter((item) => item.verdict === 'accepted').map((item) => item.signal)
  const winner = eligible.sort((a, b) => compare(a, b, rules).order)[0] ?? null

  const considered = judged.map(({ signal, verdict, reason }): Considered => {
    const base = { signal_id: signal.signal_id, source: signal.source }
    if (verdict !== 'accepted' || signal === winner) return { ...base, verdict, reason }
    return { ...base, verdict: 'outranked', reason: `${reason}; lost to ${winner!.source}: ${compare(winner!, signal, rules).reason}` }
  })

  if (winner) {
    const { source, method, network, campaign_id, campaign } = winner
    return {
      winner,
      receipt: {
        outcome: 'attributed',
        evidence: 'deterministic',
        winner: { source, method, network, campaign_id, campaign, engagement: winner.engagement! },
        considered,
        unanswered: [],
      },
    }
  }

  // An ad seen on the last day can still bring an install until its window has passed.
  const opened = install.first_open_at.getTime()
  const { click, view, apple_ads_click } = rules.windows
  const lingers = (channel: Channel) => Math.max(channel === 'apple_ads' ? apple_ads_click : click, view)
  const running = new Set(rules.running_channels.map(readRunning)
    .filter(({ channel, from, to }) => opened >= from && opened < to + lingers(channel)).map(({ channel }) => channel))
  const unanswered = [...running].flatMap((channel) => {
    const reason = whyUnanswered(channel, install, judged, rules)
    return reason ? [{ channel, reason }] : []
  })
  // A match that can't be checked might be the true source, even if its channel isn't listed as running.
  const undetermined = judged.some((item) => item.verdict === 'undetermined')
  return {
    winner: null,
    receipt: {
      outcome: unanswered.length > 0 || undetermined ? 'unknown' : 'organic',
      evidence: null,
      winner: null,
      considered,
      unanswered,
    },
  }
}

function whyUnanswered(
  channel: Channel,
  install: Install,
  judged: { signal: Signal; verdict: Verdict }[],
  rules: Rules,
): string | null {
  // Apple Ads only runs on Apple's App Store, so it can't have sent an Android install.
  if (channel === 'apple_ads' && install.platform === 'android') return null
  const able = CAN_RULE_OUT[channel][install.platform]
  if (able.length === 0) return `nothing on ${install.platform} can rule this channel out for one install`
  const enabled = able.filter((source) => rules.sources.includes(source))
  if (enabled.length === 0) return `${able.join(' or ')} is not in the rules' sources`
  const ruledOut = judged.some(
    (item) => enabled.includes(item.signal.source) && (item.verdict === 'no_match' || item.verdict === 'rejected'),
  )
  return ruledOut ? null : `no answer from ${enabled.join(' or ')}`
}
