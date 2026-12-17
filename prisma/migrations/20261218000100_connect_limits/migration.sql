CREATE TABLE "ConnectWindow" (
    "key" CHAR(64) PRIMARY KEY,
    "count" INTEGER NOT NULL CHECK ("count" > 0),
    "expiresAt" TIMESTAMPTZ NOT NULL
);
CREATE INDEX "ConnectWindow_expiresAt_idx" ON "ConnectWindow" ("expiresAt");
CREATE INDEX "AgentActivity_createdAt_idx" ON "AgentActivity" ("createdAt");
CREATE INDEX "AgentAction_createdAt_idx" ON "AgentAction" ("createdAt");
