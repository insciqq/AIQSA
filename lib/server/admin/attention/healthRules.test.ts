import { describe, expect, it, vi } from "vitest";
import type { TelemetryCounterGroup } from "../../telemetry/store";
import {
  createProviderHealthReader,
  discordSessionFindings,
  evaluateHealthRules,
  failedRunFindings,
  healthAttentionItems,
  readHealthCounterRows,
  type HealthAttentionConnection,
  type HealthCounterRows,
  type HealthFinding
} from "./healthRules";

const now = new Date("2026-10-07T12:20:00.000Z");
const minutesAgo = (minutes: number) => new Date(now.getTime() - minutes * 60_000);

function row(group: Record<string, string | number | null>, count: number, lastSeenMinutesAgo = 5, valueSum = 0): TelemetryCounterGroup {
  return {
    count,
    durationBuckets: [],
    durationCount: 0,
    durationMaxMs: null,
    durationSumMs: 0,
    firstSeenAt: minutesAgo(lastSeenMinutesAgo + 1),
    group,
    lastSeenAt: minutesAgo(lastSeenMinutesAgo),
    valueSum
  };
}

function rows(overrides: Partial<HealthCounterRows> = {}): HealthCounterRows {
  return {
    backgroundErrors: [],
    droppedRecords: [],
    errorFingerprints: [],
    errorFirstSeen: [],
    jobOutcomes: [],
    processStarts: [],
    providerOperations: [],
    serverErrors: [],
    toolOutcomes: [],
    ...overrides
  };
}

const provider = (connectionId: string, fields: Record<string, string | number | null>, count: number, ago = 5) =>
  row({ connectionId, ...fields }, count, ago);
const completed = (connectionId: string, count: number, ago = 5) => provider(connectionId, { outcome: "completed", action: "none" }, count, ago);
const failed = (connectionId: string, fields: Record<string, string | number | null>, count: number, ago = 5) =>
  provider(connectionId, { outcome: "failed", action: "none", ...fields }, count, ago);

describe("evaluateHealthRules", () => {
  it("raises a rejected key when the last 401 is newer than the last success, and clears after a later success", () => {
    const rejected = evaluateHealthRules(rows({ providerOperations: [
      completed("conn-1", 40, 30),
      failed("conn-1", { code: "provider_auth_rejected", httpStatus: 401, reason: "http" }, 3, 2)
    ] }), now);
    expect(rejected).toEqual([{ code: "provider_runtime_key_rejected", connectionId: "conn-1", failures: 3, lastFailureAt: minutesAgo(2) }]);

    const recovered = evaluateHealthRules(rows({ providerOperations: [
      failed("conn-1", { code: "provider_auth_rejected", httpStatus: 401, reason: "http" }, 3, 10),
      completed("conn-1", 2, 1)
    ] }), now);
    expect(recovered).toEqual([]);
  });

  it("recognizes 403 and quota exhaustion by status as well as by class", () => {
    const findings = evaluateHealthRules(rows({ providerOperations: [
      failed("conn-1", { code: "unknown", httpStatus: 403, reason: "http" }, 1),
      failed("conn-2", { code: "provider_response_not_retryable", httpStatus: 402, reason: "http" }, 2),
      failed("conn-3", { code: "provider_quota_exhausted", httpStatus: 429, reason: "http" }, 1)
    ] }), now);
    expect(findings).toEqual([
      { code: "provider_runtime_key_rejected", connectionId: "conn-1", failures: 1, lastFailureAt: minutesAgo(5) },
      { code: "provider_runtime_quota_exhausted", connectionId: "conn-2", failures: 2, lastFailureAt: minutesAgo(5) },
      { code: "provider_runtime_quota_exhausted", connectionId: "conn-3", failures: 1, lastFailureAt: minutesAgo(5) }
    ]);
  });

  it("auto-clears once the failures fall out of the window", () => {
    const stale = evaluateHealthRules(rows({
      providerOperations: [failed("conn-1", { code: "provider_auth_rejected", httpStatus: 401 }, 9, 61)],
      serverErrors: [row({}, 50, 75)],
      processStarts: [row({ role: "app" }, 5, 65)],
      droppedRecords: [row({}, 1, 90, 400)],
      backgroundErrors: [row({ subsystem: "memory" }, 99, 70)]
    }), now);
    expect(stale).toEqual([]);
  });

  it("flags a failing connection only at both the count and the share thresholds, naming the failure mix", () => {
    const failing = [
      failed("conn-1", { code: "provider_rate_limited", httpStatus: 429, reason: "http" }, 3),
      failed("conn-1", { code: "provider_request_timed_out", reason: "deadline" }, 2),
      completed("conn-1", 15)
    ];
    expect(evaluateHealthRules(rows({ providerOperations: failing }), now)).toEqual([{
      code: "provider_runtime_failing", connectionId: "conn-1", failures: 5, total: 20,
      kinds: { network: 0, other: 0, rate_limited: 3, server_error: 0, timeout: 2 }
    }]);
    // Five failures at under a quarter of the outcomes, or a high share with too few failures, stay quiet.
    expect(evaluateHealthRules(rows({ providerOperations: [...failing.slice(0, 2), completed("conn-1", 16)] }), now)).toEqual([]);
    expect(evaluateHealthRules(rows({ providerOperations: [
      failed("conn-1", { code: "provider_server_error", httpStatus: 503, reason: "http" }, 4)
    ] }), now)).toEqual([]);
  });

  it("ignores retried attempts, cancellations, policy fences and request-shaped client errors", () => {
    const findings = evaluateHealthRules(rows({ providerOperations: [
      failed("conn-1", { code: "provider_response_failed", reason: "invalid_response", action: "retry" }, 10),
      provider("conn-1", { outcome: "cancelled", code: "model_run_cancelled", reason: "cancelled" }, 10),
      failed("conn-1", { code: "agent_model_request_invalid", reason: "policy", action: "stop" }, 10),
      failed("conn-1", { code: "provider_http_invalid_request", httpStatus: 400, reason: "http" }, 10),
      provider("conn-1", { outcome: "started" }, 40)
    ] }), now);
    expect(findings).toEqual([]);
  });

  it("counts server errors, restarts per role, dropped lines and background errors per subsystem at their thresholds", () => {
    // The 70-minute-old server-error bucket row is outside the window.
    const findings = evaluateHealthRules(rows({
      serverErrors: [row({}, 6, 70), row({}, 4, 20), row({}, 6, 3)],
      processStarts: [row({ role: "memory_coordinator" }, 2, 50), row({ role: "memory_coordinator" }, 1, 5), row({ role: "app" }, 2, 5)],
      droppedRecords: [row({}, 2, 10, 37)],
      backgroundErrors: [row({ subsystem: "attachments" }, 20, 15), row({ subsystem: "memory" }, 19, 15), row({ subsystem: null }, 99, 15)]
    }), now);
    expect(findings).toEqual([
      { code: "server_errors_rising", errors: 10 },
      { code: "process_restarting", role: "memory_coordinator", starts: 3 },
      { code: "logs_dropped", lines: 37 },
      { code: "background_failures", subsystem: "attachments", errors: 20 },
      // Records without a subsystem (or beyond the counter key bound) still count, as other work.
      { code: "background_failures", subsystem: "other", errors: 99 }
    ]);
  });

  it("names Telegram background failures by their own subsystem", () => {
    const findings = evaluateHealthRules(rows({ backgroundErrors: [row({ subsystem: "telegram" }, 20, 15)] }), now);
    expect(findings).toEqual([{ code: "background_failures", subsystem: "telegram", errors: 20 }]);
    expect(healthAttentionItems(findings, []).map((item) => item.detail)).toEqual(["Telegram · 20 errors in the last hour"]);
  });

  it("reports a tool or job subsystem whose finished operations time out too often over 24 hours", () => {
    const findings = evaluateHealthRules(rows({
      toolOutcomes: [
        row({ tool_kind: "vision", stage: "execution", outcome: "completed", reason: null }, 5, 600),
        row({ tool_kind: "vision", stage: "execution", outcome: "failed", reason: "deadline" }, 3, 30),
        row({ tool_kind: "vision", stage: "execution", outcome: "started", reason: null }, 8, 30),
        row({ tool_kind: "search", stage: "request", outcome: "failed", reason: "deadline" }, 1, 30),
        row({ tool_kind: "search", stage: "request", outcome: "completed", reason: null }, 30, 30),
        row({ tool_kind: "mcp", stage: "execution", outcome: "failed", reason: "deadline" }, 9, 25 * 60)
      ],
      jobOutcomes: [
        row({ subsystem: "pdf", outcome: "failed", code: "pdf_parse_timed_out" }, 2, 100),
        row({ subsystem: "pdf", outcome: "completed", code: null }, 3, 100)
      ]
    }), now);
    expect(findings).toEqual([
      { code: "operation_timeouts_rising", operation: { kind: "tool", name: "vision" }, timeouts: 3, total: 8 },
      { code: "operation_timeouts_rising", operation: { kind: "subsystem", name: "pdf" }, timeouts: 2, total: 5 }
    ]);
  });
});

describe("new errors", () => {
  const failure = (fingerprint: string, fields: Record<string, string | null>, count: number, ago = 5) =>
    row({ error_fingerprint: fingerprint, error_class: "Error", error_site: "lib/server/x.ts:10", code: null, ...fields }, count, ago);

  it("raises unclassified failures and programming errors first seen within a day, never ones another rule covers", () => {
    const findings = evaluateHealthRules(rows({
      errorFingerprints: [
        failure("aaaaaaaaaaaa", { code: "unknown" }, 4),
        failure("bbbbbbbbbbbb", { error_class: "TypeError", code: "memory_job_failed", error_site: "lib/server/memory/a.ts:3" }, 2),
        failure("cccccccccccc", { error_class: "ProviderHttpError", code: "provider_auth_rejected" }, 9),
        failure("dddddddddddd", { code: null }, 1),
        // Seen before the window started: an old failure, not a new one.
        failure("eeeeeeeeeeee", { code: "unknown" }, 7)
      ],
      errorFirstSeen: [row({ error_fingerprint: "eeeeeeeeeeee" }, 50, 60 * 24 * 3)]
    }), now);
    expect(findings).toEqual([
      { code: "new_error", fingerprint: "aaaaaaaaaaaa", errorClass: "Error", site: "lib/server/x.ts:10", count: 4 },
      { code: "new_error", fingerprint: "bbbbbbbbbbbb", errorClass: "TypeError", site: "lib/server/memory/a.ts:3", count: 2 },
      { code: "new_error", fingerprint: "dddddddddddd", errorClass: "Error", site: "lib/server/x.ts:10", count: 1 }
    ]);
  });

  it("raises a classified code without a rule of its own, and leaves provider, timeout and refused-input codes to their rules", () => {
    const findings = evaluateHealthRules(rows({
      errorFingerprints: [
        failure("aaaaaaaaaaaa", { error_class: "WorkspaceRuntimeError", code: "workspace_output_export_failed",
          error_site: "lib/server/workspace/coordinator.ts:900", event: "service_operation" }, 1),
        failure("bbbbbbbbbbbb", { code: "provider_rate_limited", event: "run_execution" }, 5),
        failure("cccccccccccc", { code: "provider_response_invalid", event: "provider_operation" }, 3),
        failure("dddddddddddd", { code: "workspace_tool_timeout", event: "tool_execution" }, 2),
        failure("eeeeeeeeeeee", { code: "context_too_large", event: "run_execution" }, 4)
      ]
    }), now);
    expect(findings).toEqual([{ code: "new_error", fingerprint: "aaaaaaaaaaaa", errorClass: "WorkspaceRuntimeError",
      site: "lib/server/workspace/coordinator.ts:900", count: 1 }]);
    // The code stays in the report's failure section, not in the attention copy.
    expect(healthAttentionItems(findings, null)[0]).toMatchObject({ code: "new_error", count: 1,
      detail: "WorkspaceRuntimeError at lib/server/workspace/coordinator.ts:900 · 1 time since it first appeared in the last 24 hours" });
  });

  it("names the most frequent new failures and sums the rest in one item", () => {
    const many = ["111111111111", "222222222222", "333333333333", "444444444444", "555555555555"]
      .map((fingerprint, index) => failure(fingerprint, { code: "unexpected" }, 10 - index));
    const findings = evaluateHealthRules(rows({ errorFingerprints: many }), now);
    expect(findings.map((finding) => finding.code === "new_error" ? finding.fingerprint : null))
      .toEqual(["111111111111", "222222222222", "333333333333", null]);
    const items = healthAttentionItems(findings, null);
    expect(items[0]).toMatchObject({ code: "new_error", id: "new_error:111111111111", severity: "warn", count: 10,
      title: "A new error appeared", detail: "Error at lib/server/x.ts:10 · 10 times since it first appeared in the last 24 hours",
      target: { section: "health" } });
    expect(items[3]).toMatchObject({ id: "new_error:more", count: 2, detail: "2 more new failures first appeared in the last 24 hours" });
  });
});

describe("failed runs", () => {
  const RUN_A = "1a2b3c4d-1111-4111-8111-111111111111";
  const load = {
    runs: 1, users: 1, groupsTruncated: false,
    groups: [{ code: "workspace_output_export_failed", runs: 1, users: 1, firstAt: minutesAgo(30), lastAt: minutesAgo(30),
      newest: [{ runId: RUN_A, userId: "user-1", startedAt: minutesAgo(30) }] }]
  };

  it("raises one item for a single failed run, with counts and navigation only", () => {
    const findings = failedRunFindings(load);
    expect(findings).toEqual([{ code: "runs_failed", runs: 1, users: 1 }]);
    const [item] = healthAttentionItems(findings, null);
    expect(item).toEqual({ action: "Open Health", code: "runs_failed", count: 1, id: "runs_failed", severity: "warn",
      target: { section: "health" }, title: "Runs failed",
      detail: "1 answer failed for 1 user in the last 24 hours — the health report lists them by cause" });
    // Human copy only: no failure code, run reference or user id.
    expect(JSON.stringify(item)).not.toMatch(/workspace_output_export_failed|1a2b3c4d|user-1/u);
    expect(healthAttentionItems(failedRunFindings({ runs: 14, users: 5 }), null)[0]!.detail)
      .toBe("14 answers failed for 5 users in the last 24 hours — the health report lists them by cause");
  });

  it("stays quiet without failed runs", () => {
    expect(failedRunFindings({ runs: 0, users: 0 })).toEqual([]);
  });
});

describe("readHealthCounterRows", () => {
  it("reads the current and previous hourly buckets for the hour rules and a day of buckets for timeouts", async () => {
    const readCounters = vi.fn().mockResolvedValue([]);
    await readHealthCounterRows({ readCounters }, now);
    expect(readCounters).toHaveBeenCalledTimes(9);
    const hour = { from: new Date("2026-10-07T11:00:00.000Z"), to: new Date("2026-10-07T13:00:00.000Z") };
    const day = { from: new Date("2026-10-06T12:00:00.000Z"), to: new Date("2026-10-07T13:00:00.000Z") };
    expect(readCounters).toHaveBeenCalledWith(expect.objectContaining({ ...hour, events: ["provider_operation"] }));
    expect(readCounters).toHaveBeenCalledWith(expect.objectContaining({ ...hour, events: ["process.started"], groupBy: ["bucket", "role"] }));
    expect(readCounters).toHaveBeenCalledWith(expect.objectContaining({ ...day, events: ["tool_execution"] }));
    // Failure fingerprints: the new-error window, and their first occurrence over retention.
    expect(readCounters).toHaveBeenCalledWith(expect.objectContaining({ ...day, levels: ["error", "fatal"],
      groupBy: ["error_fingerprint", "error_class", "error_site", "code", "event"] }));
    expect(readCounters).toHaveBeenCalledWith(expect.objectContaining({ from: new Date("2026-09-07T12:00:00.000Z"),
      to: new Date("2026-10-07T13:00:00.000Z"), levels: ["error", "fatal"], groupBy: ["error_fingerprint"] }));
    for (const [query] of readCounters.mock.calls) {
      if (!query.groupBy.includes("error_fingerprint")) expect(query.groupBy).toContain("bucket");
    }
  });

  it("fails as a whole when one read fails", async () => {
    const readCounters = vi.fn().mockResolvedValue([]).mockRejectedValueOnce(new Error("database down"));
    await expect(readHealthCounterRows({ readCounters }, now)).rejects.toThrow("database down");
  });
});

type Key = Readonly<{ activatedAt?: Date; enabled?: boolean; revokedAt?: Date }>;

function connection(id: string, displayName: string, enabled = true, keys: readonly Key[] = [{}]): HealthAttentionConnection {
  return { displayName, enabled, id, credentials: keys.map(({ activatedAt = minutesAgo(600), enabled: on = true, revokedAt }) => ({
    activeVersion: { activatedAt: activatedAt.toISOString(), revokedAt: revokedAt?.toISOString() ?? null }, enabled: on })) };
}

describe("healthAttentionItems", () => {
  const findings: HealthFinding[] = [
    { code: "provider_runtime_key_rejected", connectionId: "conn-1", failures: 3, lastFailureAt: minutesAgo(5) },
    { code: "provider_runtime_quota_exhausted", connectionId: "conn-2", failures: 1, lastFailureAt: minutesAgo(5) },
    { code: "provider_runtime_failing", connectionId: "conn-1", failures: 6, total: 20,
      kinds: { network: 1, other: 0, rate_limited: 4, server_error: 1, timeout: 0 } },
    { code: "server_errors_rising", errors: 12 },
    { code: "process_restarting", role: "memory_coordinator", starts: 4 },
    { code: "logs_dropped", lines: 1 },
    { code: "background_failures", subsystem: "attachments", errors: 25 },
    { code: "operation_timeouts_rising", operation: { kind: "tool", name: "vision" }, timeouts: 3, total: 8 }
  ];

  it("writes plain-English copy with a provider page or Health jump and no raw codes", () => {
    const items = healthAttentionItems(findings, [connection("conn-1", "OpenAI"), connection("conn-2", "OpenRouter")]);
    expect(items.map(({ code, count, id, severity, target, title }) => ({ code, count, id, severity, target, title }))).toEqual([
      { code: "provider_runtime_key_rejected", count: 3, id: "provider_runtime_key_rejected:conn-1", severity: "bad",
        target: { resource: "conn-1", section: "providers" }, title: "Provider key rejected during use" },
      { code: "provider_runtime_quota_exhausted", count: 1, id: "provider_runtime_quota_exhausted:conn-2", severity: "bad",
        target: { resource: "conn-2", section: "providers" }, title: "Provider quota exhausted" },
      { code: "provider_runtime_failing", count: 6, id: "provider_runtime_failing:conn-1", severity: "warn",
        target: { resource: "conn-1", section: "providers" }, title: "Provider requests are failing" },
      { code: "server_errors_rising", count: 12, id: "server_errors_rising", severity: "warn", target: { section: "health" }, title: "Server errors are rising" },
      { code: "process_restarting", count: 4, id: "process_restarting:memory_coordinator", severity: "bad", target: { section: "health" }, title: "A service keeps restarting" },
      { code: "logs_dropped", count: 1, id: "logs_dropped", severity: "warn", target: { section: "health" }, title: "Log lines were dropped" },
      { code: "background_failures", count: 25, id: "background_failures:attachments", severity: "warn", target: { section: "health" }, title: "Background work is failing" },
      { code: "operation_timeouts_rising", count: 3, id: "operation_timeouts_rising:tool:vision", severity: "warn", target: { section: "health" }, title: "Operations are timing out" }
    ]);
    expect(items.map((item) => item.detail)).toEqual([
      "OpenAI rejected its key 3 times in the last hour, after its last successful request — check the key",
      "OpenRouter reported no remaining quota or balance 1 time in the last hour — check the provider account",
      "OpenAI · 6 of 20 requests failed in the last hour (rate limits 4, network errors 1)",
      "12 requests ended with a server error in the last hour",
      "The background worker started 4 times in the last hour — check its logs",
      "1 log line could not be written in the last hour, so some diagnostics are missing",
      "File attachments · 25 errors in the last hour",
      "Image analysis · 3 of 8 ran out of time in the last 24 hours"
    ]);
    const copy = JSON.stringify(items.map(({ action, detail, title }) => ({ action, detail, title })));
    expect(copy).not.toMatch(/provider_|_rejected|memory_coordinator|conn-|\b40[0-9]\b/u);
  });

  it("stays quiet for a removed or switched-off connection and falls back to a generic name without the provider list", () => {
    const providerFindings = findings.slice(0, 2);
    expect(healthAttentionItems(providerFindings, [connection("conn-1", "OpenAI", false)])).toEqual([]);
    const unnamed = healthAttentionItems(providerFindings, null);
    expect(unnamed.map((item) => item.detail)).toEqual([
      "A provider connection rejected its key 3 times in the last hour, after its last successful request — check the key",
      "A provider connection reported no remaining quota or balance 1 time in the last hour — check the provider account"
    ]);
  });

  it("stays quiet once the keys changed after the last rejection and speaks again at the next one", () => {
    const rejected = findings.slice(0, 1);
    const shown = (keys: readonly Key[], at = minutesAgo(5)) => healthAttentionItems(
      [{ code: "provider_runtime_key_rejected", connectionId: "conn-1", failures: 3, lastFailureAt: at }],
      [connection("conn-1", "Anthropic", true, keys)]).length;
    expect(healthAttentionItems(rejected, [connection("conn-1", "Anthropic", true, [])])).toEqual([]);
    expect(shown([{ revokedAt: minutesAgo(2) }])).toBe(0);
    expect(shown([{ enabled: false }])).toBe(0);
    expect(shown([{ activatedAt: minutesAgo(2) }])).toBe(0);
    expect(shown([{ activatedAt: minutesAgo(2) }], minutesAgo(1))).toBe(1);
    expect(shown([{}, { revokedAt: minutesAgo(2) }])).toBe(1);
    // A failing connection is about its requests, not its key.
    expect(healthAttentionItems(findings.slice(2, 3), [connection("conn-1", "OpenAI", true, [])])).toHaveLength(1);
  });
});

describe("Discord session health rules", () => {
  const healthy = { connected: true, enabled: true, lastFailureAt: null, lastFailureCode: null, setupReady: true };

  it("raises nothing for a bot that is off or connected with a passing setup", () => {
    expect(discordSessionFindings(null, now)).toEqual([]);
    expect(discordSessionFindings({ ...healthy, enabled: false, lastFailureAt: minutesAgo(60), lastFailureCode: "discord_token_rejected", setupReady: false }, now))
      .toEqual([]);
    expect(discordSessionFindings(healthy, now)).toEqual([]);
  });

  it("names a rejected token, refused intents and a spent budget at once, and a lost connection only after five minutes", () => {
    const lost = { ...healthy, connected: false };
    for (const code of ["discord_token_rejected", "discord_intents_disallowed", "discord_session_limit"] as const) {
      expect(discordSessionFindings({ ...lost, lastFailureAt: minutesAgo(0), lastFailureCode: code }, now)).toEqual([{ code }]);
    }
    expect(discordSessionFindings({ ...lost, lastFailureAt: minutesAgo(4), lastFailureCode: "discord_disconnected" }, now)).toEqual([]);
    expect(discordSessionFindings({ ...lost, lastFailureAt: minutesAgo(7), lastFailureCode: "discord_disconnected" }, now))
      .toEqual([{ code: "discord_disconnected", minutes: 7, reason: "network" }]);
    expect(discordSessionFindings({ ...lost, lastFailureAt: minutesAgo(0), lastFailureCode: "discord_connect_address_invalid" }, now))
      .toEqual([{ code: "discord_disconnected", minutes: 0, reason: "connect_address" }]);
    expect(discordSessionFindings({ ...healthy, setupReady: false }, now)).toEqual([{ code: "discord_setup_incomplete" }]);
  });

  it("jumps to the Discord section with copy that names no code", () => {
    const items = healthAttentionItems([
      { code: "discord_disconnected", minutes: 7, reason: "network" }, { code: "discord_token_rejected" }, { code: "discord_intents_disallowed" },
      { code: "discord_session_limit" }, { code: "discord_setup_incomplete" }
    ], null);
    expect(items.map((item) => [item.code, item.severity, item.target])).toEqual([
      ["discord_disconnected", "bad", { section: "discord" }], ["discord_token_rejected", "bad", { section: "discord" }],
      ["discord_intents_disallowed", "bad", { section: "discord" }], ["discord_session_limit", "warn", { section: "discord" }],
      ["discord_setup_incomplete", "bad", { section: "discord" }]
    ]);
    expect(items[0]!.detail).toContain("7 minutes");
    expect(JSON.stringify(items.map(({ detail, title }) => ({ detail, title })))).not.toMatch(/discord_/u);
  });

  it("raises failing answers at five failures that are a quarter of the hour's questions, and only while the bot is on", () => {
    const hour = (failures: number, requests: number) => ({ ...healthy, lastHour: { failures, requests } });
    expect(discordSessionFindings(hour(5, 20), now)).toEqual([{ code: "discord_failures_rising", failures: 5, requests: 20 }]);
    expect(discordSessionFindings(hour(4, 4), now)).toEqual([]);
    expect(discordSessionFindings(hour(5, 21), now)).toEqual([]);
    expect(discordSessionFindings({ ...hour(9, 9), enabled: false }, now)).toEqual([]);
    expect(discordSessionFindings({ ...healthy, lastHour: null }, now)).toEqual([]);
    const [item] = healthAttentionItems([{ code: "discord_failures_rising", failures: 5, requests: 20 }], null);
    expect(item).toMatchObject({ count: 5, severity: "warn", target: { section: "discord" }, title: "Discord answers are failing" });
    expect(item!.detail).toContain("5 of 20 Discord questions failed in the last hour");
  });
});

describe("createProviderHealthReader", () => {
  const HOUR = 3_600_000;
  const start = Date.parse("2026-12-21T09:00:00.000Z");
  type Operation = Readonly<{ minute: number; ok: boolean }>;

  /** Hourly counters as telemetry stores them, of the operations up to each read. */
  function counters(operations: readonly Operation[]) {
    return { readCounters: vi.fn(async ({ from, to }: { from: Date; to: Date }) => {
      const at = clock.getTime();
      const groups = new Map<string, TelemetryCounterGroup>();
      for (const { minute, ok } of operations) {
        const time = start + minute * 60_000;
        const bucket = Math.floor(time / HOUR) * HOUR;
        if (time > at || bucket < from.getTime() || bucket >= to.getTime()) continue;
        const id = `${bucket}:${ok}`;
        const previous = groups.get(id);
        groups.set(id, { count: (previous?.count ?? 0) + 1, durationBuckets: [], durationCount: 0, durationMaxMs: null, durationSumMs: 0,
          firstSeenAt: previous?.firstSeenAt ?? new Date(time), lastSeenAt: new Date(time), valueSum: 0,
          group: { action: "none", bucket: new Date(bucket), code: ok ? null : "provider_server_error", connectionId: "conn-1",
            httpStatus: ok ? null : 503, outcome: ok ? "completed" : "failed", reason: ok ? null : "http" } });
      }
      return [...groups.values()];
    }) };
  }
  let clock = new Date(start);
  const at = (minute: number) => { clock = new Date(start + minute * 60_000); return clock; };

  it("counts the last hour alone once it has watched for an hour, so earlier successes hide no outage", async () => {
    const operations = [...Array.from({ length: 10 }, (_, index) => ({ minute: index + 1, ok: true })), { minute: 55, ok: true },
      ...[41, 44, 47, 50, 53, 69, 79].map((minute) => ({ minute, ok: false }))].sort((left, right) => left.minute - right.minute);
    const read = createProviderHealthReader(counters(operations));
    const seen: Array<readonly [number, number, number]> = [];
    for (let minute = 0; minute <= 120; minute += 5) {
      for (const finding of await read(at(minute))) if (finding.code === "provider_runtime_failing") seen.push([minute, finding.failures, finding.total]);
    }
    expect(seen).toContainEqual([85, 7, 8]);
    expect(seen.filter(([minute]) => minute >= 80 && minute <= 100)).toEqual([[80, 7, 8], [85, 7, 8], [90, 7, 8], [95, 7, 8], [100, 7, 8]]);
    // The hour moves on: at 11:00 only two failures are left in it.
    expect(seen.filter(([minute]) => minute >= 115)).toEqual([]);
  });

  it("agrees with an exact count of the hour at every read, across hours and quiet times", async () => {
    let seed = 7;
    const random = () => (seed = seed * 48_271 % 2_147_483_647) / 2_147_483_647;
    const operations: Operation[] = [];
    for (let minute = 0; minute < 720; minute += 1) {
      const outage = minute % 240 > 150 && minute % 240 < 215;
      if (random() < (minute % 180 < 40 ? 0.05 : 0.4)) operations.push({ minute: minute + 0.5, ok: random() > (outage ? 0.85 : 0.05) });
    }
    const read = createProviderHealthReader(counters(operations));
    let raised = 0;
    for (let minute = 0; minute <= 720; minute += 5) {
      const [finding] = await read(at(minute));
      if (minute < 65) continue;
      const recent = operations.filter((operation) => operation.minute > minute - 60 && operation.minute <= minute);
      const failures = recent.filter(({ ok }) => !ok).length;
      const due = failures >= 5 && failures / recent.length >= 0.25;
      expect(finding ? [finding.code, "failures" in finding && finding.failures, "total" in finding && finding.total] : null, `minute ${minute}`)
        .toEqual(due ? ["provider_runtime_failing", failures, recent.length] : null);
      if (due) raised += 1;
    }
    expect(raised).toBeGreaterThan(10);
  });

  it("counts whole hours like the attention list until it has watched for an hour", async () => {
    const operations = Array.from({ length: 6 }, (_, index) => ({ minute: 60 + index, ok: false }));
    const read = createProviderHealthReader(counters(operations));
    expect(await read(at(70))).toEqual([expect.objectContaining({ code: "provider_runtime_failing", failures: 6, total: 6 })]);
  });
});
