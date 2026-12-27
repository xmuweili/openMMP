# Why don't the numbers match?

Puts openMMP beside what Apple and RevenueCat count, and sorts the gap into causes.

```bash
docker compose exec -T server npm run -s reconcile -w @openmmp/server -- --app <app id> --from 2026-11-01 --to 2026-11-30
```

An [AI assistant](assistant.md) has the same as the tool `reconcile`. Days are UTC, and both ends count. Without dates it covers 30 days up to three days ago, because Apple's counts are final only then.

## What is compared

| `compare` | Theirs | openMMP's |
|---|---|---|
| `downloads` (iOS) | Every download Apple counted, first-time and again | New installs, as in [the report](report.md) |
| `apple_ads` (iOS) | Installs Apple said yes for, or the total you give | New installs credited to Apple Ads |
| `revenue` | What RevenueCat sent, or the total you give | Revenue from new installs, which the report shows by source |
| `app_store_sales` (iOS) | Apple's sales in the App Store | Everything RevenueCat sent |

`downloads` and `app_store_sales` need [Apple's reports](web.md#4-import-apples-numbers), imported from before the period until two days after it. What cannot be compared is under `not_compared`, with the reason. On Android only `revenue` can be.

## Add what you see in their dashboards

By themselves, `revenue` and `apple_ads` only sort what reached openMMP. **To find what never arrived, give the total you see:**

- **RevenueCat:** the Revenue chart, Charts v3, type Revenue, in USD, for the same days. If the project has several apps, filter it to this one.
- **Apple Ads:** the column Installs (Total), for this app and the same days. Its days are in your account's time zone, unless you choose UTC in the footer. Say which.

```bash
... --revenuecat-revenue-usd 1050.20 --apple-ads-installs 210 --apple-ads-time-zone America/New_York
```

`--apple-ads-campaign <id>` compares one campaign.

## Read it

`gap` is theirs less ours: plus means that they have more. **The causes and `unexplained` add up to the gap exactly.** Each install and each payment has at most one cause, and only if a stored record shows it.

| `cause` | Meaning |
|---|---|
| `existing_user`, `reinstall` | Had the app before, so no source is credited. Beside a total you give for Apple Ads, `reinstall` is only a clue, for the reason below |
| `before_the_sdk` | Downloaded on days before the first install ever reached openMMP |
| `opened_on_another_day` | Apple counts the download, openMMP the first open. One was inside these days, the other not |
| `time_zone` | The same, because days in Apple Ads begin at another hour |
| `outranked`, `rejected`, `undetermined` | Apple said yes, and [your rules](rules.md) decided otherwise. `explain_install` shows why |
| `pending` | Not decided yet with Apple's answer |
| `not_linked` | Money of a customer with no known install |
| `test_install` | Real money of a customer known only from a test build |
| `other_store` | Sold on the web or in another store |

- **`unexplained`** is what no record accounts for. It is empty when there was no outside total to compare with. Plus and minus cancel out in it, so a small one does not prove that all is well.
- **`clues`** are facts that may be part of it, such as purchases without a price. They do not prove how much.
- **Sandbox purchases** are on neither side. Nor are test builds in `downloads` and `apple_ads`.
- **Refunds** count on the day they happen, on both sides.

## Usual reasons for what is unexplained

openMMP cannot see these, so it never names them as a cause.

| In | They have more | openMMP has more |
|---|---|---|
| `downloads` | Never opened, or only offline. No consent, if your app asks first. Downloads to a Mac, Apple TV or Vision Pro | Phones set up from a backup. Installs sent by a stranger who has the SDK key |
| `apple_ads` | Never opened, or a version without the SDK. Ad groups that target age or gender: Apple always tells the phone no | A filter in Apple Ads, or tap-through installs only. People who came back: Apple can say yes to them again within 30 days of an ad |
| `revenue` | Webhooks that never arrived. Purchases before the webhook existed. Ad revenue | A chart set to proceeds or to one store. Refunds of earlier subscription periods, which RevenueCat does not send |
| `app_store_sales` | Webhooks that never arrived. The price of the app itself | Refunds of earlier subscription periods |

Two things can move `app_store_sales` either way: exchange rates, and renewals at the start or end of the period, which Apple can charge up to a day before the date RevenueCat gives.
