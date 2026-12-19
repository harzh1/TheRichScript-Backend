CREATE TYPE "AccountRole" AS ENUM ('USER','ADMIN');
ALTER TABLE "User" ADD COLUMN role "AccountRole" NOT NULL DEFAULT 'USER';
CREATE UNIQUE INDEX one_admin ON "User"(role) WHERE role='ADMIN';
CREATE TABLE "AdminCredential" (
 "userId" text PRIMARY KEY REFERENCES "User"(id) ON DELETE RESTRICT,
 secret text NOT NULL, counter bigint NOT NULL
);
CREATE TABLE "AdminSession" (
 digest text PRIMARY KEY, "userId" text NOT NULL REFERENCES "AdminCredential"("userId"),
 expires timestamptz NOT NULL
);
CREATE TABLE "AdminAudit" (
 id bigserial PRIMARY KEY, actor text NOT NULL, action text NOT NULL, target text NOT NULL,
 created timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE "ClientReview" (
 callback text PRIMARY KEY, status text NOT NULL CHECK(status IN ('VERIFIED','BLOCKED','UNVERIFIED')),
 scopes text[] NOT NULL, evidence text NOT NULL, updated timestamptz NOT NULL DEFAULT now()
);
DO $$ DECLARE t text; r text;
BEGIN
 FOREACH t IN ARRAY ARRAY['AdminCredential','AdminSession','AdminAudit','ClientReview'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);
 EXECUTE format('REVOKE ALL ON %I FROM PUBLIC',t);
 FOR r IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated') LOOP
 EXECUTE format('REVOKE ALL ON %I FROM %I',t,r);
 END LOOP;
 END LOOP;
END $$;
ALTER TABLE "AgentConnection" ADD COLUMN "verifiedCallback" boolean NOT NULL DEFAULT false;
