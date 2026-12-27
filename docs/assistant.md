# Ask your AI assistant

Connect Claude, Cursor or Codex to openMMP and ask:

- Which page or ad brought the most revenue in the last 30 days, and how sure are we?
- Is the new version of the pricing page better?
- Why was this customer credited to Apple Ads?
- RevenueCat says $1,050 and the report shows $600 by campaign. Why?
- What would change if clicks counted for 14 days instead of 7?

The assistant can only read, and only the one app its key is for. Every number comes from openMMP, not from the assistant.

## 1. Make a key

```bash
docker compose exec -T server npm run set-secret -w @openmmp/server -- --app <app id> --name mcp
```

It prints one line, `Authorization: Bearer omr_...`. Running it again replaces the key and cuts off whoever used the old one. Each app has one key, so iOS and Android are two connections.

## 2. Connect

**Claude Code**

```bash
claude mcp add --transport http openmmp https://YOUR-DOMAIN/mcp --header "Authorization: Bearer omr_..."
```

**Claude on the web, desktop and phone:** Settings, Connectors, Add custom connector. The URL is `https://YOUR-DOMAIN/mcp`. Choose API key with "Authorization: Bearer", and paste the key without the word Bearer. To change the key, remove the connector and add it again.

**Cursor**, in `mcp.json`:

```json
{ "mcpServers": { "openmmp": { "url": "https://YOUR-DOMAIN/mcp", "headers": { "Authorization": "Bearer ${env:OPENMMP_KEY}" } } } }
```

**Codex**, in `~/.codex/config.toml`:

```toml
[mcp_servers.openmmp]
url = "https://YOUR-DOMAIN/mcp"
bearer_token_env_var = "OPENMMP_KEY"
```

**ChatGPT on the web** accepts only servers with OAuth, which openMMP does not have yet.

Never put the key in a URL: addresses end up in logs.

## 3. Ask

| Tool | Answers |
|---|---|
| `report` | Which campaign, page, version, source or network brings installs and money. The same as [the report](report.md) |
| `reconcile` | Why numbers differ from Apple's or RevenueCat's, by cause. The same as [reconcile](reconcile.md) |
| `explain_install` | Why one install was credited, by install ID or your user ID |
| `run_doctor` | What is set up, what is missing and what to do next. The same as [doctor](doctor.md) |
| `replay_preview` | What would move if the [rules](rules.md) changed. It cannot change them |
| `query` | Anything else, with SQL the assistant writes |
| `describe_schema` | What the tables and numbers mean |

There is also a prompt, `weekly_brief`. Where prompts have no menu, paste this:

```text
Write my weekly brief for this app. Use openMMP's report tool.
1. Call it by campaign for the last 7 full days (to = yesterday, UTC) and for the 7 days before. Then by campaign and by version for the last 60 days.
2. In under 250 words:
   What changed: new installs and revenue received, both weeks.
   What makes money: up to three, by first_14_days over 60 days. On iOS use apple with its dates, and compare two Apple periods only if their dates differ.
   Do next: at most three lines starting Scale, Hold or Stop, with the numbers.
   How sure: the unknown share, revenue linked to no install, and any note that could change the advice.
3. If fewer than 10 installs paid, or ranges overlap, the only advice is Hold. Say how many more installs would settle it if version_tests says so.
4. If a note says something is not set up, make that the first line of Do next.
5. If I gave you last week's brief, say what happened since to each thing it advised, without claiming the advice caused it. Otherwise skip this.
A quiet week is a fine result. Say so in one line.
```

## Safety

- **SQL runs as a login that can only read this app.** One SELECT at a time, for at most 10 seconds and 200 rows. Keys, raw bills and other apps' data are out of reach. Apps on the same server can see each other's app IDs, and so which store page they belong to.
- **What the assistant reads goes to the company behind it.** That includes user IDs, so do not use email addresses as user IDs.
- **Campaign names, page names and events can be written by strangers**, because the SDK key is inside your app. They are marked as data, but an assistant that can also send email or browse could still be talked into something. Be careful with that combination.
