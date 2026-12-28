-- Provider alerts to administrators: one row per provider connection and kind of trouble, kept while the trouble lasts.
-- The row is the claim, inserted before sending, so replicas and restarts send each alert at most once, and
-- "lastSeenAt" moves on every check that still sees the trouble: a row unseen for a day goes, and the next trouble of
-- its connection is news again. States and retries as in 20261008150000_usage_limit_alerts.
-- The table is new and starts empty, so ordinary DDL in one transaction is safe.
CREATE TYPE "ProviderHealthAlertKind" AS ENUM ('failing', 'key_rejected', 'quota_exhausted');

CREATE TABLE "ProviderHealthAlert" (
  "id" TEXT NOT NULL,
  "connectionId" TEXT NOT NULL,
  "kind" "ProviderHealthAlertKind" NOT NULL,
  "state" "UsageLimitAlertState" NOT NULL DEFAULT 'claimed',
  "attempts" INTEGER NOT NULL DEFAULT 1,
  "claimedAt" TIMESTAMP(3) NOT NULL,
  "settledAt" TIMESTAMP(3),
  "lastSeenAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ProviderHealthAlert_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ProviderHealthAlert_attempts_check" CHECK ("attempts" >= 1),
  CONSTRAINT "ProviderHealthAlert_connectionId_fkey" FOREIGN KEY ("connectionId")
    REFERENCES "ProviderConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "ProviderHealthAlert_connectionId_kind_key" ON "ProviderHealthAlert"("connectionId", "kind");
