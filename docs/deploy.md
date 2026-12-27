# Running openMMP on a server

openMMP is one container and a Postgres database, version 16 or newer.

## On one machine

You need a Linux machine with [Docker](https://docs.docker.com/engine/install/), ports 80 and 443 open, and a domain name that points to it. One or two GB of memory is enough to start.

```bash
git clone https://github.com/xmuweili/openMMP.git && cd openMMP
cp .env.example .env        # then set DOMAIN and POSTGRES_PASSWORD
docker compose up -d --build --wait
curl https://YOUR-DOMAIN/healthz
```

The certificate for HTTPS is fetched and renewed by itself. Register an app:

```bash
docker compose exec server npm run create-app -w @openmmp/server -- \
  --name "My app" --platform ios --store-id 123456789 --apple-provider 1234567
```

The SDK key is shown once. Then see what is connected and what to do next, now and whenever something seems missing:

```bash
docker compose exec -T server npm run -s doctor -w @openmmp/server
```

More in [doctor.md](doctor.md). Next: [track your website](web.md).

**Update:** `git pull && docker compose up -d --build --wait`. Database changes are applied when the server starts.

**Back up** every day, and copy the file to another machine:

```bash
docker compose exec -T postgres pg_dump -U openmmp -Fc openmmp > openmmp-$(date +%F).dump
```

`docker compose down` keeps the data. `docker compose down -v` deletes it.

## On a container host with managed Postgres

Build the [Dockerfile](../Dockerfile) and set `DATABASE_URL`. The settings are in [development.md](development.md#settings). Five things to get right:

- **Keep one instance running, with its CPU on between requests.** The server also works through a job queue. A host that stops idle containers stops that too.
- **The database login must be allowed to create roles.** They keep apps apart from each other.
- **Set `CLIENT_IP_HEADER`** to the header your host puts the caller's address in. Without it all visitors share one rate limit.
- **Use `/healthz`** as the health check.
- **For [AI assistants](assistant.md),** `DATABASE_URL` must lead straight to Postgres, not through a pooler such as PgBouncer, because their SQL runs as a login of its own. Give openMMP a database of its own too.

  Two protections against a careless or hostile query come with the setup for one machine and have to be added elsewhere. Limit the memory and temporary disk space of a connection if your host lets you (`temp_file_limit`). And if the login in `DATABASE_URL` is not a superuser, have an admin run the last block of [0007_mcp.sql](../server/migrations/0007_mcp.sql) in openMMP's database: it takes away functions that could block every app at once. The same admin can run `grant set on parameter log_min_messages to <login>`, so that a failed query cannot write huge values to the database's log.

  A few kinds of query ignore every time limit. The server lets at most two of them pile up and then refuses more SQL. If assistants keep hearing that earlier queries are still running, restart Postgres.

## Apple's postbacks

Only for ads in other apps or on the web on iOS. Apple posts to the bare domain, so whatever serves `example.com` has to pass two paths on to the server. See [postbacks.md](postbacks.md).

## Apple's numbers

With `APPLE_KEY_ID`, `APPLE_ISSUER_ID` and `APPLE_KEY` in `.env`, the server imports new reports every six hours. They have to be started once, as described in [web.md](web.md#4-import-apples-numbers).
