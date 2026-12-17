ALTER TABLE "AgentConnection"
    ALTER COLUMN "scopes" SET NOT NULL,
    ADD CONSTRAINT "AgentConnection_scopes_check" CHECK (cardinality("scopes") BETWEEN 1 AND 8);

ALTER TABLE "AgentAction"
    ADD CONSTRAINT "AgentAction_status_check" CHECK (
        "status" IN ('PENDING','CANCELLED','REJECTED','POSTED') AND
        ("status" = 'PENDING') = ("decidedAt" IS NULL) AND
        ("status" = 'POSTED') = ("result" IS NOT NULL)
    ),
    ADD CONSTRAINT "AgentAction_auto_check" CHECK (
        "automaticSpend" IS NULL OR
        ("status" = 'POSTED' AND "tool" = 'record_expense' AND "automaticSpend" > 0)
    );

-- Also revoke if a password changes during a rollback to a pre-Connect server.
CREATE FUNCTION revoke_richscript_connections() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    WITH revoked AS (
        UPDATE "AgentConnection" SET "revokedAt" = CURRENT_TIMESTAMP, "codeHash" = NULL, "challenge" = NULL
        WHERE "userId" = NEW.id AND "revokedAt" IS NULL
        RETURNING id
    )
    UPDATE "AgentAction" SET status = 'CANCELLED', "decidedAt" = CURRENT_TIMESTAMP
    WHERE "connectionId" IN (SELECT id FROM revoked) AND status = 'PENDING';
    RETURN NEW;
END;
$$;

CREATE TRIGGER revoke_richscript_connections
AFTER UPDATE OF "passwordHash", email, "isActive", "deletedAt" ON "User"
FOR EACH ROW WHEN (
    OLD."passwordHash" IS DISTINCT FROM NEW."passwordHash" OR OLD.email IS DISTINCT FROM NEW.email
    OR NOT NEW."isActive" OR NEW."deletedAt" IS NOT NULL
)
EXECUTE FUNCTION revoke_richscript_connections();
