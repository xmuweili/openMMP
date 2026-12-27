# Is it set up right?

Doctor looks at what has arrived and says what works, what is missing and what to do next. It changes nothing.

```bash
docker compose exec -T server npm run -s doctor -w @openmmp/server
```

It checks every app, or one with `-- --app <app id>`. An [AI assistant](assistant.md) has the same as the tool `run_doctor`.

| State | Means |
|---|---|
| `ok` | Seen working, with numbers and times |
| `waiting` | Always needed, or begun, and not seen yet |
| `problem` | Something arrived or ran, and shows a fault |
| `not used` | Nobody has begun with it. That is fine |

**Green** means that every check is `ok` or `not used`. The last line lists what is `not used`, and the command ends with status 0 only when all apps are green. An `ok` can be old, so look at its time after a change.

| Check | Looks at |
|---|---|
| `server` | The database answers and the app is registered |
| `key` | Anything arrived with the SDK key. Requests with a wrong key are refused and leave no trace |
| `install` | Test and real installs. Debug builds, simulators and TestFlight are test |
| `events` | Sessions, and events of your own |
| `user` | Installs with a user ID, which purchases need |
| `revenuecat` | Purchases, and how many are linked to an install |
| `apple_ads` | What Apple answered to the phones' tokens |
| `apple_postbacks` | [Apple's anonymous ad reports](postbacks.md) that arrived with a valid signature, real and test |
| `google_play`, `meta_ads` | What Google Play and Meta's apps said on Android |
| `website` | Page views, store clicks, and visitors recognised by a pasted link or a user ID |
| `apple_reports` | Imports of [Apple's numbers](web.md#4-import-apples-numbers) |
| `channels` | Whether every channel that was seen is in [`running_channels`](rules.md#when-a-campaign-starts-or-ends) |
| `jobs` | Work that failed or is late |

**On the first day** `key`, `install` and `events` are waiting. One launch of a debug build turns them `ok`. If you track only a website, `install` and `events` stay waiting until the app has the SDK. That is expected. **Before you pay for ads,** `install` should show real installs.

The output holds no keys, no user IDs and nothing written by strangers, so you can paste it.

## Let a coding agent set it up

[skills/openmmp](../skills/openmmp/SKILL.md) tells a coding agent how to add the SDK, the website script and RevenueCat, and to use doctor until it is green. Copy the folder to where your agent looks for skills, for example `~/.claude/skills/` for Claude Code.
