CREATE TABLE "ConnectControl" (id integer PRIMARY KEY CHECK(id=1), paused boolean NOT NULL DEFAULT false);
INSERT INTO "ConnectControl"(id) VALUES(1);
ALTER TABLE "ConnectControl" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON "ConnectControl" FROM PUBLIC;
DO $$ DECLARE r text;
BEGIN
 FOR r IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated') LOOP
 EXECUTE format('REVOKE ALL ON "ConnectControl" FROM %I',r);
 END LOOP;
END $$;
