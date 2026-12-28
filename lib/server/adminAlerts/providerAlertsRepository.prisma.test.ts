// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { prisma } from "../prisma";
import { createProviderHealthAlertStore, PROVIDER_ALERT_MAX_ATTEMPTS, PROVIDER_ALERT_RETRY_MS } from "./providerAlertsRepository";

const store = createProviderHealthAlertStore(prisma);
const now = new Date("2034-06-15T12:00:00.000Z");
const later = (ms: number) => new Date(now.getTime() + ms);
const connections: string[] = [];

async function connection(): Promise<string> {
  const id = `provider-alert-${randomUUID()}`;
  await prisma.providerConnection.create({ data: { displayName: "Synthetic provider alert", family: "openai", id } });
  connections.push(id);
  return id;
}

afterEach(async () => {
  await prisma.providerConnection.deleteMany({ where: { id: { in: connections.splice(0) } } });
});
afterAll(() => prisma.$disconnect());

describe("provider alert claims", () => {
  it("gives one of several concurrent checks the alert and keeps each kind apart", async () => {
    const connectionId = await connection();
    const claims = await Promise.all(Array.from({ length: 6 }, () => store.claim({ connectionId, kind: "failing" }, now)));
    expect(claims.filter((id) => id !== null)).toHaveLength(1);
    expect(await store.claim({ connectionId, kind: "quota_exhausted" }, now)).not.toBeNull();
    // Delivered, or in flight after a crash: never sent again while it lasts.
    expect(await store.claim({ connectionId, kind: "failing" }, later(PROVIDER_ALERT_RETRY_MS * 10))).toBeNull();
    await store.settle(claims.find((id) => id !== null)!, "delivered", now);
    expect(await store.claim({ connectionId, kind: "failing" }, later(PROVIDER_ALERT_RETRY_MS * 10))).toBeNull();
  });

  it("claims an undelivered alert again once its retry is due, a bounded number of times", async () => {
    const connectionId = await connection();
    let at = now;
    for (let attempt = 1; attempt <= PROVIDER_ALERT_MAX_ATTEMPTS; attempt += 1) {
      const id = await store.claim({ connectionId, kind: "failing" }, at);
      expect(id, `attempt ${attempt}`).not.toBeNull();
      await store.settle(id!, "undelivered", at);
      expect(await store.claim({ connectionId, kind: "failing" }, new Date(at.getTime() + PROVIDER_ALERT_RETRY_MS - 1_000))).toBeNull();
      at = new Date(at.getTime() + PROVIDER_ALERT_RETRY_MS);
    }
    expect(await store.claim({ connectionId, kind: "failing" }, at)).toBeNull();
  });

  it("forgets only alerts no check has seen, and those of a deleted connection", async () => {
    const [seen, unseen] = [await connection(), await connection()];
    await store.claim({ connectionId: seen, kind: "failing" }, now);
    await store.claim({ connectionId: unseen, kind: "failing" }, now);
    await store.touch([{ connectionId: seen, kind: "failing" }], later(5_000));
    await store.pruneUnseenSince(later(1_000));
    expect(await prisma.providerHealthAlert.findMany({ select: { connectionId: true }, where: { connectionId: { in: [seen, unseen] } } }))
      .toEqual([{ connectionId: seen }]);
    await prisma.providerConnection.delete({ where: { id: seen } });
    expect(await prisma.providerHealthAlert.count({ where: { connectionId: seen } })).toBe(0);
    expect(await store.claim({ connectionId: seen, kind: "failing" }, now)).toBeNull();
  });
});
