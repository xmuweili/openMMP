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

The SDK key is shown once. Next: [track your website](web.md).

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

## Apple's numbers

With `APPLE_KEY_ID`, `APPLE_ISSUER_ID` and `APPLE_KEY` in `.env`, the server imports new reports every six hours. They have to be started once, as described in [web.md](web.md#4-import-apples-numbers).
