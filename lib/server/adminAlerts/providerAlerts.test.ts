// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HealthAttentionConnection, HealthFinding } from "../admin/attention/healthRules";
import type { SmtpProductMessage } from "../email/definitions";
import type { EmailDispatchResult } from "../email/dispatcher";
import { createProviderAlertCheck, dueProviderAlerts, PROVIDER_ALERT_QUIET_MS } from "./providerAlerts";
import {
  PROVIDER_ALERT_MAX_ATTEMPTS, PROVIDER_ALERT_RETRY_MS, type ProviderHealthAlertStore
} from "./providerAlertsRepository";

vi.mock("../observability", async (importOriginal) => ({
  ...await importOriginal<typeof import("../observability")>(), logEvent: () => undefined
}));

const now = new Date("2026-12-28T12:00:00.000Z");
const later = (ms: number) => new Date(now.getTime() + ms);
const minutes = (count: number) => count * 60_000;

function connection(overrides: Partial<HealthAttentionConnection> = {}): HealthAttentionConnection {
  return { credentials: [{ activeVersion: { activatedAt: "2026-11-01T00:00:00.000Z", revokedAt: null }, enabled: true }],
    displayName: "Gateway", enabled: true, id: "connection-1", ...overrides };
}

function failing(failures: number, total: number): HealthFinding {
  return { code: "provider_runtime_failing", connectionId: "connection-1", failures, total,
    kinds: { network: 0, other: 0, rate_limited: 0, server_error: failures, timeout: 0 } };
}
const quota: HealthFinding = { code: "provider_runtime_quota_exhausted", connectionId: "connection-1", failures: 2, lastFailureAt: now };

/** The claim rules of the PostgreSQL store, in memory. */
function memoryStore() {
  const rows = new Map<string, { attempts: number; id: string; seen: number; settledAt: number | null; state: string }>();
  let sequence = 0;
  const store: ProviderHealthAlertStore = {
    async claim({ connectionId, kind }, at) {
      const key = `${connectionId}:${kind}`;
      const row = rows.get(key);
      if (!row) {
        sequence += 1;
        rows.set(key, { attempts: 1, id: `alert-${sequence}`, seen: at.getTime(), settledAt: null, state: "claimed" });
        return `alert-${sequence}`;
      }
      if (row.state !== "undelivered" || row.attempts >= PROVIDER_ALERT_MAX_ATTEMPTS ||
        row.settledAt! > at.getTime() - PROVIDER_ALERT_RETRY_MS) return null;
      Object.assign(row, { attempts: row.attempts + 1, settledAt: null, state: "claimed" });
      return row.id;
    },
    async settle(id, state, at) {
      for (const row of rows.values()) if (row.id === id && row.state === "claimed") Object.assign(row, { settledAt: at.getTime(), state });
    },
    async touch(keys, at) {
      for (const { connectionId, kind } of keys) {
        const row = rows.get(`${connectionId}:${kind}`);
        if (row) row.seen = at.getTime();
      }
    },
    async pruneUnseenSince(time) {
      for (const [key, row] of rows) if (row.seen < time.getTime()) rows.delete(key);
    }
  };
  return { rows, store };
}

function harness(options: Readonly<{ email?: () => Promise<EmailDispatchResult>; push?: () => Promise<number> }> = {}) {
  let findings: readonly HealthFinding[] = [];
  let connections: readonly HealthAttentionConnection[] = [connection()];
  const emails: SmtpProductMessage[] = [];
  const pushes: Array<{ body: string; tag: string; title: string; url: string; userId: string }> = [];
  const memory = memoryStore();
  const readConnections = vi.fn(async () => connections);
  const check = createProviderAlertCheck({
    appBaseUrl: "https://aiqsa.example",
    listRecipients: async () => [{ email: "admin@example.test", userId: "admin-1" }, { email: null, userId: "admin-2" }],
    readConnections,
    readFindings: async () => findings,
    sendEmail: async (message) => { emails.push(message); return options.email ? options.email() : { kind: "accepted" }; },
    sendPush: async (userId, { body, tag, title, url }) => { pushes.push({ body, tag, title, url, userId }); return options.push ? options.push() : 1; },
    store: memory.store
  });
  return { check, emails, memory, pushes, readConnections,
    see(next: readonly HealthFinding[], over: readonly HealthAttentionConnection[] = connections) { findings = next; connections = over; } };
}

afterEach(() => vi.restoreAllMocks());

describe("provider alerts", () => {
  it("alerts a rejected key, a spent balance and a connection most of whose requests fail, and nothing milder", () => {
    const due = (finding: HealthFinding, over = connection()) => dueProviderAlerts([finding], [over], "https://aiqsa.example").map(({ key }) => key.kind);
    expect(due(failing(5, 10))).toEqual(["failing"]);
    expect(due(failing(5, 11))).toEqual([]);
    expect(due(quota)).toEqual(["quota_exhausted"]);
    expect(due({ code: "provider_runtime_key_rejected", connectionId: "connection-1", failures: 1, lastFailureAt: now })).toEqual(["key_rejected"]);
    expect(due({ code: "server_errors_rising", errors: 50 })).toEqual([]);
    // Off, gone, or with a key that took effect after the last failure: nothing to fix.
    expect(due(failing(9, 9), connection({ enabled: false }))).toEqual([]);
    expect(due(failing(9, 9), connection({ id: "other" }))).toEqual([]);
    expect(due(quota, connection({ credentials: [{ activeVersion: { activatedAt: later(1).toISOString(), revokedAt: null }, enabled: true }] }))).toEqual([]);
  });

  it("sends one email and push per administrator for a whole outage and alerts again after a quiet day", async () => {
    const test = harness();
    test.see([failing(9, 9)]);
    await expect(test.check(now)).resolves.toEqual({ delivered: 1, undelivered: 0 });
    expect(test.emails).toEqual([{ kind: "provider_health_alert", subject: "AIQSA: Provider requests are failing", to: "admin@example.test",
      text: expect.stringContaining("Gateway · 9 of 9 requests failed in the last hour (provider server errors 9).") }]);
    expect(test.emails[0]!.text).toContain("https://aiqsa.example/admin?section=providers&resource=connection-1");
    expect(test.pushes.map(({ title, userId }) => ({ title, userId }))).toEqual([
      { title: "Provider requests are failing", userId: "admin-1" }, { title: "Provider requests are failing", userId: "admin-2" }]);

    // Ten days of the same outage, with nights without a request, stay one alert.
    for (let hour = 1; hour <= 240; hour += 1) {
      test.see(hour % 24 < 10 ? [failing(5, 5)] : []);
      await test.check(later(hour * minutes(60)));
    }
    expect(test.emails).toHaveLength(1);

    const over = 240 * minutes(60);
    test.see([]);
    await test.check(later(over + PROVIDER_ALERT_QUIET_MS + minutes(60)));
    expect(test.memory.rows.size).toBe(0);
    test.see([failing(6, 8)]);
    await test.check(later(over + PROVIDER_ALERT_QUIET_MS + minutes(65)));
    expect(test.emails).toHaveLength(2);
  });

  it("alerts a different kind of trouble on the same connection on its own", async () => {
    const test = harness();
    test.see([failing(9, 9)]);
    await test.check(now);
    test.see([quota]);
    await test.check(later(minutes(5)));
    expect(test.emails.map(({ subject }) => subject)).toEqual(["AIQSA: Provider requests are failing", "AIQSA: Provider quota exhausted"]);
  });

  it("gives each connection its own notice when several fail at once", async () => {
    const test = harness();
    test.see([failing(9, 9), { ...failing(6, 6), connectionId: "connection-2" } as HealthFinding], [connection(), connection({ displayName: "Second", id: "connection-2" })]);
    await expect(test.check(now)).resolves.toEqual({ delivered: 2, undelivered: 0 });
    expect(new Set(test.pushes.map(({ tag }) => tag))).toEqual(new Set(["aiqsa-provider-failing-connection-1", "aiqsa-provider-failing-connection-2"]));
  });

  it("retries an alert that reached nobody, a bounded number of times", async () => {
    const test = harness({ email: async () => ({ kind: "unavailable" }), push: async () => 0 });
    test.see([quota]);
    await expect(test.check(now)).resolves.toEqual({ delivered: 0, undelivered: 1 });
    await expect(test.check(later(minutes(5)))).resolves.toEqual({ delivered: 0, undelivered: 0 });
    for (let attempt = 1; attempt < 10; attempt += 1) await test.check(later(attempt * minutes(31)));
    expect(test.emails).toHaveLength(PROVIDER_ALERT_MAX_ATTEMPTS);
  });

  it("reads no connection while nothing is wrong", async () => {
    const test = harness();
    test.see([{ code: "logs_dropped", lines: 3 }]);
    await expect(test.check(now)).resolves.toEqual({ delivered: 0, undelivered: 0 });
    expect(test.readConnections).not.toHaveBeenCalled();
  });
});
