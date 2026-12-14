# openMMP v1: product and implementation plan

Researched December 2026 from public documentation and open-source SDKs. Vendor features are described as their own pages describe them; nothing here was tested inside a vendor's product.

## 1. What v1 is for

**Every attribution number comes with its receipt.** openMMP says where an install came from, shows the evidence, lets you change the rules and see what would have been different, and says "unknown" when nobody can know.

A person or an AI agent should be able to ask *"where should the next $1,000 go, and how sure are you?"* and check the answer.

## 2. Why this and not "open source with MCP"

Self-hosting is a difference in ownership. It does not make anyone's decisions better. "Has an MCP server" is no longer a difference at all:

| Product | AI access described on its pages | Published price |
|---|---|---|
| AppsFlyer | MCP beta with about 31 tools, nearly all read-only; agents that report, alert and, in a closed beta, change Apple Ads bids on approval | $0.07 per conversion after 12,000 free |
| Singular | Chat with your data through common LLMs | $0.05 per conversion after 15,000 free |
| Tenjin | MCP that reads and writes, with dry runs; agent skills | $0.04 after 2,000 free a month; plans from $200 a month |
| Adapty Attribution | None described | $0.04 per install, free under $5K tracked revenue |
| Linkrunner | MCP on every plan, agent skills, assistant in beta | From $0.012 per install after 25,000 free |
| Airbridge | MCP, coding-agent setup, AI onboarding | From $40 a month |
| Kochava | MCP that reads and writes | Not on the pages read |
| Branch | In-product assistant | Not published |

Price is contested too, so "cheaper than AppsFlyer" cannot be the whole pitch.

What we did not find described on any page we read:

| Gap | Why it matters | What openMMP does |
|---|---|---|
| Why a given install was credited, including what was rejected | Nobody can check a number they can't take apart | **Receipts** |
| Changing the rules and recomputing history | A lookback window is a guess; you should see what the guess costs | **Replay** |
| A systematic answer to "why don't these numbers match?" (Linkrunner shows an illustrative example) | The most common complaint about attribution | **Reconcile** |
| Proof that an integration works end to end | AppsFlyer reports "detect setup issues" is about a quarter of its agent setups | **Doctor** |
| Open SQL on the raw rows for an agent | Agents reason better from evidence than from fixed reports | **Open query** |

Absence from a page is not proof a product lacks something. The structural point is stronger: receipts and replay need open rules and open raw data, and those are what closed vendors charge for or keep private.

## 3. The five v1 features

### Receipts

Each decision stores every signal considered, whether it was accepted, and why.

```json
{
  "outcome": "attributed",
  "winner": { "source": "apple_adservices", "campaign_id": "542370539", "engagement": "click" },
  "considered": [
    { "source": "apple_adservices", "verdict": "accepted", "reason": "click 3.2 days before install, window is 30 days" }
  ],
  "rules_version": 4,
  "evidence": "deterministic"
}
```

Three outcomes, never two:

- **attributed**: a network or link identified the install.
- **organic**: every source that could have claimed it answered no.
- **unknown**: at least one source could not answer. Example: an iOS install while Meta ads are running, where Meta tells us nothing about individual installs.

Folding "unknown" into "organic" makes paid channels look worse than they are. We show it.

### Replay

Attribution rules live in `openmmp.yaml`, in the customer's own repo, reviewed like code.

```yaml
version: 1
windows:
  click: 7d
  view: 1d
  apple_ads_click: 30d
priority: [click, view]      # then most recent
sources: [apple_adservices, meta_referrer, play_referrer, google_ads_api, openmmp_link]
running_channels: [apple_ads, website]   # decides organic versus unknown
```

`openmmp replay --rules new.yaml --since 90d` recomputes history beside the live results and prints what would move. Nothing changes until it is activated. This works because raw signals are append-only and decisions are derived from them.

### Reconcile

For a period and campaign, put openMMP, the ad platform, Apple's postbacks, the stores and RevenueCat side by side, then sort the gap into named causes: time zone, click date versus install date, window, view-through, reinstall, tracking denied, late postback, test traffic. Whatever is left is reported as **unexplained**, with its size. The arithmetic is code; a model may write the summary but never the numbers.

### Doctor

`openmmp doctor` checks an integration and prints evidence for each step: key accepted, install received, event received, user linked, RevenueCat webhook joined, Apple endpoint answering on the right path, test postback verified. A coding agent runs it until it passes. "Installed" means doctor is green, not that the code compiled.

### Open query over MCP

| Tool | Does | Writes? |
|---|---|---|
| `describe_schema` | Tables, columns and what each number means | No |
| `query` | Read-only SQL on the app's rows; time and row limits | No |
| `explain_install` | The receipt for one install | No |
| `campaign_summary` | Installs, trials, revenue by campaign, with the unknown share | No |
| `reconcile` | The gap between sources, by cause | No |
| `replay_preview` | What a rule change would move | No |
| `run_doctor` | Integration status with evidence | No |
| `propose_change` | Files a rule change with its preview | Proposal only |

Approval happens in the CLI or by merging the config change, never through MCP, so an agent cannot approve its own proposal. Advertising identifiers are not readable through MCP. Event properties and campaign names come from outside and are returned as data, marked untrusted, because they can carry instructions aimed at an agent.

Ships with one prompt, **weekly brief**: what changed, what to scale, hold or stop, how strong the evidence is, and whether last week's advice worked. AppsFlyer reports a weekly performance report is the most common agent its customers set up, so this is the proven habit to start from.

## 4. What we learned from existing SDKs

Read: parts of Adjust's iOS and Android SDKs, the AppsFlyer Flutter plugin and OpenAttribution's layout. AppsFlyer's native SDK is closed, so only its plugin surface was read. We take ideas, not code.

| What they do | What openMMP does |
|---|---|
| AppsFlyer's Flutter class exposes nearly 80 public methods | About eight. Everything else is configuration |
| AppsFlyer separates `init` from `start`, so consent can come first | Same |
| Adjust queues every request on disk and sends in order | Same. An install is never lost to a bad connection |
| Adjust retries with randomised exponential backoff, up to 24 hours | Same shape |
| Adjust can wait for the tracking prompt before its first send | Same, with a time limit |
| Adjust re-checks AdServices when tracking permission changes | Same |
| Adjust reads Meta's own referrer from Facebook, Instagram and Facebook Lite, as well as Google Play's | Both. Meta's also covers view-through and later-session clicks, which Google Play's does not |
| Adjust reads Huawei, Samsung, Xiaomi and Vivo store referrers | Not in v1 |
| SDKs offer email, phone, name, IMEI and Android ID setters | Never collected |
| OpenAttribution uses ClickHouse, a Kafka client and several services | One process and Postgres |

### Flutter API

```dart
await OpenMMP.init(
  sdkKey: 'omk_...',
  endpoint: Uri.parse('https://in.example.com'),
  waitForTrackingDecision: const Duration(seconds: 60), // optional
);
await OpenMMP.start();

OpenMMP.setUserId(uid);          // same ID RevenueCat uses
OpenMMP.track('design_created', {'room': 'kitchen'});
OpenMMP.setConsent(analytics: true, ads: false);
OpenMMP.attribution.listen((a) => ...);
OpenMMP.updateAppleConversion(fine: 12, coarse: Coarse.medium);
await OpenMMP.deleteMyData();
```

Rules the SDK keeps:

- Never crashes or blocks the host app. Every public call catches its own errors.
- Never shows the tracking prompt. It only reads the status.
- Install ID is a random UUID. iOS also keeps a marker in the Keychain, which survives deletion, so a reinstall is recognised. Android has no equivalent, so `is_reinstall` is null there.
- Session: foreground after 30 minutes away.
- Queue: SQLite, in order, 1,000 items at most. Oldest events drop first; the install never drops.
- The SDK key is write-only and can be extracted from any app, so the server treats everything it sends as a claim: rate limits, schema checks and a `test` environment. Signed requests come later.
- Debug mode prints every payload, so anyone can see exactly what leaves the phone.

Native code is Swift and Kotlin under a thin Dart layer, so standalone SDKs can be split out in M2.

## 5. How each source works

| Source | Flow | Details that bite |
|---|---|---|
| Apple Ads | SDK gets a token, server posts it to Apple | Token lasts 24 hours. 404 can mean "too soon": retry three times, five seconds apart. Clicks up to 30 days, views within 24 hours |
| Google Play referrer | SDK reads it once on first launch | Available for 90 days. Holds `gclid` and `utm_*` |
| Meta referrer | SDK reads Meta's providers; server decrypts | AES-256-GCM with the app's key. `is_ct` 1 is a click, 0 a view. The key never ships in the app |
| Website and links | `utm_*` or an openMMP link ID in the Play referrer | Per install on Android. On iOS the App Store passes nothing, so only Apple's campaign totals exist |
| Google Ads API | Server asks Google per event | Needs a developer token Google must approve |
| Apple postbacks | Apple posts to our domain | See below |
| RevenueCat | Webhook, joined on user ID | Delivered at least once, so dedupe on event `id`. Five retries over about 80 minutes. Needs RevenueCat's Pro plan. Check `aliases` as well as the current ID |

### Apple postbacks have a domain constraint

Apple ignores subdomains. Whatever is configured, it posts to the **registrable domain**:

```
https://openmmp.io/.well-known/skadnetwork/report-attribution/
https://openmmp.io/.well-known/appattribution/report-attribution/
```

So the domain that serves the landing page must also answer these two paths. `api.openmmp.io` will never receive one. Consequences:

- A small Worker on openmmp.io forwards these paths to the server and returns the server's status. Apple retries up to nine times over nine days without a 200, so a short outage loses nothing. Never return 200 before the postback is stored.
- Hosted customers share the domain; the app ID in the postback says whose it is.
- An app can name only one domain. Anyone moving from another tool has to switch it or have it forwarded.
- Verify every signature. SKAdNetwork signs joined fields with P-256; AdAttributionKit sends a JWS with a key ID. Dedupe on transaction or postback ID.
- Only one SDK may set conversion values. Adding openMMP next to another one needs a decision about which is in charge.

Postbacks are anonymous. They are reported next to per-install results and never added to them.

## 6. Architecture

```
 app ── SDK ──────────────► server ──► Postgres
 Apple ► openmmp.io Worker ─►  │          ▲
 RevenueCat ───────────────►   │          │
                               ├─ jobs ───┤  token exchange, decrypt, decide, replay
                               └─ MCP ────┘  read-only role
 CLI ──► server
```

- **TypeScript on Node** for server, MCP and CLI: one language, and the official MCP SDK.
- **Postgres only.** It is also the job queue. No Redis, Kafka or ClickHouse in v1. `events` gets partitioned by month when volume calls for it; a column store is an M3 question, decided by measurement.
- **One container plus Postgres.** The same image self-hosts and runs the cloud.
- **Facts and decisions are separate.** Facts are append-only; decisions can be dropped and rebuilt.
- **The decision engine is a pure function** of signals and rules: no clock, no network. That makes replay exact and testing easy.
- **No model in the attribution path.** Models read results and draft proposals. Every number comes from code.
- **Tenant isolation** uses Postgres row-level security from the first migration, because `query` accepts SQL.

Draft tables: [v1-schema.sql](v1-schema.sql). It loads in Postgres, and one install decided under two rule versions with revenue joined to each has been tested.

```
server/            ingest, jobs, MCP
packages/engine/   decision function
packages/cli/      doctor, replay, reconcile
sdks/flutter/      Dart, Swift, Kotlin
skills/            agent skill for installing and checking
edge/              Worker for openmmp.io
site/  docs/
```

### Endpoints

| Method and path | Caller | Auth |
|---|---|---|
| `POST /v1/batch` | SDK | SDK key |
| `GET /v1/installs/{id}/attribution` | SDK | SDK key and install ID |
| `DELETE /v1/installs/{id}` | SDK | SDK key and install ID |
| `POST /v1/webhooks/revenuecat/{app}` | RevenueCat | Auth header, plus HMAC when enabled |
| `POST /v1/apple/skadnetwork`, `/v1/apple/adattributionkit` | Edge Worker | Apple's signature |
| `POST /mcp` | AI clients | Per-user token in M1, OAuth in M3 |

`/v1/batch` accepts up to 100 items, dedupes on client IDs and answers per item, so one bad event does not block the rest.

### Privacy

- Country comes from the IP address; the address is not stored.
- Advertising identifiers sit in their own table, are collected only with permission and expire after 90 days.
- No fingerprinting and no probabilistic matching.
- Deleting an install removes its identifiers, events, signals and decisions. Revenue records stay without a link to the device, which needs a legal check before M2.

## 7. Build order

Each step is one pull request that can be reviewed alone. Sizes are rough: S about a day, M two to three days, L about a week, for one person working with a coding agent.

| # | Pull request | Size | Done when |
|---|---|---|---|
| 1 | Repo scaffold, CI, local Postgres | S | Tests run on every pull request |
| 2 | Schema, migrations, row-level security | M | A test proves app A cannot read app B |
| 3 | Decision engine with receipts | M | Table-driven tests cover every rule, tie and outcome |
| 4 | Ingest API and job queue | M | Same batch sent twice stores once; jobs survive a restart |
| 5 | Edge Worker and Apple postbacks | M | Apple's development postback is verified and stored; a forged one is marked invalid |
| 6 | Flutter SDK: queue, install, sessions, events | L | Airplane-mode install arrives after reconnecting, on real iOS and Android phones |
| 7 | Apple Ads source | S | A real token gets an answer from Apple and a receipt |
| 8 | Play and Meta referrers | M | `utm_*` install shows its page; Meta sample decrypts |
| 9 | RevenueCat webhooks | S | Trial, renewal and refund land on the right install |
| 10 | CLI `doctor` and the agent skill | M | An agent given only the skill gets a fresh Flutter app to green |
| 11 | MCP server | M | Every tool answers; write attempts and cross-app reads fail |
| 12 | `replay` | S | Preview matches a full recompute exactly |
| 13 | `reconcile` with Apple Ads, App Store and RevenueCat totals | M | Seeded gaps are sorted into the right causes |
| 14 | First app, two weeks live | — | Exit test below |
| 15 | Google Ads source, Meta event send-back | M | Starts when Google approves and Meta campaigns run |

Steps 3 and 4 can run side by side after 2. Steps 7, 8 and 9 can run side by side after 6. Roughly five to seven weeks to step 13, then two weeks live.

**First useful moment: step 9.** From then on the first app can see revenue by source.

## 8. Exit test for M1

Two weeks of live traffic in the first app:

- Installs received are within 5% of first opens in an independent analytics tool.
- Apple Ads results agree with RevenueCat's own Apple Ads attribution on at least 95% of installs both saw, and every mismatch has a receipt.
- RevenueCat revenue matches within 1%, with the share that cannot be linked to an install stated.
- Crash-free rate does not move.
- At least one real budget or content decision was made from openMMP, and written down.

### Paid test

Ad-network rows are proven with a small, capped test, not assumed. The goal is to check measurement, not to grow the app.

| Order | Campaign | Proves | Installs needed | Budget cap |
|---|---|---|---|---|
| 1 | Website to both stores, no ads | Android `utm_*` per install; what iOS cannot show | Whatever the site brings | $0 |
| 2 | Apple Ads, search results, one country | Token exchange, campaign and keyword, receipts, agreement with RevenueCat | About 150 | $500 |
| 3 | Meta app installs, Android only | Referrer decryption, clicks and views | About 50 | $250 |
| 4 | Google App campaign, Android | `gclid` at first; campaign detail once the token is approved | About 50 | Set when the token arrives |

The caps assume $3 to $5 per install. Published 2025 Apple Ads averages run from about $1 to $3 depending on source and category, and one app can be far from its category's average. Stop at the cap or the install count, whichever comes first.

Rules for the test:

- **Start only after the release with the SDK is live in the stores** and `doctor` is green in production. Installs bought earlier can't be measured.
- **No age or gender targeting in Apple Ads.** Apple answers `attribution: false` for those campaigns, which would look like a bug.
- **Two Apple Ads campaigns, brand and non-brand.** People searching the app's name would often have installed anyway, so the two must not be averaged.
- **One network at a time for the first few days,** so a fault has one possible cause.
- **Update `running_channels` the day a campaign starts.** It decides organic versus unknown.

A network that misses its install count is marked unproven. It is not counted as passed.

## 9. Not in v1

Dashboard, deep links, deferred deep links, cost connectors, audiences, fraud scoring, other SDKs, accounts, billing, automatic budget changes.

Budget changes come later on purpose: an agent should earn that by having its past advice checked first. Proposals and the weekly brief start that record.

## 10. Risks and open questions

| Risk | Plan |
|---|---|
| A vendor adds "explain this install" | Likely in some form. Open rules, replay and raw SQL are harder to copy than a summary |
| Mostly "unknown" on iOS | True for everyone. Say it plainly and show how Apple's totals narrow it |
| SQL through MCP leaks or overloads | Read-only role, row-level security, time and row limits, tests that try to break out |
| SDK key abuse | Rate limits and anomaly flags now, signing later |
| Google refuses a developer token | `gclid` still shows that an Android install came from a Google ad, though not which campaign |

To confirm while building:

- Whether one conversion-value call covers both Apple frameworks. Apple says SKAdNetwork calls are mirrored, and also says to call both.
- Whether Firebase Analytics registers with SKAdNetwork by itself, which would conflict. Its data-collection page doesn't say.
- The exact string format of Meta's referrer, which its docs leave undefined.

## Sources

- AppsFlyer: [attribution model](https://support.appsflyer.com/hc/en-us/articles/207447053), [MCP](https://support.appsflyer.com/hc/en-us/articles/36349070304785--Closed-Beta-MCP), [AI usage report](https://www.appsflyer.com/resources/reports/ai-usage-report-2026/), [agents](https://www.appsflyer.com/products/agentic-ai), [pricing](https://www.appsflyer.com/pricing/)
- [Singular pricing](https://www.singular.net/pricing/), [Tenjin pricing](https://tenjin.com/pricing/), [Tenjin MCP](https://tenjin.com/mcp-server/), [Airbridge pricing](https://www.airbridge.io/pricing), [Airbridge MCP](https://help.airbridge.io/en/guides/mcp), [Kochava MCP](https://www.kochava.com/product/kochava-mcp-server/), [Linkrunner](https://www.linkrunner.io/), [Linkrunner AI](https://www.linkrunner.io/ai), [Branch pricing](https://www.branch.io/pricing/), [Adapty Attribution](https://adapty.io/attribution/)
- Apple Ads cost averages: [MobileAction 2026 benchmark report](https://www.mobileaction.co/report/apple-ads-2026-benchmark-report/cpa-search-results-ads/), [Adapty on variation within a category](https://adapty.io/blog/apple-ads-benchmarks-by-niche/)
- SDK source: [Adjust iOS](https://github.com/adjust/ios_sdk), [Adjust Android](https://github.com/adjust/android_sdk), [AppsFlyer Flutter plugin](https://github.com/AppsFlyerSDK/appsflyer-flutter-plugin), [OpenAttribution](https://github.com/OpenAttribution/open-attribution)
- Platform documentation: [RESOURCES.md](RESOURCES.md)
