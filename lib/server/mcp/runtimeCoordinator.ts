import {
  McpClientSessionError,
  validateMcpToolArguments,
  type AiqsaMcpServerEvidence,
  type AiqsaMcpToolCallResult,
  type McpFatalResponseErrorCode
} from "./clientSession";
import { boundMcpToolDescription, type McpToolExclusionReason } from "@/lib/contracts/mcp";
import { mcpClientCredentialsFailureCode, type McpClientCredentialsLaunch } from "./clientCredentials";
import type { McpPublishedToolDefinitions } from "./definitions";
import { mcpDispatchError } from "./dispatchStatus";
import { redactMcpToolCallResult } from "./resultRedaction";
import { mcpNetworkPolicyRefusal } from "./safeFetch";
import { logEvent, reportSubsystemFailure, reportSubsystemHealthy, runInBackground, type LifecycleStage } from "../observability";
import { databaseFailureCode } from "../observability/databaseFailure";
import { observedFailure } from "../providers/providerObservability";

export type McpRuntimeInventoryTool = {
  annotations?: Record<string, boolean | string>;
  definitionHash: string;
  description: string | null;
  inputSchema: Record<string, unknown>;
  name: string;
  outputSchema?: Record<string, unknown>;
  title?: string;
};

export type McpRuntimeLaunch = {
  allowPrivateNetwork?: boolean;
  callTimeoutMs: number;
  /** An installation server signing in with OAuth client credentials. */
  clientCredentials?: McpClientCredentialsLaunch;
  disabledToolNames?: readonly string[];
  fingerprint: string;
  generationId: string;
  headers: Record<string, string>;
  inventoryRefreshRequired?: boolean;
  onConnecting?(): Promise<void>;
  redactionValues: readonly string[];
  oauthConnectionId?: string;
  personalRuntime?: boolean;
  retryAt: Date | null;
  startupTimeoutMs: number;
  url?: string;
};

/** A member's runtime generation launch: what its immutable revision published. */
export type McpRuntimeGenerationLaunch = McpRuntimeLaunch & {
  publishedTools: McpPublishedToolDefinitions;
};

export type McpRuntimeInventoryExclusion = { name: string; reason: McpToolExclusionReason };

/** Persisted with a ready generation: offered tools plus every held-back name with its reason. */
export type McpRuntimeInventory = {
  exclusions: McpRuntimeInventoryExclusion[];
  tools: McpRuntimeInventoryTool[];
  version: 1;
};

/** Schema-free upstream listing retained for a personal owner's catalog and Settings. */
export type McpDiscoveredInventory = { tools: { description: string | null; name: string }[]; version: 1 };

function discoveredInventory(tools: readonly McpRuntimeInventoryTool[]): McpDiscoveredInventory {
  return {
    tools: tools.map(({ description, name }) => ({
      description: description === null ? null : boundMcpToolDescription(description),
      name
    })),
    version: 1
  };
}

export type McpRuntimeSession = {
  callTool(input: {
    arguments: Record<string, unknown>;
    name: string;
    signal?: AbortSignal;
  }): Promise<AiqsaMcpToolCallResult>;
  close(): Promise<void>;
  exactKnownSecrets?(): readonly string[];
  fatalResponseErrorCode?(): McpFatalResponseErrorCode | null;
  isClosed?(): boolean;
  /** `requestTimeoutMs` bounds each tools/list page; the session bounds the whole traversal. */
  listTools(signal?: AbortSignal, options?: { requestTimeoutMs?: number }): Promise<McpRuntimeInventoryTool[]>;
  ping(options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<void>;
  serverEvidence?(): AiqsaMcpServerEvidence | null;
};

export type McpRuntimeSessionFactory = {
  create(input: McpRuntimeLaunch & { signal?: AbortSignal; onToolsChanged(): void }): Promise<McpRuntimeSession>;
};

export type McpRuntimeCoordinatorRepository = {
  deleteDrainedGeneration(generationId: string): Promise<boolean>;
  finalizeDeletedServers(): Promise<number>;
  listDrainedGenerationIds(): Promise<string[]>;
  loadAcceptedGeneration(generationId: string, now: Date): Promise<McpRuntimeGenerationLaunch | null>;
  markFailed(input: {
    errorCode: string;
    fingerprint: string;
    generationId: string;
    now: Date;
  }): Promise<Readonly<{ applied: boolean; retryAt: Date | null }>>;
  markReady(input: {
    fingerprint: string;
    generationId: string;
    inventory: McpRuntimeInventory;
    /** Schema-free inventory retained for the owner's personal catalog. */
    discoveredInventory?: McpDiscoveredInventory;
    now: Date;
  }): Promise<boolean>;
  markStarting(input: { fingerprint: string; generationId: string; now: Date }): Promise<boolean>;
  synchronizeDesired(input: {
    now: Date;
    onDemand?: boolean;
    serverIds?: readonly string[];
    userId?: string;
  }): Promise<McpRuntimeGenerationLaunch[]>;
  touchLastUsed(generationId: string, now: Date): Promise<void>;
};

/** Session warmth for health scheduling only; never projected to users. */
type McpOperationalStatus = "active" | "checking" | "inactive";

type LiveRuntime = {
  /** Tool calls sent on the session and not yet settled; a slow probe beside them is no strike. */
  callsInFlight: number;
  /** Consecutive timed-out health probes with no protocol success since. */
  healthTimeoutStrikes: number;
  healthUsesToolList: boolean;
  toolDefinitionHashes: ReadonlyMap<string, string>;
  disabledToolNames: ReadonlySet<string>;
  enabledToolNames: ReadonlySet<string>;
  evictionErrorCode: string | null;
  fingerprint: string;
  /** When the last tolerated probe timeout settled; the next probe waits one cadence after it. */
  lastHealthTimeoutAt: number | null;
  lastProtocolSuccessAt: number;
  allowUnpublishedTools: boolean;
  /** Fixed for the generation: its fingerprint binds the revision. */
  publishedTools: McpPublishedToolDefinitions;
  redactionValues: readonly string[];
  repositoryStateWrite: Promise<boolean> | null;
  session: McpRuntimeSession;
};

/**
 * The only filter between an upstream inventory and admission. A tool is
 * offered only under a published name, with the published definition when the
 * revision recorded one, and while policy keeps it on. Every other published or
 * upstream name is kept exactly once with the first matching reason.
 */
function effectiveRuntimeTools(
  upstream: readonly McpRuntimeInventoryTool[],
  published: McpPublishedToolDefinitions,
  disabledToolNames: ReadonlySet<string>,
  allowUnpublishedTools = false
): Pick<McpRuntimeInventory, "exclusions" | "tools"> {
  const publishedNames: ReadonlySet<string> = allowUnpublishedTools
    ? new Set(upstream.map((tool) => tool.name))
    : published.kind === "definitions"
    ? new Set(published.hashes.keys())
    : published.kind === "names" ? published.names : new Set<string>();
  const upstreamNames = new Set<string>();
  const exclusions: McpRuntimeInventoryExclusion[] = [];
  const tools: McpRuntimeInventoryTool[] = [];
  for (const tool of upstream) {
    if (upstreamNames.has(tool.name)) {
      throw new McpClientSessionError({ code: "mcp_inventory_tool_invalid", operation: "list_tools" });
    }
    upstreamNames.add(tool.name);
    const reason: McpToolExclusionReason | null = disabledToolNames.has(tool.name)
      ? "disabled_by_policy"
      : !publishedNames.has(tool.name)
        ? "unpublished_addition"
        : !allowUnpublishedTools && published.kind === "definitions" && published.hashes.get(tool.name) !== tool.definitionHash
          ? "definition_drift"
          : null;
    if (reason) exclusions.push({ name: tool.name, reason });
    else tools.push(tool);
  }
  for (const name of publishedNames) {
    if (!upstreamNames.has(name)) {
      exclusions.push({ name, reason: disabledToolNames.has(name) ? "disabled_by_policy" : "missing_upstream" });
    }
  }
  exclusions.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
  return { exclusions, tools };
}

function assertInventoryDoesNotExposeCredentials(
  tools: readonly McpRuntimeInventoryTool[],
  staticSecrets: readonly string[],
  session: McpRuntimeSession
): void {
  let dynamicSecrets: readonly string[] = [];
  try {
    dynamicSecrets = session.exactKnownSecrets?.() ?? [];
  } catch {
    throw new McpClientSessionError({
      code: "mcp_inventory_secret_exposed",
      operation: "list_tools"
    });
  }
  const serialized = JSON.stringify(tools);
  const secrets = new Set([...staticSecrets, ...dynamicSecrets].filter(Boolean));
  if ([...secrets].some((secret) => serialized.includes(secret))) {
    throw new McpClientSessionError({
      code: "mcp_inventory_secret_exposed",
      operation: "list_tools"
    });
  }
}

type RefreshRuntime = {
  fingerprint: string;
  promise: Promise<void>;
  rerun: boolean;
};

type StartingRuntime = {
  controller: AbortController;
  fingerprint: string;
  persistent: boolean;
  promise: Promise<void>;
  waiters: number;
};

const DEFAULT_INTERVAL_MS = 30_000;
const MAX_PARALLEL_STARTS = 4;
export const MCP_HEALTH_CADENCE_MS = 30_000;
/**
 * How long a ping, or one page of an inventory read, may take. A gateway in front of many servers answered its pings in
 * 2.5 to 10 seconds under load, call after call succeeding (production 2026-12-28), and at 2 seconds it was evicted.
 */
export const MCP_HEALTH_DEADLINE_MS = 10_000;
/**
 * A single-process MCP server busy with a long call can miss a ping
 * (production 2026-11-07), so a timed-out probe alone does not evict: only
 * this many consecutive timeouts with no protocol success in between do. Any
 * other probe failure still evicts at once.
 */
export const MCP_HEALTH_TIMEOUT_STRIKES = 3;
/**
 * Inventory health reads a paginated tools/list. Each page must answer within
 * MCP_HEALTH_DEADLINE_MS as liveness proof, while the complete traversal of a
 * maximal inventory gets one health cadence rather than a single ping deadline.
 */
export const MCP_HEALTH_INVENTORY_DEADLINE_MS = MCP_HEALTH_CADENCE_MS;
const MAX_PARALLEL_PROBES = 4;
type HealthProbe = { runtime: LiveRuntime; controller: AbortController | null };
/** Inventory bounds keep their own cause instead of the generic invalid-inventory code. */
const EXACT_INVENTORY_ERROR_CODES: ReadonlySet<McpClientSessionError["code"]> = new Set([
  "mcp_inventory_cursor_cycle",
  "mcp_inventory_metadata_limit",
  "mcp_inventory_page_limit",
  "mcp_inventory_schema_limit",
  "mcp_inventory_time_limit",
  "mcp_inventory_tool_limit"
]);
const RESPONSE_LIMIT_ERROR_CODES: ReadonlySet<McpClientSessionError["code"]> = new Set([
  "mcp_call_result_too_large",
  "mcp_initialize_response_too_large",
  "mcp_inventory_response_too_large",
  "mcp_response_too_large"
]);

async function mapLimit<Value>(
  values: Value[],
  limit: number,
  operation: (value: Value) => Promise<void>
): Promise<void> {
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(limit, values.length) }, async () => {
    while (nextIndex < values.length) {
      const index = nextIndex++;
      await operation(values[index]!);
    }
  });
  await Promise.all(workers);
}

function stableRuntimeError(error: unknown): string {
  // A network-policy refusal keeps its reason through launch, health and refresh.
  const refusal = mcpNetworkPolicyRefusal(error);
  if (refusal) return refusal;
  // A client-credentials sign-in failure names the token endpoint's answer.
  const signIn = mcpClientCredentialsFailureCode(error);
  if (signIn) return signIn;
  if (error instanceof McpClientSessionError && RESPONSE_LIMIT_ERROR_CODES.has(error.code)) {
    return error.code;
  }
  if (error instanceof McpClientSessionError) {
    if (error.code === "mcp_request_timeout" || error.code === "mcp_request_cancelled") return "mcp_timeout";
    if (error.code === "mcp_authorization_required") return "mcp_authorization_required";
    if (error.code === "mcp_session_closed") return error.code;
    if (EXACT_INVENTORY_ERROR_CODES.has(error.code)) return error.code;
    if (error.code.startsWith("mcp_inventory_")) return "mcp_inventory_invalid";
    if (error.operation === "ping") return "mcp_health_check_failed";
  }
  if (error instanceof Error && error.message === "mcp_inventory_changed") return "mcp_inventory_changed";
  if (error instanceof Error && error.message === "mcp_session_closed") return "mcp_session_closed";
  if (error instanceof Error) {
    if (error.name === "AbortError" || /timed?\s*out|timeout/iu.test(error.message)) return "mcp_timeout";
    if (/unauthori[sz]ed|authorization|required|\b401\b|\b403\b/iu.test(error.message)) {
      return "mcp_authorization_required";
    }
    if (/invalid.*tool|schema|cursor|inventory/iu.test(error.message)) return "mcp_inventory_invalid";
  }
  return "mcp_connect_failed";
}

function runtimeStateError(code: "mcp_inventory_changed" | "mcp_session_closed" | "mcp_request_cancelled"): Error {
  return Object.assign(new Error(code), { code });
}

function isClosedSession(session: McpRuntimeSession): boolean {
  try {
    return session.isClosed?.() === true;
  } catch {
    return true;
  }
}

function fatalResponseErrorCode(session: McpRuntimeSession): McpFatalResponseErrorCode | null {
  try {
    const code = session.fatalResponseErrorCode?.() ?? null;
    return code && RESPONSE_LIMIT_ERROR_CODES.has(code) ? code : null;
  } catch {
    return null;
  }
}

function closedSessionErrorCode(session: McpRuntimeSession): string {
  return fatalResponseErrorCode(session) ?? "mcp_session_closed";
}

export class McpRuntimeCoordinator {
  readonly #intervalMs: number;
  readonly #live = new Map<string, LiveRuntime>();
  readonly #now: () => Date;
  readonly #refreshes = new Map<string, RefreshRuntime>();
  readonly #repository: McpRuntimeCoordinatorRepository;
  readonly #sessions: McpRuntimeSessionFactory;
  readonly #starts = new Map<string, StartingRuntime>();
  readonly #healthProbes = new Map<string, HealthProbe>();
  #activeProbes = 0;
  #pendingAll = false;
  readonly #pendingUsers = new Set<string>();
  #runPromise: Promise<void> | null = null;
  /** The housekeeping drain now running, and the single follow-up queued behind it. */
  #drainActive: Promise<void> | null = null;
  #drainQueued: Promise<void> | null = null;
  /** The installation-wide OAuth revocation sweep now running, if any. */
  #oauthSweep: Promise<void> | null = null;
  readonly #reconcileOAuthConnections: (() => Promise<void>) | null;
  #stopped = false;
  #timer: ReturnType<typeof setInterval> | null = null;
  #healthTimer: ReturnType<typeof setTimeout> | null = null;

  async #write(generationId: string, stage: LifecycleStage, operation: () => Promise<boolean>): Promise<boolean> {
    try {
      const applied = await operation();
      logEvent("job_persistence", { subsystem: "mcp", generation_id: generationId, stage, outcome: applied ? "confirmed" : "not_applied" });
      return applied;
    } catch (error) {
      logEvent("job_persistence", { subsystem: "mcp", generation_id: generationId, stage, outcome: "unconfirmed", prisma_code: databaseFailureCode(error) });
      throw error;
    }
  }

  async #markFailed(input: Parameters<McpRuntimeCoordinatorRepository["markFailed"]>[0]): Promise<void> {
    try {
      const result = await this.#repository.markFailed(input);
      logEvent("job_persistence", { subsystem: "mcp", generation_id: input.generationId, stage: "retry",
        outcome: result.applied ? "confirmed" : "not_applied", code: input.errorCode, action: result.applied ? "retry" : "skip",
        ...(result.applied && result.retryAt ? { retry_at: result.retryAt.toISOString() } : {}) });
    } catch (error) {
      logEvent("job_persistence", { subsystem: "mcp", generation_id: input.generationId, stage: "retry", outcome: "unconfirmed",
        prisma_code: databaseFailureCode(error), action: "wait" });
      throw error;
    }
  }

  #failed(generationId: string, stage: LifecycleStage, error: unknown, cancelled = false, strikes?: number): void {
    const failure = observedFailure(error);
    logEvent("job_attempt", { subsystem: "mcp", generation_id: generationId, stage,
      outcome: cancelled ? "cancelled" : "failed", code: failure.code, prisma_code: databaseFailureCode(error), action: "stop",
      ...(strikes === undefined ? {} : { count: strikes }) });
    if (!cancelled) reportSubsystemFailure({ subsystem: "mcp", stage: "process", scope_id: generationId,
      code: failure.code, prisma_code: databaseFailureCode(error), action: "retry" });
  }

  async #close(generationId: string, operation: () => Promise<void>): Promise<void> {
    try { await operation(); }
    catch (error) {
      logEvent("runtime_lifecycle", { error, subsystem: "mcp", generation_id: generationId, stage: "release", outcome: "failed",
        code: observedFailure(error).code, action: "wait" });
    }
  }

  async #evictFailedRuntime(
    generationId: string,
    runtime: LiveRuntime,
    errorCode: string,
    failureObserved = false
  ): Promise<boolean> {
    if (this.#live.get(generationId) !== runtime) return false;
    if (!failureObserved) this.#failed(generationId, "evict", { code: errorCode });
    runtime.evictionErrorCode = errorCode;
    this.#live.delete(generationId);
    this.#discardHealthProbe(generationId, runtime);
    const repositoryStateWrite = runtime.repositoryStateWrite;
    const cleanupPromise = this.#close(generationId, () => runtime.session.close());
    const failed = (async () => {
      await repositoryStateWrite?.catch(() => undefined);
      await this.#markFailed({
        errorCode,
        fingerprint: runtime.fingerprint,
        generationId,
        now: this.#now()
      });
    })();
    await Promise.allSettled([
      cleanupPromise,
      failed
    ]);
    return true;
  }

  constructor(input: {
    intervalMs?: number;
    now?: () => Date;
    /**
     * The installation-wide OAuth disconnect and revocation sweep. Only the
     * periodic tick runs it, never more than one at a time, so no user's MCP
     * preparation waits on other connections' authorization servers.
     */
    reconcileOAuthConnections?: () => Promise<void>;
    repository: McpRuntimeCoordinatorRepository;
    sessions: McpRuntimeSessionFactory;
  }) {
    this.#intervalMs = input.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.#now = input.now ?? (() => new Date());
    this.#reconcileOAuthConnections = input.reconcileOAuthConnections ?? null;
    this.#repository = input.repository;
    this.#sessions = input.sessions;
  }

  start(): void {
    if (this.#timer) return;
    this.#stopped = false;
    this.#timer = runInBackground(() => setInterval(() => this.#tick(), this.#intervalMs));
    this.#timer.unref?.();
    this.#scheduleHealthCheck();
    this.#tick();
  }

  #tick(): void {
    this.kick();
    this.#sweepOAuthConnections();
  }

  /** Starts the OAuth sweep unless one is still running; nothing awaits it. */
  #sweepOAuthConnections(): void {
    const sweep = this.#reconcileOAuthConnections;
    if (!sweep || this.#oauthSweep || this.#stopped) return;
    const run: Promise<void> = runInBackground(() => Promise.resolve().then(sweep).then(
      () => reportSubsystemHealthy("mcp", "reconcile", "oauth_reconcile"),
      (error: unknown) => reportSubsystemFailure({ error, subsystem: "mcp", stage: "reconcile", scope_id: "oauth_reconcile",
        code: observedFailure(error).code, prisma_code: databaseFailureCode(error), action: "retry" })
    ).finally(() => {
      if (this.#oauthSweep === run) this.#oauthSweep = null;
    }));
    this.#oauthSweep = run;
  }

  async stop(): Promise<void> {
    // A queued housekeeping drain no longer starts; one already running
    // finishes before the sessions it could touch are closed.
    this.#stopped = true;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    if (this.#healthTimer) clearTimeout(this.#healthTimer);
    this.#healthTimer = null;
    // A running OAuth sweep touches no session and ends within its request
    // deadlines; stop does not wait for it, and no further one starts.
    await this.#runPromise?.catch(() => undefined);
    await (this.#drainQueued ?? this.#drainActive);
    await Promise.allSettled([...this.#starts.values()].map((runtime) => runtime.promise));
    const sessions = [...this.#live.entries()].map(([generationId, runtime]) => ({ generationId, session: runtime.session }));
    this.#live.clear();
    for (const probe of this.#healthProbes.values()) probe.controller?.abort();
    this.#healthProbes.clear();
    await Promise.allSettled(sessions.map(({ generationId, session }) => this.#close(generationId, () => session.close())));
  }

  kick(userId?: string): void {
    if (userId) this.#pendingUsers.add(userId);
    else this.#pendingAll = true;
    if (!this.#runPromise) {
      this.#runPromise = runInBackground(() => Promise.resolve()
        .then(() => this.#drainKicks())
        .finally(() => {
          this.#runPromise = null;
          if (this.#pendingAll || this.#pendingUsers.size) this.kick();
        }));
      // Timer- and mutation-triggered kicks are best effort. Explicit
      // reconcileNow callers still observe the same rejection.
      void this.#runPromise.catch(() => undefined);
    }
  }

  async reconcileNow(userId?: string): Promise<void> {
    if (userId) this.#pendingUsers.add(userId);
    else this.#pendingAll = true;
    if (!this.#runPromise) {
      this.kick(userId);
    }
    await this.#runPromise;
  }

  async ensureUserServersReady(userId: string, serverIds: readonly string[], signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const uniqueServerIds = [...new Set(serverIds)];
    if (uniqueServerIds.length === 0) return;
    const launches = await this.#repository.synchronizeDesired({
      now: this.#now(),
      onDemand: true,
      serverIds: uniqueServerIds,
      userId
    });
    signal?.throwIfAborted();
    await this.#reconcileLaunches(launches, signal);
    signal?.throwIfAborted();
    // Housekeeping can wait on other users' runtimes; the caller's own
    // launches are already reconciled.
    void this.#requestDrain();
  }

  async callTool(input: {
    arguments: Record<string, unknown>;
    beforeDispatch?(): Promise<void>;
    /** The accepted definition the arguments were validated against. */
    definitionHash: string;
    generationId: string;
    inputSchema: Record<string, unknown>;
    name: string;
    signal?: AbortSignal;
  }): Promise<AiqsaMcpToolCallResult> {
    const runtime = this.#live.get(input.generationId);
    if (!runtime) throw Object.assign(new Error("mcp_runtime_not_ready"), { code: "mcp_runtime_not_ready" });
    if (!runtime.enabledToolNames.has(input.name)) {
      throw new McpClientSessionError({ code: "mcp_tool_not_available", operation: "call_tool" });
    }
    validateMcpToolArguments(input.inputSchema, input.arguments);
    await this.#repository.touchLastUsed(input.generationId, this.#now());
    input.signal?.throwIfAborted();
    await input.beforeDispatch?.();
    input.signal?.throwIfAborted();
    // A refresh can apply a new definition while the caller rechecks its
    // plan. Compare with no await before the send; nothing has left yet.
    if (runtime.toolDefinitionHashes.get(input.name) !== input.definitionHash) {
      throw mcpDispatchError("mcp_tool_definition_changed");
    }
    runtime.callsInFlight += 1;
    try {
      const result = await runtime.session.callTool({
        arguments: input.arguments,
        name: input.name,
        ...(input.signal ? { signal: input.signal } : {})
      });
      // An answered call proves the session as well as a ping does.
      if (!isClosedSession(runtime.session)) this.#renewLiveness(runtime, this.#now().getTime());
      return redactMcpToolCallResult(result, runtime.redactionValues);
    } catch (error) {
      const fatalErrorCode = fatalResponseErrorCode(runtime.session);
      if (fatalErrorCode) {
        await this.#evictFailedRuntime(input.generationId, runtime, fatalErrorCode);
      } else if (isClosedSession(runtime.session)) {
        await this.#evictFailedRuntime(input.generationId, runtime, "mcp_session_closed");
      }
      throw error;
    } finally {
      runtime.callsInFlight -= 1;
    }
  }

  /** Protocol success on the session: fresh liveness, and any timeout strikes forgiven. */
  #renewLiveness(runtime: LiveRuntime, at: number): void {
    runtime.lastProtocolSuccessAt = at;
    runtime.healthTimeoutStrikes = 0;
    runtime.lastHealthTimeoutAt = null;
  }

  /** One cadence after the later of the last protocol success and the last tolerated probe timeout. */
  #healthDueAt(runtime: LiveRuntime): number {
    return Math.max(runtime.lastProtocolSuccessAt, runtime.lastHealthTimeoutAt ?? -Infinity) + MCP_HEALTH_CADENCE_MS;
  }

  hasLiveGeneration(generationId: string): boolean {
    const runtime = this.#live.get(generationId);
    return runtime !== undefined && !isClosedSession(runtime.session);
  }

  /**
   * Owned lifecycle transition of the personal network policy: closes every
   * live personal session at once, open streams included. Generations keep
   * their state and the closer owns the outcome, so an in-flight refresh or
   * health check records nothing; the next reconciliation or on-demand use
   * restarts each under the current policy, which refuses what it no longer
   * allows.
   */
  async closePersonalRuntimes(): Promise<number> {
    const closing: Array<readonly [string, LiveRuntime]> = [];
    for (const [generationId, runtime] of this.#live) {
      // Only personal runtimes follow their live upstream inventory.
      if (!runtime.allowUnpublishedTools) continue;
      runtime.evictionErrorCode = "mcp_session_closed";
      this.#live.delete(generationId);
      this.#discardHealthProbe(generationId, runtime);
      closing.push([generationId, runtime]);
    }
    await Promise.allSettled(closing.map(([generationId, runtime]) =>
      this.#close(generationId, () => runtime.session.close())));
    this.#scheduleHealthCheck();
    return closing.length;
  }

  /**
   * Coordinator-local session inspection used by the health timer and the reconcile kick:
   * enqueues a due health probe or evicts a closed session for an already-owned runtime,
   * never starts one. Not a user-facing projection.
   */
  operationalStatus(generationId: string): McpOperationalStatus {
    const runtime = this.#live.get(generationId);
    if (!runtime) return this.#starts.has(generationId) ? "checking" : "inactive";
    if (isClosedSession(runtime.session)) {
      void runInBackground(() =>
        this.#evictFailedRuntime(generationId, runtime, closedSessionErrorCode(runtime.session))
          .catch(() => undefined)
      );
      return "inactive";
    }
    const nowMs = this.#now().getTime();
    const clockMovedBack = nowMs < Math.max(runtime.lastProtocolSuccessAt, runtime.lastHealthTimeoutAt ?? -Infinity);
    if (clockMovedBack || nowMs >= this.#healthDueAt(runtime) || this.#healthProbes.has(generationId)) {
      if (!this.#healthProbes.has(generationId)) {
        this.#healthProbes.set(generationId, { runtime, controller: null });
        this.#drainHealthProbes();
      }
      return "checking";
    }
    // A runtime with timeout strikes stays live and dispatches; its health is
    // only unconfirmed until the next probe or call answers.
    return this.#refreshes.has(generationId) || runtime.healthTimeoutStrikes > 0 ? "checking" : "active";
  }

  #discardHealthProbe(generationId: string, runtime: LiveRuntime): void {
    const probe = this.#healthProbes.get(generationId);
    if (probe?.runtime !== runtime) return;
    this.#healthProbes.delete(generationId);
    probe.controller?.abort();
  }

  #scheduleHealthCheck(): void {
    if (this.#healthTimer) clearTimeout(this.#healthTimer);
    this.#healthTimer = null;
    if (!this.#timer) return;
    let dueAt = Infinity;
    for (const [generationId, runtime] of this.#live) {
      if (!this.#healthProbes.has(generationId) && !isClosedSession(runtime.session)) {
        dueAt = Math.min(dueAt, this.#healthDueAt(runtime));
      }
    }
    if (!Number.isFinite(dueAt)) return;
    this.#healthTimer = runInBackground(() => setTimeout(() => {
      this.#healthTimer = null;
      for (const generationId of this.#live.keys()) this.operationalStatus(generationId);
      this.#scheduleHealthCheck();
    }, Math.max(1, dueAt - this.#now().getTime())));
    this.#healthTimer.unref?.();
  }

  #drainHealthProbes(): void {
    for (const [generationId, probe] of this.#healthProbes) {
      if (this.#activeProbes >= MAX_PARALLEL_PROBES) return;
      if (probe.controller) continue;
      if (this.#live.get(generationId) !== probe.runtime) {
        this.#healthProbes.delete(generationId);
        continue;
      }
      const controller = new AbortController();
      probe.controller = controller;
      this.#activeProbes += 1;
      void runInBackground(() => this.#probe(generationId, probe, controller).finally(() => {
        if (this.#healthProbes.get(generationId) === probe) this.#healthProbes.delete(generationId);
        this.#activeProbes -= 1;
        this.#drainHealthProbes();
        this.#scheduleHealthCheck();
      }));
    }
  }

  async #probe(generationId: string, probe: HealthProbe, controller: AbortController): Promise<void> {
    const runtime = probe.runtime;
    const probeStartedAt = this.#now().getTime();
    let busy = runtime.callsInFlight > 0;
    const timeoutError = new McpClientSessionError({ code: "mcp_request_timeout", operation: "ping" });
    const abortAfter = (deadlineMs: number) => setTimeout(() => controller.abort(timeoutError), deadlineMs);
    let timer = abortAfter(runtime.healthUsesToolList ? MCP_HEALTH_INVENTORY_DEADLINE_MS : MCP_HEALTH_DEADLINE_MS);
    let onAbort!: () => void;
    const cancelled = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(controller.signal.reason);
      controller.signal.addEventListener("abort", onAbort, { once: true });
    });
    let refreshInventory = false;
    try {
      await Promise.race([
        Promise.resolve().then(async () => {
          if (!runtime.healthUsesToolList) {
            try {
              await runtime.session.ping({ signal: controller.signal, timeoutMs: MCP_HEALTH_DEADLINE_MS });
              return;
            } catch (error) {
              if (!(error instanceof McpClientSessionError) || error.code !== "mcp_ping_unsupported") throw error;
              runtime.healthUsesToolList = true;
              clearTimeout(timer);
              timer = abortAfter(MCP_HEALTH_INVENTORY_DEADLINE_MS);
            }
          }
          controller.signal.throwIfAborted();
          const tools = await runtime.session.listTools(controller.signal, { requestTimeoutMs: MCP_HEALTH_DEADLINE_MS });
          controller.signal.throwIfAborted();
          assertInventoryDoesNotExposeCredentials(tools, runtime.redactionValues, runtime.session);
          const hashes = new Map(tools.map((tool) => [tool.name, tool.definitionHash]));
          const changed = [...runtime.toolDefinitionHashes].some(([name, hash]) => hashes.get(name) !== hash);
          if (!runtime.allowUnpublishedTools) {
            // A health response renews liveness only; it never publishes new tools.
            if (changed) throw runtimeStateError("mcp_inventory_changed");
            return;
          }
          // A personal runtime follows its live upstream inventory. A
          // difference goes through the ordinary refresh, never eviction, so
          // accepted runs keep dispatching their unchanged tools.
          refreshInventory = changed || tools.some((tool) =>
            !runtime.toolDefinitionHashes.has(tool.name) && !runtime.disabledToolNames.has(tool.name));
        }),
        cancelled
      ]);
      if (this.#live.get(generationId) !== runtime || this.#healthProbes.get(generationId) !== probe) return;
      if (isClosedSession(runtime.session)) throw runtimeStateError("mcp_session_closed");
      this.#renewLiveness(runtime, this.#now().getTime());
      if (refreshInventory) void this.#refresh(generationId, runtime.fingerprint, true).catch(() => undefined);
    } catch (error) {
      if (this.#live.get(generationId) !== runtime) return;
      const timedOut = error === timeoutError ||
        error instanceof McpClientSessionError && error.code === "mcp_request_timeout";
      if (timedOut && !isClosedSession(runtime.session) && fatalResponseErrorCode(runtime.session) === null) {
        // A call in flight, or one answered since the probe began, proves the
        // server is alive and busy: its slow probe is no strike.
        busy ||= runtime.callsInFlight > 0 || runtime.lastProtocolSuccessAt > probeStartedAt;
        if (!busy) runtime.healthTimeoutStrikes += 1;
        if (runtime.healthTimeoutStrikes < MCP_HEALTH_TIMEOUT_STRIKES) {
          runtime.lastHealthTimeoutAt = this.#now().getTime();
          logEvent("job_attempt", { subsystem: "mcp", generation_id: generationId, stage: "health",
            outcome: busy ? "skipped" : "failed", code: observedFailure(error).code, count: runtime.healthTimeoutStrikes,
            action: "wait" });
          return;
        }
      }
      // Eviction removes live proof immediately; cleanup does not hold a probe slot.
      this.#failed(generationId, "health", error, false, timedOut ? runtime.healthTimeoutStrikes : undefined);
      void this.#evictFailedRuntime(generationId, runtime, stableRuntimeError(error), true).catch(() => undefined);
    } finally {
      clearTimeout(timer);
      controller.signal.removeEventListener("abort", onAbort);
    }
  }

  async ensureAcceptedGeneration(generationId: string): Promise<boolean> {
    const live = this.#live.get(generationId);
    if (live) {
      if (!isClosedSession(live.session)) return true;
      await this.#evictFailedRuntime(generationId, live, closedSessionErrorCode(live.session));
      return false;
    }
    const starting = this.#starts.get(generationId);
    if (starting) {
      await starting.promise;
      const started = this.#live.get(generationId);
      if (started) {
        if (!isClosedSession(started.session)) return true;
        await this.#evictFailedRuntime(
          generationId,
          started,
          closedSessionErrorCode(started.session)
        );
        return false;
      }
    }
    const launch = await this.#repository.loadAcceptedGeneration(generationId, this.#now());
    if (!launch) return false;
    await this.#start(launch);
    const restored = this.#live.get(generationId);
    return restored?.fingerprint === launch.fingerprint && !isClosedSession(restored.session);
  }

  async #drainKicks(): Promise<void> {
    try {
      while (this.#pendingAll || this.#pendingUsers.size) {
        const all = this.#pendingAll;
        const users = all ? [] : [...this.#pendingUsers];
        this.#pendingAll = false;
        this.#pendingUsers.clear();
        if (all) {
          await this.#reconcileScope(undefined);
        } else {
          for (const userId of users) await this.#reconcileScope(userId);
        }
      }
      reportSubsystemHealthy("mcp", "reconcile");
    } catch (error) {
      reportSubsystemFailure({ error, subsystem: "mcp", stage: "reconcile", code: observedFailure(error).code,
        prisma_code: databaseFailureCode(error), action: "retry" });
      throw error;
    }
  }

  async #reconcileScope(userId?: string): Promise<void> {
    const now = this.#now();
    const personal = await this.#repository.synchronizeDesired({
      now,
      ...(userId ? { userId } : {})
    });
    await this.#reconcileLaunches(personal);
    await this.#requestDrain();
    for (const generationId of this.#live.keys()) this.operationalStatus(generationId);
  }

  async #reconcileLaunches(launches: McpRuntimeGenerationLaunch[], signal?: AbortSignal): Promise<void> {
    await mapLimit(launches, MAX_PARALLEL_STARTS, async (launch) => {
      signal?.throwIfAborted();
      const live = this.#live.get(launch.generationId);
      if (live && isClosedSession(live.session)) {
        await this.#evictFailedRuntime(
          launch.generationId,
          live,
          closedSessionErrorCode(live.session)
        );
        return;
      }
      if (live?.fingerprint === launch.fingerprint) {
        if (launch.inventoryRefreshRequired) {
          await this.#refresh(launch.generationId, launch.fingerprint);
        }
        return;
      }
      if (live) {
        this.#live.delete(launch.generationId);
        this.#discardHealthProbe(launch.generationId, live);
        await this.#close(launch.generationId, () => live.session.close());
      }
      signal?.throwIfAborted();
      await this.#start(launch, signal);
    });
  }

  #start(launch: McpRuntimeGenerationLaunch, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const active = this.#starts.get(launch.generationId);
    if (active) {
      return active.fingerprint === launch.fingerprint
        ? this.#waitForStart(active, signal)
        : this.#waitForStart(active, signal).then(() => this.#start(launch, signal));
    }
    const starting: StartingRuntime = {
      controller: new AbortController(),
      fingerprint: launch.fingerprint,
      persistent: false,
      promise: Promise.resolve(),
      waiters: 0
    };
    starting.promise = runInBackground(() => this.#performStart(launch, starting.controller.signal).finally(() => {
      if (this.#starts.get(launch.generationId) === starting) {
        this.#starts.delete(launch.generationId);
      }
    }));
    this.#starts.set(launch.generationId, starting);
    return this.#waitForStart(starting, signal);
  }

  #waitForStart(starting: StartingRuntime, signal?: AbortSignal): Promise<void> {
    if (!signal) {
      starting.persistent = true;
      return starting.promise;
    }
    starting.waiters += 1;
    return new Promise<void>((resolve, reject) => {
      let finished = false;
      const finish = (error?: unknown) => {
        if (finished) return;
        finished = true;
        signal.removeEventListener("abort", abort);
        starting.waiters -= 1;
        if (signal.aborted && !starting.persistent && starting.waiters === 0) starting.controller.abort();
        if (error) reject(error); else resolve();
      };
      const abort = () => finish(signal.reason ?? runtimeStateError("mcp_request_cancelled"));
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
      starting.promise.then(() => finish(), (error) => finish(error));
    });
  }

  async #performStart(launch: McpRuntimeGenerationLaunch, signal: AbortSignal): Promise<void> {
    const { publishedTools, ...runtimeLaunch } = launch;
    const live = this.#live.get(launch.generationId);
    if (live && isClosedSession(live.session)) {
      await this.#evictFailedRuntime(
        launch.generationId,
        live,
        closedSessionErrorCode(live.session)
      );
      return;
    }
    if (live?.fingerprint === launch.fingerprint) return;
    if (live) {
      this.#live.delete(launch.generationId);
      this.#discardHealthProbe(launch.generationId, live);
      await this.#close(launch.generationId, () => live.session.close());
    }
    const now = this.#now();
    if (launch.retryAt && launch.retryAt > now) return;
    if (!(await this.#write(launch.generationId, "claim", () => this.#repository.markStarting({
      fingerprint: launch.fingerprint,
      generationId: launch.generationId,
      now
    })))) return;

    const started = performance.now();
    logEvent("job_attempt", { subsystem: "mcp", generation_id: launch.generationId, stage: "initialize", outcome: "started" });
    let session: McpRuntimeSession | null = null;
    try {
      signal.throwIfAborted();
      session = await this.#sessions.create({
        ...runtimeLaunch,
        signal,
        onToolsChanged: () => {
          void this.#refresh(launch.generationId, launch.fingerprint, true);
        }
      });
      signal.throwIfAborted();
      const tools = await session.listTools(signal);
      signal.throwIfAborted();
      const protocolSuccessAt = this.#now().getTime();
      if (isClosedSession(session)) throw runtimeStateError("mcp_session_closed");
      assertInventoryDoesNotExposeCredentials(tools, launch.redactionValues, session);
      const disabledToolNames = new Set(launch.disabledToolNames ?? []);
      const effective = effectiveRuntimeTools(tools, publishedTools, disabledToolNames, launch.personalRuntime === true);
      const accepted = await this.#write(launch.generationId, "complete", () => this.#repository.markReady({
        fingerprint: launch.fingerprint,
        generationId: launch.generationId,
        inventory: { exclusions: effective.exclusions, tools: effective.tools, version: 1 },
        ...(launch.personalRuntime ? { discoveredInventory: discoveredInventory(tools) } : {}),
        now: this.#now()
      }));
      signal.throwIfAborted();
      if (!accepted) {
        await this.#close(launch.generationId, () => session!.close());
        return;
      }
      if (isClosedSession(session)) throw runtimeStateError("mcp_session_closed");
      this.#live.set(launch.generationId, {
        allowUnpublishedTools: launch.personalRuntime === true,
        callsInFlight: 0,
        healthTimeoutStrikes: 0,
        healthUsesToolList: false,
        toolDefinitionHashes: new Map(effective.tools.map((tool) => [tool.name, tool.definitionHash])),
        disabledToolNames,
        enabledToolNames: new Set(effective.tools.map((tool) => tool.name)),
        evictionErrorCode: null,
        fingerprint: launch.fingerprint,
        lastHealthTimeoutAt: null,
        lastProtocolSuccessAt: protocolSuccessAt,
        publishedTools,
        redactionValues: [...launch.redactionValues],
        repositoryStateWrite: null,
        session
      });
      this.#scheduleHealthCheck();
      logEvent("job_attempt", { subsystem: "mcp", generation_id: launch.generationId, stage: "initialize", outcome: "completed", duration_ms: performance.now() - started });
      reportSubsystemHealthy("mcp", "process", launch.generationId);
    } catch (error) {
      this.#failed(launch.generationId, "initialize", error, signal.aborted);
      const errorCode = session
        ? fatalResponseErrorCode(session) ?? stableRuntimeError(error)
        : stableRuntimeError(error);
      if (session) await this.#close(launch.generationId, () => session!.close());
      await this.#markFailed({
        errorCode,
        fingerprint: launch.fingerprint,
        generationId: launch.generationId,
        now: this.#now()
      });
    }
  }

  #refresh(generationId: string, fingerprint: string, rerunIfActive = false): Promise<void> {
    const active = this.#refreshes.get(generationId);
    if (active) {
      if (active.fingerprint === fingerprint && rerunIfActive) active.rerun = true;
      return active.fingerprint === fingerprint
        ? active.promise
        : active.promise.then(() => this.#refresh(generationId, fingerprint, rerunIfActive));
    }

    const refresh: RefreshRuntime = {
      fingerprint,
      promise: Promise.resolve(),
      rerun: false
    };
    refresh.promise = runInBackground(() => (async () => {
      do {
        refresh.rerun = false;
        if (!(await this.#performRefresh(generationId, fingerprint))) {
          refresh.rerun = false;
        }
      } while (refresh.rerun);
    })().finally(() => {
      if (this.#refreshes.get(generationId) === refresh) {
        this.#refreshes.delete(generationId);
      }
    }));
    this.#refreshes.set(generationId, refresh);
    return refresh.promise;
  }

  async #performRefresh(generationId: string, fingerprint: string): Promise<boolean> {
    const live = this.#live.get(generationId);
    if (!live || live.fingerprint !== fingerprint) return false;
    if (isClosedSession(live.session)) {
      await this.#evictFailedRuntime(
        generationId,
        live,
        closedSessionErrorCode(live.session)
      );
      return false;
    }
    logEvent("job_attempt", { subsystem: "mcp", generation_id: generationId, stage: "refresh", outcome: "started" });
    try {
      // The generation stays ready while its inventory is re-read, so plan
      // rechecks of accepted runs keep dispatching on it. markReady's guard
      // decides whether the generation is still wanted.
      const tools = await live.session.listTools();
      const protocolSuccessAt = this.#now().getTime();
      if (isClosedSession(live.session)) throw runtimeStateError("mcp_session_closed");
      assertInventoryDoesNotExposeCredentials(tools, live.redactionValues, live.session);
      const effective = effectiveRuntimeTools(tools, live.publishedTools, live.disabledToolNames, live.allowUnpublishedTools);
      if (this.#live.get(generationId) !== live) return false;
      const readinessWrite = this.#write(generationId, "complete", () => this.#repository.markReady({
        fingerprint,
        generationId,
        inventory: { exclusions: effective.exclusions, tools: effective.tools, version: 1 },
        ...(live.allowUnpublishedTools ? { discoveredInventory: discoveredInventory(tools) } : {}),
        now: this.#now()
      }));
      live.repositoryStateWrite = readinessWrite;
      let accepted: boolean;
      try {
        accepted = await readinessWrite;
      } finally {
        if (live.repositoryStateWrite === readinessWrite) live.repositoryStateWrite = null;
      }
      if (!accepted) {
        if (this.#live.get(generationId) === live) this.#live.delete(generationId);
        await this.#close(generationId, () => live.session.close());
        return false;
      }
      if (this.#live.get(generationId) !== live) {
        if (live.evictionErrorCode !== null) return false;
        await this.#markFailed({
          errorCode: "mcp_session_closed",
          fingerprint,
          generationId,
          now: this.#now()
        });
        return false;
      }
      if (isClosedSession(live.session)) throw runtimeStateError("mcp_session_closed");
      live.enabledToolNames = new Set(effective.tools.map((tool) => tool.name));
      live.toolDefinitionHashes = new Map(effective.tools.map((tool) => [tool.name, tool.definitionHash]));
      this.#renewLiveness(live, protocolSuccessAt);
      this.#scheduleHealthCheck();
      logEvent("job_attempt", { subsystem: "mcp", generation_id: generationId, stage: "refresh", outcome: "completed" });
      reportSubsystemHealthy("mcp", "process", generationId);
      return true;
    } catch (error) {
      if (live.evictionErrorCode !== null) return false;
      this.#failed(generationId, "refresh", error);
      const fatalErrorCode = fatalResponseErrorCode(live.session);
      const errorCode = fatalErrorCode ?? stableRuntimeError(error);
      if (this.#live.get(generationId) === live) {
        await this.#evictFailedRuntime(
          generationId,
          live,
          errorCode,
          true
        );
        return false;
      }
      await this.#close(generationId, () => live.session.close());
      await this.#markFailed({
        errorCode,
        fingerprint,
        generationId,
        now: this.#now()
      });
      return false;
    }
  }

  /**
   * Runs housekeeping at most once at a time. A request while a drain runs
   * shares one follow-up drain that starts after it, so no request is lost.
   * The returned promise settles when a drain started after this request
   * finishes and never rejects: failures are reported here.
   */
  #requestDrain(): Promise<void> {
    if (this.#stopped) return Promise.resolve();
    if (this.#drainQueued) return this.#drainQueued;
    if (!this.#drainActive) return this.#startDrain();
    const queued = this.#drainActive.then(() => {
      this.#drainQueued = null;
      return this.#stopped ? undefined : this.#startDrain();
    });
    this.#drainQueued = queued;
    return queued;
  }

  #startDrain(): Promise<void> {
    const run: Promise<void> = Promise.resolve().then(() => this.#drainUnused()).then(
      () => reportSubsystemHealthy("mcp", "drain"),
      (error: unknown) => reportSubsystemFailure({ subsystem: "mcp", stage: "drain", code: observedFailure(error).code,
        prisma_code: databaseFailureCode(error), action: "retry" })
    ).finally(() => {
      if (this.#drainActive === run) this.#drainActive = null;
    });
    this.#drainActive = run;
    return run;
  }

  #drainUnused(): Promise<void> {
    return runInBackground(async () => {
      for (const generationId of await this.#repository.listDrainedGenerationIds()) {
        const live = this.#live.get(generationId);
        if (!await this.#write(generationId, "cleanup", () => this.#repository.deleteDrainedGeneration(generationId))) continue;
        if (!live) continue;
        this.#live.delete(generationId);
        this.#discardHealthProbe(generationId, live);
        await this.#close(generationId, () => live.session.close());
      }
      await this.#repository.finalizeDeletedServers();
    });
  }
}
