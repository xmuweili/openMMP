-- Opens the campaign details Meta puts on Android phones ("Install Referrer
-- Decryption Key" in Meta's app dashboard). Readers cannot see it.
alter table mmp.apps add column meta_key text check (meta_key ~ '^[0-9a-f]{64}$');
