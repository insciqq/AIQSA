import type { AdminAttentionItem } from "../../../contracts/adminAttention";
import type { AdminProviderConnection } from "../../../contracts/adminProviders";
import type { TelemetryCounterGroup, TelemetryCounterQuery, TelemetryStore } from "../../telemetry/store";
import type { FailedRunLoad } from "../health/failedRuns";

/**
 * Health attention rules: thresholds over the content-free telemetry counters
 * and failed runs, evaluated on every read and never persisted. An
 * item exists only while its failures are recent, so it clears by itself once
 * the window passes without them. Every threshold lives here so calibration
 * touches one place.
 *
 * Counters are hourly UTC buckets. A window reads every bucket it overlaps and
 * keeps a bucket's row only when the row's `lastSeenAt` falls inside the
 * window, so a count may include up to one earlier hour of the same row.
 */
export const HEALTH_ATTENTION_THRESHOLDS = Object.freeze({
  /** The window of every rule except operation timeouts. */
  windowMs: 60 * 60_000,
  /** Final failed operations (rate limits, 5xx, network, timeouts) per connection. */
  providerFailingMinFailures: 5,
  /** ...and their share among the connection's final outcomes. */
  providerFailingMinShare: 0.25,
  /** HTTP responses with status 5xx plus requests that failed before a response. */
  serverErrorsMin: 10,
  /** Process starts of one role. */
  processStartsMin: 3,
  /** Any dropped log line raises the item. */
  droppedLogLinesMin: 1,
  /** Error-level background records of one subsystem. */
  backgroundErrorsMin: 20,
  timeoutWindowMs: 24 * 3_600_000,
  /** Finished operations of one tool or subsystem in the timeout window. */
  timeoutMinOutcomes: 5,
  /** ...and the share of them that ran out of time. */
  timeoutMinShare: 0.2,
  /** A failure fingerprint first seen within this window is new. */
  newErrorWindowMs: 24 * 3_600_000,
  /** New failures named one by one; the rest are summed in one more item. */
  newErrorItemsMax: 3,
  /** Every failed run created within this window raises the failed-runs item. */
  runsFailedWindowMs: 24 * 3_600_000,
  /** An enabled Discord bot without a gateway session this long is disconnected (PRD D-34). */
  discordDisconnectedMs: 5 * 60_000,
  /** Discord questions of the last hour that failed (limit hits and test mode left out, PRD D-34, D-36)... */
  discordFailuresMin: 5,
  /** ...and their share among the hour's questions. */
  discordFailuresMinShare: 0.25
});

/**
 * Failure codes of a run that refused the user's own input (too large for the
 * model's context, an unsupported or oversized attachment, the model's own
 * refusal of the request, an exhausted usage budget). Nothing in AIQSA failed,
 * so they are neither failed runs to investigate nor new errors.
 * `animated_gif_not_supported` stays for records from before 2026-11-07,
 * when animated GIF uploads became ready; nothing produces it any more.
 */
export const RUN_FAILURE_USER_INPUT_CODES: ReadonlySet<string> = new Set([
  "animated_gif_not_supported",
  "attachment_count_limit_exceeded",
  "attachment_encoded_size_limit_exceeded",
  "attachment_materialization_limit_exceeded",
  "context_length_exceeded",
  "context_too_large",
  "image_attachment_not_supported",
  "pdf_attachment_not_supported",
  "pdf_page_limit_exceeded",
  "pdf_preparation_context_limit",
  "provider_context_length_exceeded",
  "provider_context_limit_exceeded",
  "provider_refused",
  "unsupported_attachment_type",
  "usage_budget_exhausted"
]);

export type HealthThresholds = typeof HEALTH_ATTENTION_THRESHOLDS;

const HOUR_MS = 3_600_000;
const ROW_LIMIT = 5_000;
/** Counter retention (Persistence): the oldest a first occurrence can be. */
const COUNTER_RETENTION_MS = 30 * 24 * HOUR_MS;
/** Classes that almost always mean a defect in AIQSA's own code, whatever the record's code. */
const PROGRAMMING_ERRORS = new Set(["TypeError", "ReferenceError", "RangeError", "SyntaxError"]);
/**
 * Codes whose failures another rule judges by rate, so a first occurrence is
 * not news on its own: rejected keys, exhausted quotas, rate limits and
 * provider server errors (provider rules) and refused user input (no failure
 * of AIQSA). Timeout codes match `TIMEOUT_CODE` (operation timeouts). Every
 * other classified code is a new error when its fingerprint is new.
 */
const RULE_COVERED_CODES: ReadonlySet<string> = new Set([
  "provider_auth_rejected",
  "provider_quota_exhausted",
  "provider_rate_limited",
  "provider_server_error",
  ...RUN_FAILURE_USER_INPUT_CODES
]);
/** Events another rule watches as a whole: provider operations (provider rules). */
const RULE_COVERED_EVENTS: ReadonlySet<string> = new Set(["provider_operation"]);

export type HealthCounterRows = Readonly<{
  /** `provider_operation` grouped by bucket, connectionId, outcome, code, httpStatus, reason, action. */
  providerOperations: readonly TelemetryCounterGroup[];
  /** Error-level HTTP request records grouped by bucket. */
  serverErrors: readonly TelemetryCounterGroup[];
  /** `process.started` grouped by bucket and role. */
  processStarts: readonly TelemetryCounterGroup[];
  /** `logging.dropped_records` grouped by bucket; `valueSum` is the dropped line count. */
  droppedRecords: readonly TelemetryCounterGroup[];
  /** Error-level background lifecycle records grouped by bucket and subsystem. */
  backgroundErrors: readonly TelemetryCounterGroup[];
  /** `tool_execution` over the timeout window grouped by bucket, tool_kind, stage, outcome, reason. */
  toolOutcomes: readonly TelemetryCounterGroup[];
  /** `job_attempt` over the timeout window grouped by bucket, subsystem, outcome, code. */
  jobOutcomes: readonly TelemetryCounterGroup[];
  /** Error and fatal records over the new-error window grouped by fingerprint, class, site, code and event. */
  errorFingerprints: readonly TelemetryCounterGroup[];
  /** Error and fatal records over counter retention grouped by fingerprint (their first occurrence). */
  errorFirstSeen: readonly TelemetryCounterGroup[];
}>;

export type HealthFinding =
  | Readonly<{ code: "runs_failed"; runs: number; users: number }>
  | Readonly<{ code: "provider_runtime_key_rejected"; connectionId: string; failures: number; lastFailureAt: Date }>
  | Readonly<{ code: "provider_runtime_quota_exhausted"; connectionId: string; failures: number; lastFailureAt: Date }>
  | Readonly<{ code: "provider_runtime_failing"; connectionId: string; failures: number; total: number;
    kinds: Readonly<Record<ProviderFailureKind, number>> }>
  | Readonly<{ code: "server_errors_rising"; errors: number }>
  | Readonly<{ code: "process_restarting"; role: HealthRole; starts: number }>
  | Readonly<{ code: "logs_dropped"; lines: number }>
  | Readonly<{ code: "background_failures"; subsystem: HealthSubsystem; errors: number }>
  | Readonly<{ code: "operation_timeouts_rising"; operation: HealthTimedOperation; timeouts: number; total: number }>
  | Readonly<{ code: "new_error"; fingerprint: string; errorClass: string; site: string | null; count: number }>
  | Readonly<{ code: "new_error"; fingerprint: null; more: number }>
  | Readonly<{ code: "discord_disconnected"; minutes: number; reason: "connect_address" | "gateway_refused" | "network" }>
  | Readonly<{ code: "discord_token_rejected" | "discord_intents_disallowed" | "discord_session_limit" | "discord_setup_incomplete" }>
  | Readonly<{ code: "discord_failures_rising"; failures: number; requests: number }>;

/** The Discord bot's switch, its session's recorded health and whether its setup passes. */
export type DiscordSessionHealth = Readonly<{
  enabled: boolean;
  connected: boolean;
  lastFailureAt: Date | null;
  lastFailureCode: string | null;
  setupReady: boolean;
  /** People's questions of the last hour and how many failed (`lib/server/discord/monitoring.ts`); absent when not read. */
  lastHour?: Readonly<{ requests: number; failures: number }> | null;
}>;

export type ProviderFailureKind = "network" | "other" | "rate_limited" | "server_error" | "timeout";

const roleLabels = {
  app: "The application",
  bootstrap: "Database setup",
  maintenance: "The maintenance worker",
  // The background worker keeps the role of the Memory worker it replaced (`scripts/worker-bootstrap.cjs`).
  memory_coordinator: "The background worker",
  // Retired with the separate search index; incidents recorded before keep the label.
  memory_search: "The Memory search worker",
  storage_relay: "The storage relay",
  workspace_runner: "The Workspace runner"
} as const;
export type HealthRole = keyof typeof roleLabels | "other";

const subsystemLabels = {
  admin: "Control Center",
  attachments: "File attachments",
  background: "Chat and account deletion",
  chat_title: "Chat titles",
  configuration: "Configuration",
  database: "Database",
  discord: "Discord",
  email: "Email",
  mcp: "MCP servers",
  memory: "Memory",
  memory_search: "Memory search",
  object_storage: "File storage",
  pdf: "PDF processing",
  push: "Push notifications",
  run_recovery: "Chat run recovery",
  scheduled_tasks: "Automations",
  telegram: "Telegram",
  telemetry: "Health telemetry",
  workspace: "Workspace"
} as const;
export type HealthSubsystem = keyof typeof subsystemLabels | "other";

const toolLabels = {
  mcp: "MCP tools",
  search: "Web search",
  vision: "Image analysis",
  workspace: "Workspace tools"
} as const;
export type HealthTimedOperation =
  | Readonly<{ kind: "tool"; name: keyof typeof toolLabels }>
  | Readonly<{ kind: "subsystem"; name: HealthSubsystem }>;

const BACKGROUND_EVENTS = ["job_attempt", "job_persistence", "run_recovery", "runtime_lifecycle", "service_operation"];
const SERVER_ERROR_EVENTS = ["http.request_completed", "http.request_failed"];
/** Request-shaped failures (a stop, a policy fence, a safety limit) say nothing about the provider's health. */
const NON_HEALTH_REASONS = new Set(["cancelled", "policy", "safety_limit"]);
const TIMEOUT_CODE = /(?:^|_)(?:timeout|timed_out)(?:$|_)/u;

function floorHour(time: number): number {
  return Math.floor(time / HOUR_MS) * HOUR_MS;
}

function windowQuery(now: Date, windowMs: number): Pick<TelemetryCounterQuery, "from" | "to"> {
  return { from: new Date(floorHour(now.getTime() - windowMs)), to: new Date(floorHour(now.getTime()) + HOUR_MS) };
}

function readProviderOperations(reader: Pick<TelemetryStore, "readCounters">, now: Date, windowMs: number) {
  return reader.readCounters({ ...windowQuery(now, windowMs), events: ["provider_operation"], limit: ROW_LIMIT,
    groupBy: ["bucket", "connectionId", "outcome", "code", "httpStatus", "reason", "action"] });
}

/**
 * The provider findings of the last hour alone, for the alerts that watch only them and are read every few minutes
 * (`lib/server/adminAlerts/providerAlerts.ts`). Hourly counters cannot tell how many of a bucket's requests came
 * before the window, so successes from before it could hide an outage. Each read remembers the counters, and a read an
 * hour later subtracts them, which leaves the requests in between. A process younger than the window has nothing to
 * subtract and counts whole buckets like the attention list.
 */
export function createProviderHealthReader(
  reader: Pick<TelemetryStore, "readCounters">,
  thresholds: HealthThresholds = HEALTH_ATTENTION_THRESHOLDS
): (now: Date) => Promise<HealthFinding[]> {
  let samples: Array<Readonly<{ at: number; counts: ReadonlyMap<string, number> }>> = [];
  const key = (row: TelemetryCounterGroup) => JSON.stringify(Object.entries(row.group).sort(([left], [right]) => left < right ? -1 : 1));
  return async (now) => {
    const since = now.getTime() - thresholds.windowMs;
    // One window more, so every bucket the subtracted read counted is here.
    const rows = await readProviderOperations(reader, now, thresholds.windowMs * 2);
    const base = samples.filter(({ at }) => at <= since && at > since - thresholds.windowMs).at(-1);
    samples = [...samples.filter(({ at }) => at >= (base?.at ?? since) && at < now.getTime()),
      { at: now.getTime(), counts: new Map(rows.map((row) => [key(row), row.count])) }];
    const recent = within(rows, since);
    return providerFindings(base ? recent.flatMap((row) => {
      const count = row.count - (base.counts.get(key(row)) ?? 0);
      return count > 0 ? [{ ...row, count }] : [];
    }) : recent, thresholds);
  };
}

/** Reads the counters every rule needs, in parallel; any failed read fails the whole health source. */
export async function readHealthCounterRows(
  reader: Pick<TelemetryStore, "readCounters">,
  now: Date,
  thresholds: HealthThresholds = HEALTH_ATTENTION_THRESHOLDS
): Promise<HealthCounterRows> {
  const recent = windowQuery(now, thresholds.windowMs);
  const day = windowQuery(now, thresholds.timeoutWindowMs);
  const fresh = windowQuery(now, thresholds.newErrorWindowMs);
  const retained = windowQuery(now, COUNTER_RETENTION_MS);
  const [providerOperations, serverErrors, processStarts, droppedRecords, backgroundErrors, toolOutcomes, jobOutcomes,
    errorFingerprints, errorFirstSeen] =
    await Promise.all([
      readProviderOperations(reader, now, thresholds.windowMs),
      reader.readCounters({ ...recent, events: SERVER_ERROR_EVENTS, levels: ["error", "fatal"], groupBy: ["bucket"], limit: ROW_LIMIT }),
      reader.readCounters({ ...recent, events: ["process.started"], groupBy: ["bucket", "role"], limit: ROW_LIMIT }),
      reader.readCounters({ ...recent, events: ["logging.dropped_records"], groupBy: ["bucket"], limit: ROW_LIMIT }),
      reader.readCounters({ ...recent, events: BACKGROUND_EVENTS, levels: ["error", "fatal"], groupBy: ["bucket", "subsystem"], limit: ROW_LIMIT }),
      reader.readCounters({ ...day, events: ["tool_execution"], groupBy: ["bucket", "tool_kind", "stage", "outcome", "reason"], limit: ROW_LIMIT }),
      reader.readCounters({ ...day, events: ["job_attempt"], groupBy: ["bucket", "subsystem", "outcome", "code"], limit: ROW_LIMIT }),
      reader.readCounters({ ...fresh, levels: ["error", "fatal"], groupBy: ["error_fingerprint", "error_class", "error_site", "code", "event"], limit: ROW_LIMIT }),
      reader.readCounters({ ...retained, levels: ["error", "fatal"], groupBy: ["error_fingerprint"], limit: ROW_LIMIT })
    ]);
  return { providerOperations, serverErrors, processStarts, droppedRecords, backgroundErrors, toolOutcomes, jobOutcomes,
    errorFingerprints, errorFirstSeen };
}

function text(row: TelemetryCounterGroup, key: string): string | null {
  const value = (row.group as Record<string, unknown>)[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function numeric(row: TelemetryCounterGroup, key: string): number | null {
  const value = (row.group as Record<string, unknown>)[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function within(rows: readonly TelemetryCounterGroup[], since: number): TelemetryCounterGroup[] {
  return rows.filter((row) => row.lastSeenAt instanceof Date && row.lastSeenAt.getTime() >= since && row.count > 0);
}

function sum(rows: readonly TelemetryCounterGroup[], value: (row: TelemetryCounterGroup) => number = (row) => row.count): number {
  return rows.reduce((total, row) => total + value(row), 0);
}

function grouped<K extends string>(rows: readonly TelemetryCounterGroup[], key: (row: TelemetryCounterGroup) => K | null): Map<K, TelemetryCounterGroup[]> {
  const groups = new Map<K, TelemetryCounterGroup[]>();
  for (const row of rows) {
    const value = key(row);
    if (value === null) continue;
    const list = groups.get(value);
    if (list) list.push(row);
    else groups.set(value, [row]);
  }
  return groups;
}

function known<T extends string>(labels: Readonly<Record<T, string>>, value: string | null): T | "other" {
  return value !== null && Object.hasOwn(labels, value) ? value as T : "other";
}

function latest(rows: readonly TelemetryCounterGroup[]): number {
  return rows.reduce((value, row) => Math.max(value, row.lastSeenAt.getTime()), Number.NEGATIVE_INFINITY);
}

type ProviderOutcome = "auth" | "completed" | "failure" | "ignored" | "quota";

function providerOutcome(row: TelemetryCounterGroup): ProviderOutcome {
  const outcome = text(row, "outcome");
  if (outcome === "completed") return "completed";
  // A failed attempt that will be retried has not decided the operation.
  if (outcome !== "failed" || text(row, "action") === "retry") return "ignored";
  const code = text(row, "code");
  const status = numeric(row, "httpStatus");
  if (code === "provider_auth_rejected" || status === 401 || status === 403) return "auth";
  if (code === "provider_quota_exhausted" || status === 402) return "quota";
  // Other client errors (a malformed or oversized request, an unknown model) belong to the request.
  if (status !== null && status >= 400 && status < 500 && status !== 408 && status !== 429) return "ignored";
  const reason = text(row, "reason");
  return reason !== null && NON_HEALTH_REASONS.has(reason) ? "ignored" : "failure";
}

function providerFailureKind(row: TelemetryCounterGroup): ProviderFailureKind {
  const code = text(row, "code");
  const status = numeric(row, "httpStatus");
  const reason = text(row, "reason");
  if (code === "provider_rate_limited" || status === 429) return "rate_limited";
  if (code === "provider_server_error" || reason === "upstream" || status !== null && status >= 500) return "server_error";
  if (reason === "deadline" || status === 408) return "timeout";
  if (reason === "network") return "network";
  return "other";
}

function providerFindings(rows: readonly TelemetryCounterGroup[], thresholds: HealthThresholds): HealthFinding[] {
  const findings: HealthFinding[] = [];
  for (const [connectionId, connectionRows] of grouped(rows, (row) => text(row, "connectionId"))) {
    const byOutcome = grouped(connectionRows, providerOutcome);
    const completed = byOutcome.get("completed") ?? [];
    const lastCompleted = latest(completed);
    let keyFailure = false;
    for (const [outcome, code] of [["auth", "provider_runtime_key_rejected"], ["quota", "provider_runtime_quota_exhausted"]] as const) {
      const failed = byOutcome.get(outcome) ?? [];
      // A later successful operation means the key works again.
      if (failed.length === 0 || latest(failed) <= lastCompleted) continue;
      keyFailure = true;
      findings.push({ code, connectionId, failures: sum(failed), lastFailureAt: new Date(latest(failed)) });
    }
    if (keyFailure) continue;
    const failures = byOutcome.get("failure") ?? [];
    const failed = sum(failures);
    const total = failed + sum(completed);
    if (failed < thresholds.providerFailingMinFailures || total === 0 || failed / total < thresholds.providerFailingMinShare) continue;
    const kinds: Record<ProviderFailureKind, number> = { network: 0, other: 0, rate_limited: 0, server_error: 0, timeout: 0 };
    for (const row of failures) kinds[providerFailureKind(row)] += row.count;
    findings.push({ code: "provider_runtime_failing", connectionId, failures: failed, total, kinds });
  }
  return findings;
}

type TimedRow = Readonly<{ key: string; operation: HealthTimedOperation; finished: boolean; timedOut: boolean; count: number }>;

function timeoutFindings(rows: readonly TimedRow[], thresholds: HealthThresholds): HealthFinding[] {
  // Each stage of a tool counts separately; the worst stage speaks for the tool.
  const stages = new Map<string, { operation: HealthTimedOperation; total: number; timeouts: number }>();
  for (const row of rows) {
    if (!row.finished) continue;
    const stage = stages.get(row.key) ?? { operation: row.operation, total: 0, timeouts: 0 };
    stage.total += row.count;
    if (row.timedOut) stage.timeouts += row.count;
    stages.set(row.key, stage);
  }
  const worst = new Map<string, { operation: HealthTimedOperation; total: number; timeouts: number }>();
  for (const stage of stages.values()) {
    if (stage.total < thresholds.timeoutMinOutcomes || stage.timeouts / stage.total < thresholds.timeoutMinShare) continue;
    const id = `${stage.operation.kind}:${stage.operation.name}`;
    const current = worst.get(id);
    if (!current || stage.timeouts / stage.total > current.timeouts / current.total) worst.set(id, stage);
  }
  return [...worst.values()].map((stage) => ({
    code: "operation_timeouts_rising", operation: stage.operation, timeouts: stage.timeouts, total: stage.total
  }));
}

/** Pure evaluation of every rule over already-read counter rows. */
export function evaluateHealthRules(
  rows: HealthCounterRows,
  now: Date,
  thresholds: HealthThresholds = HEALTH_ATTENTION_THRESHOLDS
): HealthFinding[] {
  const since = now.getTime() - thresholds.windowMs;
  const daySince = now.getTime() - thresholds.timeoutWindowMs;
  const findings: HealthFinding[] = providerFindings(within(rows.providerOperations, since), thresholds);

  const serverErrors = sum(within(rows.serverErrors, since));
  if (serverErrors >= thresholds.serverErrorsMin) findings.push({ code: "server_errors_rising", errors: serverErrors });

  for (const [role, starts] of grouped(within(rows.processStarts, since), (row) => known(roleLabels, text(row, "role")))) {
    const count = sum(starts);
    if (count >= thresholds.processStartsMin) findings.push({ code: "process_restarting", role, starts: count });
  }

  const dropped = within(rows.droppedRecords, since);
  // Every report names at least one line; an old row without a sum still counts as one.
  const lines = sum(dropped, (row) => Math.max(row.valueSum, row.count));
  if (dropped.length > 0 && lines >= thresholds.droppedLogLinesMin) findings.push({ code: "logs_dropped", lines });

  for (const [subsystem, errors] of grouped(within(rows.backgroundErrors, since), (row) => known(subsystemLabels, text(row, "subsystem")))) {
    const count = sum(errors);
    if (count >= thresholds.backgroundErrorsMin) findings.push({ code: "background_failures", subsystem, errors: count });
  }

  const timed: TimedRow[] = [
    ...within(rows.toolOutcomes, daySince).flatMap((row): TimedRow[] => {
      const tool = text(row, "tool_kind");
      if (tool === null || !Object.hasOwn(toolLabels, tool)) return [];
      const outcome = text(row, "outcome");
      return [{
        key: `tool:${tool}:${text(row, "stage") ?? ""}`,
        operation: { kind: "tool", name: tool as keyof typeof toolLabels },
        finished: outcome === "completed" || outcome === "failed" || outcome === "degraded",
        timedOut: text(row, "reason") === "deadline",
        count: row.count
      }];
    }),
    ...within(rows.jobOutcomes, daySince).flatMap((row): TimedRow[] => {
      const subsystem = text(row, "subsystem");
      if (subsystem === null) return [];
      const outcome = text(row, "outcome");
      const name = known(subsystemLabels, subsystem);
      return [{
        key: `subsystem:${name}`,
        operation: { kind: "subsystem", name },
        finished: outcome === "completed" || outcome === "failed",
        timedOut: outcome === "failed" && TIMEOUT_CODE.test(text(row, "code") ?? ""),
        count: row.count
      }];
    })
  ];
  findings.push(...timeoutFindings(timed, thresholds));
  findings.push(...newErrorFindings(rows, now, thresholds));
  return findings;
}

/** Whether a failure needs no new-error item because another rule judges its code or event. */
function coveredByRule(code: string | null, event: string | null, errorClass: string): boolean {
  if (PROGRAMMING_ERRORS.has(errorClass)) return false;
  if (event !== null && RULE_COVERED_EVENTS.has(event)) return true;
  return code !== null && (RULE_COVERED_CODES.has(code) || TIMEOUT_CODE.test(code));
}

/**
 * A failure is new when its fingerprint first appears within the window.
 * Unclassified failures, programming errors and classified codes without a
 * rule of their own count; a failure another rule already judges (a rejected
 * key, a provider outage, a timeout, refused user input) does not.
 */
function newErrorFindings(rows: HealthCounterRows, now: Date, thresholds: HealthThresholds): HealthFinding[] {
  const since = now.getTime() - thresholds.newErrorWindowMs;
  const firstSeen = new Map<string, number>();
  for (const row of rows.errorFirstSeen) {
    const fingerprint = text(row, "error_fingerprint");
    if (fingerprint !== null) firstSeen.set(fingerprint, Math.min(firstSeen.get(fingerprint) ?? Infinity, row.firstSeenAt.getTime()));
  }
  const candidates = new Map<string, { errorClass: string; site: string | null; siteSeenAt: number; count: number; first: number }>();
  for (const row of within(rows.errorFingerprints, since)) {
    const fingerprint = text(row, "error_fingerprint");
    const errorClass = text(row, "error_class") ?? "Error";
    if (fingerprint === null || coveredByRule(text(row, "code"), text(row, "event"), errorClass)) continue;
    const entry = candidates.get(fingerprint) ?? { errorClass, site: null, siteSeenAt: -1, count: 0, first: Infinity };
    const site = text(row, "error_site");
    if (site !== null && row.lastSeenAt.getTime() > entry.siteSeenAt) {
      entry.site = site;
      entry.siteSeenAt = row.lastSeenAt.getTime();
    }
    entry.count += row.count;
    entry.first = Math.min(entry.first, row.firstSeenAt.getTime(), firstSeen.get(fingerprint) ?? Infinity);
    candidates.set(fingerprint, entry);
  }
  const fresh = [...candidates.entries()]
    .filter(([, entry]) => entry.first >= since)
    .sort(([leftKey, left], [rightKey, right]) => right.count - left.count || leftKey.localeCompare(rightKey));
  const named: HealthFinding[] = fresh.slice(0, thresholds.newErrorItemsMax).map(([fingerprint, entry]) => ({
    code: "new_error", fingerprint, errorClass: entry.errorClass, site: entry.site, count: entry.count
  }));
  const more = fresh.length - named.length;
  return more > 0 ? [...named, { code: "new_error", fingerprint: null, more }] : named;
}

/**
 * Failed runs over the failed-runs window (`readFailedRunLoad`): one is
 * enough, since each is an answer a user did not get. The item carries counts
 * only; the health report lists the runs by failure code with references.
 */
export function failedRunFindings(load: Pick<FailedRunLoad, "runs" | "users">): HealthFinding[] {
  return load.runs === 0 ? [] : [{ code: "runs_failed", runs: load.runs, users: load.users }];
}

/**
 * Discord session health (PRD D-34), read from the control row and this
 * process's session: only while the bot is on. A rejected token, refused
 * intents and a spent connection budget are news at once; a lost connection
 * only after it stayed lost past the grace, since the session reconnects on
 * its own; a failing setup item means every question is refused. Failing
 * answers are news once they are both many and a large share of the hour's
 * questions.
 */
export function discordSessionFindings(
  health: DiscordSessionHealth | null,
  now: Date,
  thresholds: HealthThresholds = HEALTH_ATTENTION_THRESHOLDS
): HealthFinding[] {
  if (!health?.enabled) return [];
  const findings: HealthFinding[] = [];
  const code = health.connected ? null : health.lastFailureCode;
  if (code === "discord_token_rejected" || code === "discord_intents_disallowed" || code === "discord_session_limit") {
    findings.push({ code });
  } else if (code !== null) {
    const since = health.lastFailureAt?.getTime() ?? now.getTime();
    const reason = code === "discord_connect_address_invalid" ? "connect_address" : code === "discord_gateway_refused" ? "gateway_refused" : "network";
    // A refusal or a bad address will not heal by waiting; a dropped connection gets the grace.
    if (reason !== "network" || now.getTime() - since >= thresholds.discordDisconnectedMs) {
      findings.push({ code: "discord_disconnected", minutes: Math.max(0, Math.floor((now.getTime() - since) / 60_000)), reason });
    }
  }
  if (!health.setupReady) findings.push({ code: "discord_setup_incomplete" });
  const hour = health.lastHour;
  if (hour && hour.requests > 0 && hour.failures >= thresholds.discordFailuresMin &&
    hour.failures / hour.requests >= thresholds.discordFailuresMinShare) {
    findings.push({ code: "discord_failures_rising", failures: hour.failures, requests: hour.requests });
  }
  return findings;
}

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

const failureKindCopy: Readonly<Record<ProviderFailureKind, string>> = {
  network: "network errors",
  other: "other errors",
  rate_limited: "rate limits",
  server_error: "provider server errors",
  timeout: "timeouts"
};

function failureMix(kinds: Readonly<Record<ProviderFailureKind, number>>): string {
  return (Object.entries(kinds) as [ProviderFailureKind, number][])
    .filter(([, count]) => count > 0)
    .sort(([leftKind, left], [rightKind, right]) => right - left || leftKind.localeCompare(rightKind))
    .slice(0, 2)
    .map(([kind, count]) => `${failureKindCopy[kind]} ${count}`)
    .join(", ");
}

function operationLabel(operation: HealthTimedOperation): string {
  return operation.kind === "tool" ? toolLabels[operation.name]
    : operation.name === "other" ? "Background jobs" : `${subsystemLabels[operation.name]} jobs`;
}

/** A provider connection as the health items name it, with the state of its keys. */
export type HealthAttentionConnection = Pick<AdminProviderConnection, "displayName" | "enabled" | "id"> & Readonly<{
  credentials: readonly Readonly<{
    activeVersion: Readonly<{ activatedAt: string; revokedAt: string | null }> | null;
    enabled: boolean;
  }>[];
}>;

/**
 * A rejected key or an exhausted quota is news only while the connection still
 * has a key in use and none took effect after the last failure: a key revoked,
 * deleted or replaced since then leaves nothing to check until it fails again.
 */
function keyFailureOpen(connection: HealthAttentionConnection, lastFailureAt: Date): boolean {
  const activations = connection.credentials.flatMap(({ activeVersion, enabled }) =>
    enabled && activeVersion && !activeVersion.revokedAt ? [Date.parse(activeVersion.activatedAt)] : []);
  return activations.length > 0 && activations.every((activatedAt) => activatedAt <= lastFailureAt.getTime());
}

/**
 * Human copy and navigation for findings. Provider findings name the connection
 * from the administrator's provider list and jump to its page; a connection
 * that is gone or switched off has nothing left to fix and stays quiet.
 */
export function healthAttentionItems(
  findings: readonly HealthFinding[],
  connections: readonly HealthAttentionConnection[] | null
): AdminAttentionItem[] {
  const items: AdminAttentionItem[] = [];
  for (const finding of findings) {
    switch (finding.code) {
      case "runs_failed":
        items.push({ action: "Open Health", code: finding.code, count: finding.runs, id: finding.code, severity: "warn",
          detail: `${plural(finding.runs, "answer")} failed for ${plural(finding.users, "user")} in the last 24 hours — ` +
            "the health report lists them by cause",
          target: { section: "health" }, title: "Runs failed" });
        break;
      case "provider_runtime_key_rejected":
      case "provider_runtime_quota_exhausted":
      case "provider_runtime_failing": {
        const connection = connections?.find(({ id }) => id === finding.connectionId);
        if (connections && (!connection || !connection.enabled)) continue;
        if (connection && finding.code !== "provider_runtime_failing" && !keyFailureOpen(connection, finding.lastFailureAt)) continue;
        const name = connection?.displayName ?? "A provider connection";
        const base = { action: "Open provider", id: `${finding.code}:${finding.connectionId}`,
          target: { resource: finding.connectionId, section: "providers" as const } };
        if (finding.code === "provider_runtime_key_rejected") {
          items.push({ ...base, code: finding.code, count: finding.failures, severity: "bad",
            detail: `${name} rejected its key ${plural(finding.failures, "time")} in the last hour, after its last successful request — check the key`,
            title: "Provider key rejected during use" });
        } else if (finding.code === "provider_runtime_quota_exhausted") {
          items.push({ ...base, code: finding.code, count: finding.failures, severity: "bad",
            detail: `${name} reported no remaining quota or balance ${plural(finding.failures, "time")} in the last hour — check the provider account`,
            title: "Provider quota exhausted" });
        } else {
          items.push({ ...base, code: finding.code, count: finding.failures, severity: "warn",
            detail: `${name} · ${finding.failures} of ${plural(finding.total, "request")} failed in the last hour (${failureMix(finding.kinds)})`,
            title: "Provider requests are failing" });
        }
        break;
      }
      case "server_errors_rising":
        items.push({ action: "Open Health", code: finding.code, count: finding.errors, id: finding.code, severity: "warn",
          detail: `${plural(finding.errors, "request")} ended with a server error in the last hour`,
          target: { section: "health" }, title: "Server errors are rising" });
        break;
      case "process_restarting":
        items.push({ action: "Open Health", code: finding.code, count: finding.starts, id: `${finding.code}:${finding.role}`,
          severity: "bad",
          detail: `${finding.role === "other" ? "A service" : roleLabels[finding.role]} started ${plural(finding.starts, "time")} in the last hour — check its logs`,
          target: { section: "health" }, title: "A service keeps restarting" });
        break;
      case "logs_dropped":
        items.push({ action: "Open Health", code: finding.code, count: finding.lines, id: finding.code, severity: "warn",
          detail: `${plural(finding.lines, "log line")} could not be written in the last hour, so some diagnostics are missing`,
          target: { section: "health" }, title: "Log lines were dropped" });
        break;
      case "background_failures":
        items.push({ action: "Open Health", code: finding.code, count: finding.errors, id: `${finding.code}:${finding.subsystem}`,
          severity: "warn",
          detail: `${finding.subsystem === "other" ? "Other background work" : subsystemLabels[finding.subsystem]} · ${plural(finding.errors, "error")} in the last hour`,
          target: { section: "health" }, title: "Background work is failing" });
        break;
      case "new_error":
        if (finding.fingerprint === null) {
          items.push({ action: "Open Health", code: finding.code, count: finding.more, id: `${finding.code}:more`, severity: "warn",
            detail: `${plural(finding.more, "more new failure")} first appeared in the last 24 hours`,
            target: { section: "health" }, title: "More new errors" });
        } else {
          items.push({ action: "Open Health", code: finding.code, count: finding.count, id: `${finding.code}:${finding.fingerprint}`,
            severity: "warn",
            detail: `${finding.errorClass} ${finding.site ? `at ${finding.site}` : "outside application code"} · ${plural(finding.count, "time")} since it first appeared in the last 24 hours`,
            target: { section: "health" }, title: "A new error appeared" });
        }
        break;
      case "operation_timeouts_rising":
        items.push({ action: "Open Health", code: finding.code, count: finding.timeouts,
          id: `${finding.code}:${finding.operation.kind}:${finding.operation.name}`, severity: "warn",
          detail: `${operationLabel(finding.operation)} · ${finding.timeouts} of ${finding.total} ran out of time in the last 24 hours`,
          target: { section: "health" }, title: "Operations are timing out" });
        break;
      case "discord_disconnected":
        items.push({ action: "Open Discord", code: finding.code, count: null, id: finding.code, severity: "bad",
          detail: finding.reason === "connect_address"
            ? "AIQSA_DISCORD_CONNECT_ADDRESS is not a public address, so the bot cannot connect — fix it and restart AIQSA"
            : finding.reason === "gateway_refused"
              ? "Discord refused the bot's connection — check the bot in the Discord Developer Portal"
              : `The bot has had no Discord connection for ${plural(finding.minutes, "minute")} and is reconnecting — check the server's outbound network`,
          target: { section: "discord" }, title: "Discord bot is disconnected" });
        break;
      case "discord_token_rejected":
        items.push({ action: "Open Discord", code: finding.code, count: null, id: finding.code, severity: "bad",
          detail: "Discord rejected the bot token — reset it in the Discord Developer Portal and use Test & Save",
          target: { section: "discord" }, title: "Discord rejected the bot token" });
        break;
      case "discord_intents_disallowed":
        items.push({ action: "Open Discord", code: finding.code, count: null, id: finding.code, severity: "bad",
          detail: "Discord refused the Message Content intent — turn it on in the Discord Developer Portal, then save the token again",
          target: { section: "discord" }, title: "Discord refused Message Content" });
        break;
      case "discord_session_limit":
        items.push({ action: "Open Discord", code: finding.code, count: null, id: finding.code, severity: "warn",
          detail: "The bot's daily Discord connection budget is spent — it connects again when Discord resets it",
          target: { section: "discord" }, title: "Discord connection budget used up" });
        break;
      case "discord_failures_rising":
        items.push({ action: "Open Discord", code: finding.code, count: finding.failures, id: finding.code, severity: "warn",
          detail: `${finding.failures} of ${plural(finding.requests, "Discord question")} failed in the last hour — ` +
            "the Discord activity lists them with their reasons",
          target: { section: "discord" }, title: "Discord answers are failing" });
        break;
      case "discord_setup_incomplete":
        items.push({ action: "Open Discord", code: finding.code, count: null, id: finding.code, severity: "bad",
          detail: "The bot is on, but a setup item fails, so every Discord question is refused — open the Discord setup checklist",
          target: { section: "discord" }, title: "Discord setup is incomplete" });
        break;
    }
  }
  return items;
}

/** Reads and evaluates the health rules at `now`. */
export async function readHealthFindings(
  reader: Pick<TelemetryStore, "readCounters">,
  now: Date,
  thresholds: HealthThresholds = HEALTH_ATTENTION_THRESHOLDS
): Promise<HealthFinding[]> {
  return evaluateHealthRules(await readHealthCounterRows(reader, now, thresholds), now, thresholds);
}
