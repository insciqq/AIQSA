import { Prisma, type PrismaClient } from "@prisma/client";

export type ProviderHealthAlertKind = "failing" | "key_rejected" | "quota_exhausted";
export type ProviderHealthAlertKey = Readonly<{ connectionId: string; kind: ProviderHealthAlertKind }>;

export type ProviderHealthAlertStore = Readonly<{
  /** Claims an alert not claimed yet, or undelivered with a retry due; its row id, or null. Concurrent calls claim it once. */
  claim(key: ProviderHealthAlertKey, now: Date): Promise<string | null>;
  /** Settles a claimed row; `undelivered` lets a later check claim it again. */
  settle(id: string, state: "delivered" | "undelivered", now: Date): Promise<void>;
  /** Marks the alerts whose trouble a check still sees. */
  touch(keys: readonly ProviderHealthAlertKey[], now: Date): Promise<void>;
  /** Removes alerts whose trouble no check has seen since `time`. */
  pruneUnseenSince(time: Date): Promise<void>;
}>;

/** Claims of an alert that reached nobody, the first included. */
export const PROVIDER_ALERT_MAX_ATTEMPTS = 6;
/** How long an undelivered alert waits before a later check claims it again. */
export const PROVIDER_ALERT_RETRY_MS = 30 * 60_000;

/** Prisma stores `DateTime` as UTC `timestamp(3)`; bind instants in UTC whatever the session time zone is. */
function utcTimestamp(value: Date): Prisma.Sql {
  return Prisma.sql`(${value}::timestamptz AT TIME ZONE 'UTC')`;
}

export function createProviderHealthAlertStore(database: Pick<PrismaClient, "$queryRaw" | "providerHealthAlert">): ProviderHealthAlertStore {
  return {
    async claim({ connectionId, kind }, now) {
      const retryDue = utcTimestamp(new Date(now.getTime() - PROVIDER_ALERT_RETRY_MS));
      const rows = await database.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        INSERT INTO "ProviderHealthAlert" ("id", "connectionId", "kind", "claimedAt", "lastSeenAt")
        -- A connection deleted since the read has nothing left to alert.
        SELECT gen_random_uuid()::text, connection."id", ${kind}::"ProviderHealthAlertKind", ${utcTimestamp(now)}, ${utcTimestamp(now)}
        FROM "ProviderConnection" AS connection WHERE connection."id" = ${connectionId}
        ON CONFLICT ("connectionId", "kind") DO UPDATE
          SET "state" = 'claimed', "attempts" = "ProviderHealthAlert"."attempts" + 1,
            "claimedAt" = EXCLUDED."claimedAt", "settledAt" = NULL, "lastSeenAt" = EXCLUDED."lastSeenAt"
          WHERE "ProviderHealthAlert"."state" = 'undelivered'
            AND "ProviderHealthAlert"."attempts" < ${PROVIDER_ALERT_MAX_ATTEMPTS}
            AND "ProviderHealthAlert"."settledAt" <= ${retryDue}
        RETURNING "id"
      `);
      return rows[0]?.id ?? null;
    },

    async settle(id, state, now) {
      await database.providerHealthAlert.updateMany({ data: { settledAt: now, state }, where: { id, state: "claimed" } });
    },

    async touch(keys, now) {
      if (keys.length === 0) return;
      await database.providerHealthAlert.updateMany({ data: { lastSeenAt: now },
        where: { OR: keys.map(({ connectionId, kind }) => ({ connectionId, kind })) } });
    },

    async pruneUnseenSince(time) {
      await database.providerHealthAlert.deleteMany({ where: { lastSeenAt: { lt: time } } });
    }
  };
}
