# Milestone 1: first production app

## Goal

openMMP runs inside Remodel AI, a Flutter subscription app on iOS and Android whose website is a main source of installs. After two weeks of live traffic we can read installs and subscription revenue by source, including each website page and page version, open the receipt behind any of them, and explain where the numbers differ from other tools.

The design, build order and exit test are in the [v1 plan](v1-plan.md). This page tracks what maps to which issue and what has to start early.

## Build order and issues

| Step | Work | Issue |
|---|---|---|
| 1–2 | Scaffold, stack, schema and migrations | #1, #2 |
| 3 | Decision engine with receipts | #28 |
| 4 | Ingest API and job queue | #3 |
| 5 | Edge Worker and Apple postbacks | #8, #15 |
| 6 | Flutter SDK | #4 |
| 7 | Apple Ads | #5 |
| 8 | Play and Meta referrers | #6 |
| 9 | RevenueCat | #9 |
| 10 | Doctor and the agent skill | #29 |
| 11 | MCP server and weekly brief | #11 |
| 12 | Replay | #30 |
| 13 | Reconcile | #31 |
| 14 | Web script, click endpoint, Apple campaign-token import | #33 |
| 15 | Web click signals in the SDK | #33 |
| 16 | Report by page, version and source | #33 |
| 17 | Two weeks live, with the [paid test](v1-plan.md#paid-test) | #12 |
| 18 | Google Ads, Meta event send-back | #7, #10 |

Decisions needed along the way: privacy (#13) before step 6 ships, licence (#14) before anyone outside contributes.

## Start now, because these wait on other people

- **openmmp.io on Cloudflare (#15).** Apple posts to the root domain, so step 5 cannot finish without it, and it must be live before the first app release.
- **Google Ads developer token (#7).** Google decides when.
- **Meta referrer decryption key (#6).** Copy it from the app's settings in Meta's developer dashboard. Store it on the server only.
- **RevenueCat plan (#9).** Webhooks need the Pro plan.

## In the app release that carries the SDK

- `NSAdvertisingAttributionReportEndpoint` and `AttributionCopyEndpoint` set to `https://openmmp.io`. See [postbacks.md](postbacks.md).
- `setUserId` called with the same ID RevenueCat uses.
- One SDK in charge of Apple conversion values.
- A remote switch that turns openMMP off without a release.
