set local search_path to mmp;

-- What an AI assistant sends to read one app. Only the hash is kept, and
-- readers cannot see it.
alter table apps add column mcp_key_hash text unique;

create function app_for_mcp_key(key_hash text) returns uuid
  language sql stable security definer set search_path = ''
  as $$ select app_id from mmp.apps where mcp_key_hash = key_hash $$;
revoke execute on function app_for_mcp_key(text) from public;
grant execute on function app_for_mcp_key(text) to openmmp_server;

-- Functions every login may run, and that reach past a read-only query:
-- advisory locks fill the lock table that all apps share, log messages are
-- written to disk even from a read-only transaction, and xpath ignores
-- timeouts. (So do a few things that are not functions; server/src/readers.ts
-- limits what those can do.) Only a superuser can take functions away. For any
-- other owner this changes nothing; see docs/deploy.md.
do $$ declare f regprocedure; begin
  for f in select oid from pg_proc where pronamespace = 'pg_catalog'::regnamespace
           and (proname like 'pg\_%advisory%' or proname in ('pg_logical_emit_message', 'xpath', 'xpath_exists', 'xmlexists'))
  loop
    execute format('revoke execute on function %s from public', f);
    if f::text like '%advisory%' then execute format('grant execute on function %s to openmmp_server', f); end if;
  end loop;
end $$;
