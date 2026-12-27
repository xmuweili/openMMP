# Apple's anonymous ad reports

When an ad in another app or on the web leads to an install, Apple tells the ad network without saying who installed. It can send the developer a copy. Apple calls these postbacks. They come from two systems, SKAdNetwork and AdAttributionKit, and are the only thing Apple gives for ads such as Meta's or TikTok's on iOS.

openMMP receives the copies, checks Apple's signature on each and counts them by ad network. They hold no install, so they stand beside the [report](report.md) and are never added to it.

You need this only if you run such ads. Apple Ads are measured per install [in another way](../sdks/flutter/README.md#apple-ads).

## 1. Pass on two paths

Apple ignores subdomains. For an app that names `https://in.example.com` it still posts to `example.com`:

```
https://example.com/.well-known/skadnetwork/report-attribution/
https://example.com/.well-known/appattribution/report-attribution/
```

The openMMP server answers both. If it runs on a subdomain, whatever serves `example.com` has to pass the two paths on unchanged, with the last slash, and return the server's status. On Cloudflare the small Worker in [edge/](../edge/README.md) does that.

Check it with the example Apple publishes. It belongs to no app of yours and counts nowhere:

```bash
curl https://example.com/.well-known/appattribution/report-attribution/ -d '{"jws-string":"eyJraWQiOiJhcHBsZS1kZXZlbG9wbWVudC1pZGVudGlmaWVyXC8xIiwiYWxnIjoiRVMyNTYifQ.eyJwb3N0YmFjay1pZGVudGlmaWVyIjoiODU1NDZFQjctRkQzOS00NEJDLTg5OTAtQzk4QTRBQzM2QTQ5IiwicHVibGlzaGVyLWl0ZW0taWRlbnRpZmllciI6MCwibWFya2V0cGxhY2UtaWRlbnRpZmllciI6ImNvbS5hcHBsZS5BcHBTdG9yZSIsImltcHJlc3Npb24tdHlwZSI6ImFwcC1pbXByZXNzaW9uIiwiYWQtbmV0d29yay1pZGVudGlmaWVyIjoiZGV2ZWxvcG1lbnQuYWRhdHRyaWJ1dGlvbmtpdCIsImRpZC13aW4iOnRydWUsInBvc3RiYWNrLXNlcXVlbmNlLWluZGV4IjowLCJjb252ZXJzaW9uLXR5cGUiOiJyZS1lbmdhZ2VtZW50Iiwic291cmNlLWlkZW50aWZpZXIiOiIxMjM0IiwiYWR2ZXJ0aXNlZC1pdGVtLWlkZW50aWZpZXIiOjEwNzM4MDI3NzU2fQ.bAdNwKd6OfHK9tofvjjua4X_JPcFTxXPQSspD9gZkinw97pY7R1aI-LSjl-oxZZF3_K2H5JK5TSEBee4_1U4oQ"}'
```

The answer is `{"status":"stored","signature_valid":true}`, or `duplicate` the second time.

## 2. Tell the app

In `ios/Runner/Info.plist`, with your own domain:

```xml
<key>NSAdvertisingAttributionReportEndpoint</key>
<string>https://example.com</string>
<key>AttributionCopyEndpoint</key>
<string>https://example.com</string>
<key>EligibleForAdAttributionKitReengagementPostbackCopies</key>
<true/>
```

The first is for SKAdNetwork (copies from iOS 15), the second for AdAttributionKit (iOS 17.4). The third adds people who had the app and came back through an ad (iOS 18); leave it out if you don't want those. **An app can name one domain only.** If the keys hold another tool's domain, that tool stops receiving its copies when you change them.

## 3. Decide who speaks to Apple

Apple sends nothing until the app has set a *conversion value*, which says how far a customer got. **Only one SDK in the app may set it,** because the last one wins. AppsFlyer, Adjust and similar tools do, if you use them for these ads. Firebase Analytics [tells Apple about the first launch by itself](https://support.google.com/analytics/answer/13167628), and can set values if you configured them in Google Analytics.

- **Another SDK does it:** change nothing. openMMP still counts the copies.
- **openMMP should do it:** pass `registerWithAppleAds: true` to `OpenMMP.init`. The first launch then sets 0 and `low`. An app update that brings openMMP counts as a first launch too, so if another tool set values until now, that 0 replaces the values of people who installed in the weeks before. Set better ones as things happen:

```dart
OpenMMP.updateAppleConversion(20, AppleCoarseValue.medium);              // started a trial
OpenMMP.updateAppleConversion(63, AppleCoarseValue.high, lock: true);    // paid, nothing better can follow
```

The first number is 0 to 63 and you choose what it means. Agree on it with the ad network, which learns from the same values.

- Apple reports up to three periods after the first launch: days 0 to 2, 3 to 7 and 8 to 35. The number counts only in the first, and only when enough people are involved. Otherwise Apple gives `low`, `medium` or `high`, or nothing.
- Each period needs a value of its own to be reported.
- `lock` ends the period now. Nothing more is taken until the next one begins.
- For ads made for SKAdNetwork 3 or older, only a higher number than the last one counts.

| iOS | What it takes |
|---|---|
| 17.4 and later | Everything, for both systems |
| 16.1 | Everything, for SKAdNetwork |
| 14 to 16.0 | The number |
| 13 | Only that the app was opened |

`updateAppleConversion` follows consent like the rest of the SDK: nothing before `start`, nothing after `setConsent(analytics: false)`.

## 4. Say that the ads run

Add the network to [`running_channels`](rules.md#when-a-campaign-starts-or-ends), such as `meta_ads from 2026-12-27`. Nobody can recognise a single install from these ads. Without the entry openMMP can take them for organic; with it they are unknown, which is the truth. The list knows `google_ads`, `meta_ads`, `tiktok_ads` and `snap_ads`. Installs from any other network can still look organic.

## 5. Try it without an ad

On an iPhone with iOS 18 or later and Developer Mode on:

1. Install the app from the App Store, a version with the steps above. Apple gives a build from Xcode the app ID 0, so openMMP cannot tell whose it is.
2. Settings, Developer, Development Postbacks: enter the bundle ID, tap Configure Development Postbacks, then Use Developer Postback URL.
3. Open the app, so that it sets a value.
4. Back in the settings, tap Transmit Development Postbacks. If nothing goes out, the period has not ended yet. AdAttributionKit Developer Mode, in the same settings, shortens it to three minutes.

[Doctor](doctor.md) then shows a test postback under `apple_postbacks`. Test ones are kept out of the report. Simulators cannot do this. If you use Developer Mode and click a real web ad, Apple may send a postback that looks like any other.

With a build from Xcode, look for it yourself:

```bash
docker compose exec -T postgres psql -U openmmp -c "select received_at, signature_valid, problem, raw from mmp.apple_postbacks where app_id is null order by received_at desc limit 5"
```

## Reading the numbers

The [report](report.md) has them under `apple_postbacks`:

| Field | Meaning |
|---|---|
| `ad_network_id` | Apple's ID for the ad network |
| `source_id` | The network's number for the campaign, 2 to 4 digits. Apple shortens it when few people are involved, so one campaign can appear under a long and a short number. Ask the network what the digits mean |
| `first_downloads`, `redownloads`, `re_engagements` | New customers, people who had the app before, and people who still had it |
| `conversion_values` | How often each value came |
| `without_value` | How often none came. Apple held it back, or the app set none. Not the same as 0 |

- **Days are days of arrival.** Apple gives no date of the install. The first postback comes one to two days after its period ends, so usually within four days of the first launch. Later ones take up to six days.
- **Each install counts once,** by the postback for its first period. Later ones are in the table `mmp.apple_postbacks`.
- **The same install can also be in the rows,** often as `unknown`. Nothing can tell which.
- **Apple signs the app, the ad network and the campaign, but not the value.** Whoever holds a postback, such as the ad network, could send it here first with another value.
- `null` means that no postback has ever come. That is not zero.

## What is stored

Each postback as it arrived, with no address of the phone, no install and no user. One without a valid signature is stored apart, with the reason in `problem`. It is never counted, and assistants cannot see it. At most 100 of those are kept an hour, so nobody can fill the disk quickly. Assistants also cannot see the original of a valid one (`raw`), because text that Apple did not sign could have been added to it.

A postback for an app that is not registered is kept without an app, and stays so when the app is registered later.

Checked against Apple's published, signed examples: SKAdNetwork 2.2, 3.0 and 4.0, and AdAttributionKit with a development key. Apple publishes none for SKAdNetwork 2.0 and 2.1, or for AdAttributionKit's production key, so those follow its description only. It does not say which key signs test postbacks of SKAdNetwork. If it is not the usual one, they are kept as not valid.
