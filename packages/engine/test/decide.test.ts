import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { decide, formatRules, parseRules, RulesError, type Install, type Rules, type Signal } from '../src/index.ts'

const installedAt = new Date('2026-12-15T12:00:00Z')
const MINUTE = 60_000
const DAY = 86_400_000
const ago = (ms: number) => new Date(installedAt.getTime() - ms)
const day = (ms: number) => ago(ms).toISOString().slice(0, 10)

const ios: Install = { platform: 'ios', first_open_at: installedAt }
const android: Install = { platform: 'android', first_open_at: installedAt }

const yaml = `
version: 1
windows: { click: 7d, view: 1d, apple_ads_click: 30d }
priority: [click, view]
sources: [apple_adservices, meta_referrer, play_referrer, google_ads_api, web_click]
running_channels: []
`
const base = parseRules(yaml)
const rules = (change: Partial<Rules> = {}): Rules => ({ ...base, ...change })

let nextId = 1
const signal = (change: Partial<Signal>): Signal => ({
  signal_id: nextId++, source: 'web_click', method: null, status: 'match', engagement: 'click',
  engaged_at: ago(DAY), network: null, campaign_id: null, campaign: null, ...change,
})

describe('one signal', () => {
  const cases: [string, Partial<Signal>, string, RegExp, Partial<Rules>?][] = [
    ['click inside the window', { engaged_at: ago(3.2 * DAY) }, 'accepted', /^click 3\.2 days before install, window is 7 days$/],
    ['click exactly at the window', { engaged_at: ago(7 * DAY) }, 'accepted', /7 days before/],
    ['click just past the window', { engaged_at: ago(7 * DAY + 1) }, 'rejected', /7 days before/],
    ['view inside the window', { engagement: 'view', engaged_at: ago(DAY) }, 'accepted', /1 day before/],
    ['view past the window', { engagement: 'view', engaged_at: ago(2 * DAY) }, 'rejected', /window is 1 day$/],
    ['Apple Ads click uses its own window', { source: 'apple_adservices', engaged_at: ago(20 * DAY) }, 'accepted', /window is 30 days/],
    ['undated Apple Ads click, window as long as Apple\'s', { source: 'apple_adservices', engaged_at: null }, 'accepted', /no date/],
    ['undated Apple Ads click, shorter window', { source: 'apple_adservices', engaged_at: null }, 'undetermined', /cannot be checked/,
      { windows: { ...base.windows, apple_ads_click: 7 * DAY } }],
    ['undated Apple Ads pre-order', { source: 'apple_adservices', engaged_at: null, method: 'preorder' }, 'undetermined', /cannot be checked/],
    ['Apple Ads says no', { source: 'apple_adservices', status: 'no_match' }, 'no_match', /age or gender/],
    ['undated click from a source with no limit', { engaged_at: null }, 'undetermined', /cannot be checked/],
    ['click a little after install is clock drift', { engaged_at: ago(-10 * MINUTE) }, 'accepted', /0 minutes before/],
    ['click well after install', { engaged_at: ago(-11 * MINUTE) }, 'rejected', /11 minutes after install/],
    ['click or view not stated', { engagement: null }, 'undetermined', /click or a view/],
    ['views turned off', { engagement: 'view' }, 'rejected', /do not count a view/, { priority: ['click'] }],
    ['source turned off', {}, 'rejected', /not in the rules/, { sources: ['play_referrer'] }],
    ['source says no', { status: 'no_match' }, 'no_match', /not from it/],
    ['source failed', { status: 'error' }, 'no_answer', /did not answer/],
  ]
  for (const [name, change, verdict, reason, ruleChange] of cases) {
    test(name, () => {
      const { receipt, winner } = decide(ios, [signal(change)], rules(ruleChange))
      assert.equal(receipt.considered[0]!.verdict, verdict)
      assert.match(receipt.considered[0]!.reason, reason)
      assert.equal(receipt.outcome === 'attributed', verdict === 'accepted')
      assert.equal(winner !== null, verdict === 'accepted')
    })
  }
})

describe('choosing between valid signals', () => {
  const cases: [string, Partial<Signal>, Partial<Signal>, RegExp, Partial<Rules>?][] = [
    ['a click beats a later view', { engaged_at: ago(5 * DAY) }, { engagement: 'view', engaged_at: ago(MINUTE) }, /a click ranks first/],
    ['unless views rank first', { engagement: 'view' }, { engaged_at: ago(MINUTE) }, /a view ranks first/, { priority: ['view', 'click'] }],
    ['the later click wins', { engaged_at: ago(DAY) }, { engaged_at: ago(2 * DAY) }, /more recent/],
    ['a dated click beats an undated one', {}, { source: 'apple_adservices', engaged_at: null }, /with a date/],
    ['same time: source order decides', { source: 'play_referrer' }, { source: 'web_click' }, /order of sources/],
    ['same source and time: latest answer', { signal_id: 900 }, { signal_id: 800 }, /latest answer/],
  ]
  for (const [name, wins, loses, reason, ruleChange] of cases) {
    test(name, () => {
      const a = signal(wins)
      const b = signal(loses)
      const decision = decide(ios, [a, b], rules(ruleChange))
      assert.equal(decision.winner, a)
      const lost = decision.receipt.considered.find((item) => item.signal_id === b.signal_id)!
      assert.equal(lost.verdict, 'outranked')
      assert.match(lost.reason, reason)
      assert.deepEqual(decide(ios, [b, a], rules(ruleChange)), decision, 'input order must not matter')
    })
  }
})

describe('organic or unknown', () => {
  const no = (source: Signal['source']) => signal({ source, status: 'no_match', engagement: null, engaged_at: null })
  const cases: [string, Install, Signal[], Partial<Rules>, 'organic' | 'unknown', string[]][] = [
    ['nothing running', ios, [], {}, 'organic', []],
    ['Apple Ads says no', ios, [no('apple_adservices')], { running_channels: ['apple_ads'] }, 'organic', []],
    ['Apple Ads never answered', ios, [], { running_channels: ['apple_ads'] }, 'unknown', ['apple_ads']],
    ['Apple Ads failed', ios, [signal({ source: 'apple_adservices', status: 'error' })], { running_channels: ['apple_ads'] }, 'unknown', ['apple_ads']],
    ['Apple Ads failed, then said no', ios, [signal({ source: 'apple_adservices', status: 'error' }), no('apple_adservices')], { running_channels: ['apple_ads'] }, 'organic', []],
    ['Apple Ads cannot send Android installs', android, [], { running_channels: ['apple_ads'] }, 'organic', []],
    ['a match outside the window is an answer', ios, [signal({ source: 'apple_adservices', engaged_at: ago(40 * DAY) })], { running_channels: ['apple_ads'] }, 'organic', []],
    ['Meta on iOS can never be ruled out', ios, [no('apple_adservices')], { running_channels: ['apple_ads', 'meta_ads'] }, 'unknown', ['meta_ads']],
    ['Meta on Android can', android, [no('meta_referrer')], { running_channels: ['meta_ads'] }, 'organic', []],
    ['a website visit on iOS can never be ruled out', ios, [no('web_click')], { running_channels: ['website'] }, 'unknown', ['website']],
    ['on Android the Play referrer rules it out', android, [no('play_referrer')], { running_channels: ['website'] }, 'organic', []],
    ['a source that is turned off cannot rule anything out', ios, [no('apple_adservices')], { running_channels: ['apple_ads'], sources: ['web_click'] }, 'unknown', ['apple_ads']],
    ['a channel that starts tomorrow', ios, [], { running_channels: [`meta_ads from ${day(-DAY)}`] }, 'organic', []],
    ['a channel that started today', ios, [], { running_channels: [`meta_ads from ${day(0)}`] }, 'unknown', ['meta_ads']],
    ['a channel that ended within the click window', ios, [], { running_channels: [`meta_ads from 2020-01-01 to ${day(7 * DAY)}`] }, 'unknown', ['meta_ads']],
    ['a channel that ended before it', ios, [], { running_channels: [`meta_ads to ${day(9 * DAY)}`] }, 'organic', []],
    ['Apple Ads has a longer window', ios, [], { running_channels: [`apple_ads to ${day(29 * DAY)}`] }, 'unknown', ['apple_ads']],
    ['two periods of one channel count once', ios, [], { running_channels: ['meta_ads', `meta_ads from ${day(0)}`] }, 'unknown', ['meta_ads']],
    ['an unverifiable match is unknown even with nothing running', ios, [signal({ engaged_at: null })], {}, 'unknown', []],
  ]
  for (const [name, install, signals, change, outcome, unanswered] of cases) {
    test(name, () => {
      const { receipt } = decide(install, signals, rules(change))
      assert.equal(receipt.outcome, outcome)
      assert.deepEqual(receipt.unanswered.map((item) => item.channel), unanswered)
      assert.equal(receipt.evidence, null)
    })
  }
})

test('the receipt names the winner and what it knows', () => {
  const { receipt } = decide(ios, [
    signal({ source: 'apple_adservices', campaign_id: '542370539', network: 'apple_ads', engaged_at: ago(3.2 * DAY) }),
  ], rules({ running_channels: ['apple_ads', 'meta_ads'] }))
  assert.deepEqual(receipt.winner, {
    source: 'apple_adservices', method: null, network: 'apple_ads', campaign_id: '542370539', campaign: null, engagement: 'click',
  })
  assert.equal(receipt.evidence, 'deterministic')
})

describe('rules file', () => {
  test('reads durations', () => assert.deepEqual(base.windows, { click: 7 * DAY, view: DAY, apple_ads_click: 30 * DAY }))
  test('written rules read back the same', () => {
    for (const text of [yaml, yaml.replace('7d', '90m').replace('1d', '36h').replace('30d', '0m').replace('[]', '[website, meta_ads from 2026-12-27 to 2027-01-31, meta_ads from 2027-03-01]')]) {
      assert.deepEqual(parseRules(formatRules(parseRules(text))), parseRules(text))
    }
  })
  const bad: [string, string, string, RegExp][] = [
    ['unknown source', 'web_click]', 'web_clicks]', /sources has "web_clicks"/],
    ['unknown key', 'version: 1', 'version: 1\nextra: 1', /unknown key extra/],
    ['missing key', 'running_channels: []', '', /missing running_channels/],
    ['bad duration', 'click: 7d', 'click: 7', /windows\.click must be a duration/],
    ['duplicate', '[click, view]', '[click, click]', /twice/],
    ['empty priority', '[click, view]', '[]', /must not be empty/],
    ['other version', 'version: 1', 'version: 2', /version must be 1/],
    ['unknown channel', 'channels: []', 'channels: [web]', /has "web"; allowed: apple_ads/],
    ['a day that does not exist', 'channels: []', 'channels: [website from 2026-02-30]', /2026-02-30 is not a day/],
    ['an end before the beginning', 'channels: []', 'channels: [website from 2026-02-02 to 2026-02-01]', /ends before it begins/],
    ['the same entry twice', 'channels: []', 'channels: [website, website]', /twice/],
    ['channels that are not a list', 'channels: []', 'channels: website', /must be a list/],
    ['not YAML', 'version: 1', 'version: [', /not valid YAML/],
  ]
  for (const [name, from, to, message] of bad) {
    test(`refuses: ${name}`, () => assert.throws(() => parseRules(yaml.replace(from, to)), (error: Error) =>
      error instanceof RulesError && message.test(error.message)))
  }
})
