-- When the phone says the app was first put on it. People who had the app before
-- it contained the SDK open it "for the first time" after the update; this is
-- how to tell them from new installs.
alter table mmp.installs add column installed_at timestamptz;
