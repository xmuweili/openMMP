# Milestone 1: first production app

## Goal

openMMP runs inside Remodel AI, a Flutter subscription app on iOS and Android, next to its current measurement setup. After two weeks we can read installs and subscription revenue by campaign for Apple Ads, Google and Meta from openMMP, and we know where its numbers differ from the ad platforms and why.

Nothing in this milestone needs to work for a second app. It does need to be built so a second app is possible.

## What is in

- A Flutter SDK that reports installs, sessions, events and identifiers.
- A server that stores them and runs attribution.
- Attribution for Apple Ads, Google Ads and Meta on Android.
- An endpoint for Apple's SKAdNetwork and AdAttributionKit postbacks.
- RevenueCat revenue joined to installs.
- Conversions sent to Meta so its campaigns can optimise.
- Reports as SQL views, with an MCP server for plain-language questions.

## What is out

Dashboard, self-hosting packaging, deep links, cost connectors, other SDKs, accounts and billing. These belong to milestones 2 and 3.

## Order of work

Each step is one pull request, or a small group of them. Issue numbers refer to this repository.

| Step | Pull request | Issues | Depends on |
|---|---|---|---|
| 1 | Architecture note and stack choice | #1, #13, #14 | — |
| 2 | Schema and migrations | #2 | 1 |
| 3 | Ingest API | #3 | 2 |
| 4 | Flutter SDK core | #4 | 3 |
| 5 | Apple Ads attribution | #5 | 4 |
| 6 | Android install referrer and Meta decryption | #6 | 4 |
| 7 | Apple postback endpoint | #8 | 2 |
| 8 | RevenueCat webhooks | #9 | 2 |
| 9 | Google Ads attribution | #7 | 4, and Google's token approval |
| 10 | Meta conversions send-back | #10 | 4 |
| 11 | Reports and MCP server | #11 | 5, 6, 8 |
| 12 | Ship in Remodel AI and compare | #12 | all of the above |

Steps 5 to 8 can run in parallel once step 4 is done.

## Start these now, because they wait on other people

- **Google Ads API developer token.** Apply for Basic Access on a manager account. Step 9 is blocked until Google approves.
- **Meta install referrer decryption key.** Copy it from the app's settings in the Meta developer dashboard.
- **Apple postback copies.** Add the `NSAdvertisingAttributionReportEndpoint` key to the app's Info.plist in the release that carries the SDK, pointing at the openMMP domain.
- **openmmp.io on Cloudflare.** The postback endpoint and the SDK's ingest URL should live on this domain from day one, so the domain move (#15) comes before the first app release.

## Exit test

For two weeks of live traffic:

- Installs by campaign in openMMP against each ad platform's own report.
- Subscription revenue by campaign in openMMP against RevenueCat totals.
- Total installs against App Store Connect and Google Play Console.

Every gap gets a written cause. The write-up is the basis for the public alpha announcement.

## Risks

| Risk | Effect | Fallback |
|---|---|---|
| Google does not approve a developer token | No per-install Google attribution | Use `gclid` from the Play install referrer on Android and Apple postbacks on iOS |
| Meta rejects install events from a non-partner | Meta campaigns cannot optimise on openMMP events | Keep the Meta SDK for optimisation; use openMMP for reporting |
| Low opt-in to tracking on iOS | Few deterministic matches on iOS | Lean on Apple postbacks; this is the same for every measurement tool |
