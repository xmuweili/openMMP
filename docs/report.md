# The report

Which ads, pages, page versions and sources bring installs and money.

```bash
docker compose exec -T server npm run -s report -w @openmmp/server -- --app <app id> --by version --from 2026-11-01 --to 2026-11-30
```

`--by` is `campaign`, `page`, `version`, `source` or `network`. Without dates it covers the last 30 days. Days are UTC, and both ends count.

## Every install and every dollar has one place

| `credit` | Meaning |
|---|---|
| `attributed` | A network or link identified the install |
| `organic` | Everything that could have sent it said no |
| `unknown` | Something that could have sent it could not answer. Never counted as organic |
| `pending` | Not decided yet |
| `existing_user` | Had the app more than an hour before the first install ever reached the server, so before it contained the SDK |
| `reinstall` | Had the app before. Known on iOS only |
| `not_linked` | Money from someone with no known install |

Only the first four are new installs. Only they have a campaign or page.

## The numbers

- **`revenue_received_usd`**: all money from the period, less refunds, whenever the customer installed. Before the store's cut, with tax. All rows together match RevenueCat.
- **`first_14_days`**: how new installs did in their first 14 days. Use this to compare campaigns or versions, because every install had the same time to pay. It covers only new installs at least 14 days old that opened after purchases were connected. `paid` leaves trials out and keeps buyers who were refunded.
- **`paid_percent_range`**: where the true share probably lies (95%). Few installs give a wide range.
- **`version_tests`**: which version of a page leads, and whether that is `settled` or could be luck. If not, about how many installs each version needs. Versions that ran on different dates can differ for other reasons.
- **Empty is not zero.** It means not known.
- **`notes`** say in words what is missing or uncertain. Read them first.

## Apple's totals

On iOS only visitors who [paste a link or sign in](web.md#5-recognise-single-visitors-on-iphone) can be recognised, and only they are in the rows. For all others Apple gives anonymous totals. They are under `apple`, for Apple's own latest finished week or month, and are never added to the rows:

`first_downloads = of_which_measured + only_in_total + without_campaign`

`of_which_measured` holds recognised installs downloaded within a day of the tap, because Apple counts no later ones.

## Apple's postbacks

If you run ads in other apps or on the web, `apple_postbacks` holds what Apple says about them on iOS: downloads by ad network and campaign number, by the day the postback arrived. They are anonymous too, and never added to the rows. See [postbacks.md](postbacks.md).

## What can mislead

- **Google Play's test tracks** count as real installs unless the app passes `environment: OpenMMPEnvironment.test`. One would also make tracking appear to start too early, and turn existing users into new ones.
- **On Android a reinstall** looks new.
- **Past days can still change.** On iOS an unknown install can become attributed when its user signs in, even weeks later.
- **One user ID for all guests** would give everyone's money to one install.
- **`internal`** as a source means the visitor came from another page of your site.
- **Anyone with the SDK key can send installs.** The key is in your app, so treat a sudden odd campaign with suspicion.

To change how installs are credited, see [the rules](rules.md). If a number differs from what Apple or RevenueCat shows, see [why](reconcile.md).

The report reads the view `mmp.install_sources`, one row per real install with the decision in force. Use it for your own SQL.
