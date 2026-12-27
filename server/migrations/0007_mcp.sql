set local search_path to mmp;

-- What an AI assistant sends to read one app. Only the hash is kept, and
-- readers cannot see it.
alter table apps add column mcp_key_hash text unique;

create function app_for_mcp_key(key_hash text) returns uuid
  language sql stable security definer set search_path = ''
  as $$ select app_id from mmp.apps where mcp_key_hash = key_hash $$;
revoke execute on function app_for_mcp_key(text) from public;
grant execute on function app_for_mcp_key(text) to openmmp_server;
