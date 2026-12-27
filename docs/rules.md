# Changing the rules

The rules decide which ad, link or page gets an install. They are a small file, [openmmp.yaml](../openmmp.example.yaml). Keep it in your own repository and review changes like code.

## 1. Get the rules in force

```bash
docker compose exec -T server npm run -s rules -w @openmmp/server -- --app <app id> > openmmp.yaml
```

## 2. See what a change would move

Edit the file, then:

```bash
docker compose exec -T server npm run -s rules -w @openmmp/server -- --app <app id> --preview < openmmp.yaml
```

This decides every install again beside the live results and changes nothing. [Your AI assistant](assistant.md) can do the same with `replay_preview`.

- **`outcomes`**: how many installs are attributed, organic and unknown now, and how many would be.
- **`moves`**: from which source to which, with the number of installs, all the money those installs ever brought, and examples with the reasons before and after. The 20 largest are listed.
- All new installs since the beginning are counted, so the numbers are larger than in a [report](report.md) of 30 days. Existing users, reinstalls and test builds are left out, because the report credits them to no source.

## 3. Put it in force

```bash
docker compose exec -T server npm run -s rules -w @openmmp/server -- --app <app id> --activate < openmmp.yaml
```

Only this command can do it. An assistant cannot.

Past installs are decided again too. The report shows the old results until the command ends, and then the new ones, never a mix. That takes seconds for most apps. Installs keep arriving meanwhile, but new ones stay `pending` until it ends, and so does a request to delete an install. If the command stops halfway, nothing has changed; run it again.

Every version of the rules is kept. Results are kept for the version in force and the one before, about 1 KB per install each.

## Go back

Activate the earlier file, or print an earlier version first. It gets a new number.

```bash
docker compose exec -T server npm run -s rules -w @openmmp/server -- --app <app id> --version 1 > old.yaml
docker compose exec -T server npm run -s rules -w @openmmp/server -- --app <app id> --activate < old.yaml
```

## Before you change `running_channels`

The list applies to all installs, past ones too. Adding a channel that openMMP cannot rule out turns organic installs into unknown ones, even those from before the campaign began. Today that is Google Ads, TikTok and Snap everywhere, and Meta and the website on iOS. The preview shows how many.

## When a campaign starts or ends

`running_channels` lists everything that could be sending installs. If one of them can't say yes or no about an install, that install is "unknown" instead of "organic". Give each its days, in UTC:

```yaml
running_channels: [website, apple_ads from 2026-12-27, meta_ads from 2026-11-01 to 2026-11-30]
```

- **On the day a campaign starts,** add the channel with `from` and that day. Without it, every install before that day would become uncertain too.
- **When it ends,** add `to` and the last day. Do not remove the entry, or installs from that time would look organic. It counts a little longer by itself, because someone can install days after seeing the last ad.
- A channel that ran twice is listed twice.

The names are `apple_ads`, `google_ads`, `meta_ads`, `tiktok_ads`, `snap_ads` and `website`.
