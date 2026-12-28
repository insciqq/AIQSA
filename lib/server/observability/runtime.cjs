"use strict";

const { AsyncLocalStorage } = require("node:async_hooks");
const { randomBytes } = require("node:crypto");
const fs = require("node:fs");
const { version } = require("../../../package.json");
const { describeError } = require("./errorSite.cjs");
const { FAILURE_SYSCALLS, describeFailureFacts } = require("./failureFacts.cjs");

const RUNTIME_KEY = Symbol.for("aiqsa.observability.v1");
const MAX_RECORD_BYTES = 4096;
const MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_DROPPED = 2147483647;
const MAX_ROUTE_TEMPLATES = 8192;
const MAX_SYSTEM_FAILURES = 256;
const SYSTEM_FAILURE_INTERVAL_MS = 30_000;
// The closed values of the named string unions in events.ts, keyed by the
// type's name; runtime.test.ts checks that each equals its type.
const ENUMERATIONS = Object.freeze({
  ProcessRole: ["app", "memory_coordinator", "workspace_runner", "maintenance", "bootstrap", "storage_relay"],
  Subsystem: ["attachments", "pdf", "memory", "mcp", "workspace", "run_recovery", "chat_title", "memory_search", "database", "object_storage", "email", "admin", "configuration", "scheduled_tasks", "push", "usage_alerts", "telemetry", "dictation", "connect", "telegram", "discord", "background"],
  SubsystemState: ["disabled", "starting", "unknown", "ready", "failed"],
  LifecycleStage: ["startup", "discover", "reconcile", "claim", "drain", "preflight", "prepare", "process", "parse", "chunk", "embed", "validate", "publish", "progress", "retry", "complete", "fail", "release", "settle", "refresh", "probe", "evict", "initialize", "quiesce", "resume", "collect", "seal", "export", "restore", "recovery", "continuation", "cleanup", "projection", "integrity", "rebuild", "dispatch", "shutdown", "read", "write", "delete", "multipart_start", "multipart_complete", "multipart_abort", "multipart_sign", "health", "heartbeat"],
  LifecycleOutcome: ["started", "completed", "failed", "degraded", "cancelled", "stale", "waiting", "skipped", "lost_lease", "blocked"],
  LifecycleAction: ["none", "retry", "stop", "complete", "fail", "degrade", "release", "skip", "wait"],
  DatabaseFailureKind: ["transaction_expired", "transaction_start_timeout", "lock_timeout", "statement_timeout", "serialization_conflict", "deadlock"],
  TransportFailureCategory: ["dns", "connect", "tls", "timeout", "reset", "network_unreachable", "forbidden_address", "upload_source",
    "invalid_response", "unknown"],
  SignInTelemetryMethod: ["password", "token", "oauth", "oidc", "saml", "ldap", "trusted_header"],
  SignInStep: ["start", "credentials", "second_factor", "callback"],
  SignInOutcome: ["succeeded", "failed", "refused"],
  ToolKind: ["search", "mcp", "workspace", "vision"],
  ToolCallKind: ["search", "mcp", "workspace", "vision", "fetch_url", "artifact", "image_generation", "skill", "scheduled_task", "session_status", "workspace_image", "memory", "monitoring", "computer", "other"],
  ToolObservationStoreStep: ["outcome_record", "measure", "preview", "projection_limit", "admission", "begin_write", "source_authority",
    "object_put", "read_back", "finish_write", "unretained_close", "search_receipt", "callback"],
  ToolObservationFailureClass: ["database", "storage", "limit", "abort", "authority", "conflict", "invalid", "unknown"],
  ToolObservationAgentKind: ["main", "foreground_subagent", "background_subagent"],
  NestedAbortSource: ["parent_signal", "tool_deadline", "search_deadline", "provider_deadline", "mcp_deadline", "workspace_deadline", "unknown"],
  OperationOutcome: ["started", "completed", "failed", "cancelled"],
  PreparationOutcome: ["started", "completed", "failed", "cancelled", "degraded"],
  Reason: ["unknown", "cancelled", "deadline", "network", "http", "safety_limit", "policy", "invalid_response"],
  DbTransactionSubsystem: ["workspace", "runs"],
  DbTransactionOperation: ["export_claim", "export_recovery_claim", "export_reserve", "export_seal",
    "export_pending", "export_complete", "export_failed", "export_renew", "export_prepare_output", "export_settle_output",
    "run_complete", "run_fail", "run_cancel", "usage_settlement"],
  PushTransportFailureCategory: ["dns", "connect", "tls", "timeout", "reset", "network_unreachable", "unknown"],
  PushServiceClass: ["fcm", "mozilla", "apple", "other"],
  UploadRefusalOperation: ["upload", "session_config", "session_create", "session_status", "session_cancel", "session_part", "session_complete"],
  UploadRefusalStage: ["origin", "auth", "capacity", "body", "declaration", "workspace", "content", "pdf"],
  UploadSizeClass: ["empty", "to_1mb", "to_10mb", "to_25mb", "to_64mb", "to_512mb", "over_512mb"],
  UploadMimeFamily: ["application", "audio", "font", "image", "message", "model", "multipart", "text", "video", "none", "other"],
  // Why a Workspace tool call failed where its code cannot say: the guest
  // operation as the pinned MCP reported it, the runner's channel to that MCP,
  // or the sandbox's or MCP's state.
  WorkspaceFailureCause: ["guest_filesystem_failed", "guest_process_failed", "guest_operation_failed", "guest_exec_failed", "guest_path_denied", "guest_operation_refused",
    "guest_other", "guest_unparsed", "transport_timeout", "transport_closed", "transport_output_limit", "transport_invalid_request",
    "transport_other", "state_sandbox_unavailable", "state_mcp_unavailable"],
  DiscordRestRouteName: ["get_current_user", "get_current_application", "list_current_user_guilds", "list_guild_channels",
    "get_guild_member", "get_gateway_bot", "list_channel_messages", "get_channel_message", "create_message", "edit_message",
    "delete_message", "start_thread_from_message", "trigger_typing", "add_own_reaction", "remove_own_reaction", "get_channel", "archive_thread"],
  DiscordIntakeReason: ["bot_author", "webhook", "system_type", "edit", "other_guild", "channel_rule", "channel_permissions",
    "dm_disabled", "not_member", "stale", "disabled", "duplicate"]
});
const roles = new Set(ENUMERATIONS.ProcessRole);
const methods = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "CONNECT", "TRACE", "unknown"];
const ownValue = (object, key) => {
  if (!object || typeof object !== "object") return undefined;
  return Object.getOwnPropertyDescriptor(object, key)?.value;
};
const enumeration = (...values) => (value) => values.includes(value) ? value : undefined;
const integer = (min, max) => (value) => typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max ? value : undefined;
const duration = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER ? Math.round(value) : undefined;
const bool = (value) => typeof value === "boolean" ? value : undefined;
const identifier = (value) => typeof value === "string" && value.length <= 128 && /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(value) ? value : undefined;
const traceId = (value) => typeof value === "string" && /^[0-9a-f]{32}$/.test(value) && value !== "0".repeat(32) ? value : undefined;
const routeTemplate = (value) => typeof value === "string" && getRuntime().routes.has(value) ? value : undefined;
const routeFields = {
  method: enumeration(...methods), routePath: routeTemplate,
  route_source: enumeration("manifest", "next_error", "unknown")
};
const databaseConstraints = require("./databaseConstraints.json");
const toolNames = require("./toolNames.json");
const toolIdentity = (value) => typeof value === "string" &&
  (value === "other" || Object.hasOwn(toolNames, value) || /^mcp_[0-9a-f]{32}$/u.test(value)) ? value : undefined;
const safeCodes = new Set(require("./failureCodes.json"));
// The content-free projection of a caught error (see errorSite.cjs); callers
// pass the error itself as `error` to events that opt in with `errors: true`.
const errorProjection = {
  error_class: (value) => typeof value === "string" && /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/.test(value) ? value : undefined,
  error_site: (value) => typeof value === "string" && value.length <= 160 && /^[A-Za-z0-9_.()[\]@+-]+(?:\/[A-Za-z0-9_.()[\]@+-]+)*:\d{1,9}(?::\d{1,9})?$/.test(value) ? value : undefined,
  error_fingerprint: (value) => typeof value === "string" && /^[0-9a-f]{12}$/.test(value) ? value : undefined
};
// Each sign-in outcome code with the level of a step that ends on it; any
// other value becomes `sign_in_failed`, an unexpected failure.
const signInCodeLevels = require("./signInCodes.json");
const signInCode = (value) => value === undefined ? undefined : typeof value === "string" && Object.hasOwn(signInCodeLevels, value) ? value : "sign_in_failed";
const reason = enumeration(...ENUMERATIONS.Reason);
const toolReason = enumeration(...ENUMERATIONS.Reason, ...ENUMERATIONS.WorkspaceFailureCause);
// The official Workspace tools (domain/workspace.ts WORKSPACE_MCP_TOOL_ALLOWLIST).
const workspaceOperation = enumeration("sandbox_shell", "sandbox_exec", "sandbox_exec_start", "sandbox_exec_poll",
  "sandbox_exec_write_stdin", "sandbox_exec_signal", "sandbox_exec_close", "sandbox_fs_read", "sandbox_fs_write", "sandbox_fs_list",
  "sandbox_fs_mkdir", "sandbox_fs_copy", "sandbox_fs_remove", "sandbox_fs_rename", "sandbox_fs_stat", "sandbox_fs_exists");
const safeCode = (value) => safeCodes.has(value) ? value : value === undefined ? undefined : "unknown";
// The provider's own error identity reduced to a reviewed vocabulary (see
// providers/providerErrorCode.ts); any other string is `other`, never itself.
const providerErrorCodes = new Set(require("./providerErrorCodes.json"));
const providerErrorCode = (value) => typeof value === "string" ? providerErrorCodes.has(value) ? value : "other" : undefined;
// The parameter a provider named as rejected (providers/providerErrorCode.ts): a field path, else `other`, never the value.
const providerErrorParam = (value) => value === undefined || value === null ? undefined
  : typeof value === "string" && /^[A-Za-z0-9_.[\]]{1,128}$/.test(value) ? value : "other";
const operationOutcome = enumeration(...ENUMERATIONS.OperationOutcome);
const providerIdentity = {
  providerFamily: enumeration("anthropic", "deepseek", "gemini", "openai", "openai_compatible", "openrouter", "fake"),
  adapterKind: enumeration("anthropic_messages", "deepseek_responses_native", "gemini_interactions_native", "openai_chat_completions_compatible", "openai_responses_compatible", "openai_responses_native", "openai_embeddings_compatible", "openrouter_chat_completions", "openrouter_rerank", "openrouter_decisions", "openai_images_native", "openai_images_compatible", "gemini_images_native", "openrouter_images", "fake"),
  connectionId: identifier, providerModelId: identifier
};
const providerStage = enumeration("answer", "compaction", "search", "structured_output", "cancel", "refresh", "retrieve", "embedding", "rerank", "decisions", "image", "transcription");
const providerFields = {
  ...providerIdentity, stage: providerStage,
  outcome: operationOutcome, duration_ms: duration, attempt: integer(1, 1000),
  action: enumeration("none", "retry", "stop"), httpStatus: integer(100, 599), code: safeCode, reason,
  timeout_ms: duration, delay_ms: duration, abort_source: enumeration("provider_deadline", "parent_signal", "unknown"),
  cause: enumeration("max_output_tokens", "content_filter"),
  provider_status: enumeration("completed", "failed", "cancelled", "incomplete", "queued", "in_progress", "retrying", "unknown"),
  stream_drop: enumeration("truncated", "error_event", "response_failed", "reset", "inconsistent"),
  provider_error_code: providerErrorCode, provider_error_param: providerErrorParam,
  last_byte_ms: duration, last_event_ms: duration, response_started: bool,
  // An empty completed round's summary (providers/emptyAnswer.ts): adapter step kinds only, never their content.
  step_types: (value) => typeof value === "string" && /^(?:none|(?:thought|model_output|function_call|google_search_call|google_search_result|other)(?:\+(?:thought|model_output|function_call|google_search_call|google_search_result|other)){0,5})$/.test(value) ? value : undefined,
  step_count: integer(0, 10_000), hidden_text: bool
};
const operationLevel = (fields) => fields.outcome === "failed" ? fields.action === "retry" ? "warn" : "error" : "info";
const preparationOutcome = enumeration(...ENUMERATIONS.PreparationOutcome);
const preparationLevel = (fields) => fields.outcome === "degraded" ? "warn" : operationLevel(fields);
const prismaCode = (value) => typeof value === "string" && /^P\d{4}$/.test(value) ? value : value === undefined ? undefined : "unknown";
// A closed database failure kind (see databaseCause.cjs); never message text.
const dbFailure = enumeration(...ENUMERATIONS.DatabaseFailureKind);
// The content-free facts of the caught error's cause chain (see
// failureFacts.cjs). They fill only what the event did not state itself.
const failureFacts = {
  prisma_code: (value) => typeof value === "string" && /^P\d{4}$/.test(value) ? value : undefined,
  sqlstate: (value) => typeof value === "string" && /^[0-9A-Z]{5}$/.test(value) ? value : undefined,
  db_failure: dbFailure,
  db_constraint: (value) => typeof value === "string" && (value === "other" || Object.hasOwn(databaseConstraints, value)) ? value : undefined,
  tx_timeout_ms: integer(0, 1_000_000_000), tx_elapsed_ms: integer(0, 1_000_000_000),
  sys_code: (value) => typeof value === "string" && /^(?:E[A-Z0-9_]{2,31}|UND_ERR_[A-Z0-9_]{1,24})$/.test(value) ? value : undefined,
  syscall: enumeration(...FAILURE_SYSCALLS),
  cause_class: errorProjection.error_class, cause_site: errorProjection.error_site
};
const subsystem = enumeration(...ENUMERATIONS.Subsystem);
const subsystemState = enumeration(...ENUMERATIONS.SubsystemState);
const lifecycleStage = enumeration(...ENUMERATIONS.LifecycleStage);
const lifecycleAction = enumeration(...ENUMERATIONS.LifecycleAction);
const lifecycleOutcome = enumeration(...ENUMERATIONS.LifecycleOutcome);
const timestamp = (value) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value)) ? value : undefined;
const lifecycleFields = {
  work_stage: lifecycleStage,
  subsystem, stage: lifecycleStage, outcome: lifecycleOutcome, job_id: identifier, run_id: identifier, generation_id: identifier,
  attempt: integer(1, MAX_DROPPED), duration_ms: duration, lock_wait_ms: duration, code: safeCode, prisma_code: prismaCode,
  db_failure: dbFailure, httpStatus: integer(100, 599), action: lifecycleAction, delay_ms: duration, retry_at: timestamp,
  category: enumeration(...ENUMERATIONS.TransportFailureCategory),
  count: integer(0, MAX_DROPPED), repeat_count: integer(0, MAX_DROPPED),
  claimed_count: integer(0, MAX_DROPPED), failed_count: integer(0, MAX_DROPPED),
  completed_count: integer(0, MAX_DROPPED), pending_count: integer(0, MAX_DROPPED)
};
const lifecycleLevel = (fields) => fields.outcome === "failed" || fields.outcome === "blocked"
  ? ["retry", "degrade", "wait"].includes(fields.action) ? "warn" : "error"
  : fields.outcome === "degraded" ? "warn" : "info";
// A model's command that ran and exited non-zero: the tool worked and the
// model reads the exit status, so the failed result is not an AIQSA error.
// One that reached the Workspace time limit is an expected outcome of the
// command the model chose: it warns, and the timeout rules judge its rate.
const toolExecutionLevel = (fields) => fields.outcome !== "failed" ? lifecycleLevel(fields)
  : fields.code === "workspace_command_failed" ? "info" : fields.code === "workspace_tool_timeout" ? "warn"
    : ["mcp", "workspace"].includes(fields.tool_kind) && ["request", "result"].includes(fields.stage) ? "warn" : lifecycleLevel(fields);
// A tool result over its byte limit delivered cut to it: sizes only.
const resultTruncationFields = { truncated: bool, original_bytes: integer(0, Number.MAX_SAFE_INTEGER), delivered_bytes: integer(0, Number.MAX_SAFE_INTEGER) };
// A correctable refusal of the model's image request, or a stop, is not a
// failure of image generation.
const imageExecutionLevel = (fields) => fields.outcome === "refused" || fields.outcome === "cancelled" ? "warn" : "error";
const toolKind = enumeration(...ENUMERATIONS.ToolKind);
// Where saving a tool result failed, its closed class and the producing agent (events.ts `ToolObservationStoreStep`).
const toolObservationStoreFields = {
  step: enumeration(...ENUMERATIONS.ToolObservationStoreStep),
  failure_class: enumeration(...ENUMERATIONS.ToolObservationFailureClass),
  agent_kind: enumeration(...ENUMERATIONS.ToolObservationAgentKind)
};
const toolCallKind = enumeration(...ENUMERATIONS.ToolCallKind);
// Interactive transactions on the hot paths, timed by transactionTiming.ts:
// how long each held its rows and how long it waited in lock statements.
// Foreground request transactions run under Prisma's default interactive
// budget; a tracked transaction holding rows longer than that makes a request
// queued behind it fail, so it is an error (an incident). Beyond the slow
// bound it warns; a shorter one logs nothing.
const DB_TRANSACTION_FOREGROUND_BUDGET_MS = 5_000;
const DB_TRANSACTION_SLOW_MS = 2_000;
const dbTransactionLevel = (fields) => fields.duration_ms > DB_TRANSACTION_FOREGROUND_BUDGET_MS ? "error"
  : fields.duration_ms > DB_TRANSACTION_SLOW_MS ? "warn" : "info";
const toolOperationFields = {
  engine_index: integer(1, MAX_DROPPED), operation_index: integer(1, 8),
  operation_stage: enumeration("retrieval", "embedding", "rerank", "relevance", "draft", "selector", "auditor", "supplement", "compose", "verify")
};
// Discord Connect (PRD D-30): Discord ids are decimal snowflake strings (an
// operator decision to log them), AIQSA ids are identifiers; never names,
// message text, URLs or tokens.
const snowflake = (value) => typeof value === "string" && /^[0-9]{1,20}$/.test(value) ? value : undefined;
const discordIds = {
  guild_id: snowflake, channel_id: snowflake, thread_id: snowflake, message_id: snowflake, author_id: snowflake,
  run_id: identifier, chat_id: identifier, test: bool
};
const discordRoute = enumeration(...ENUMERATIONS.DiscordRestRouteName);
const discordIntakeReason = enumeration(...ENUMERATIONS.DiscordIntakeReason);

// This is the runtime allowlist. Only event-specific fields are ever read, and
// getters, toJSON, arbitrary errors, and request/provider objects are not invoked.
const catalog = Object.freeze({
  "http.request_completed": {
    fields: { ...routeFields, status: integer(100, 599), duration_ms: duration, headers_ms: duration, stream: bool, outcome: enumeration("completed", "closed") },
    // A client closing a read (navigating away from a chat) is routine; a
    // closed mutation may leave its outcome unknown to the client.
    level: (fields) => fields.status >= 500 ? "error" : fields.status >= 400 ? "warn"
      : fields.outcome === "closed" && fields.stream !== true && fields.method !== "GET" && fields.method !== "HEAD" ? "warn" : "info"
  },
  "http.request_failed": { errors: true,
    fields: { ...routeFields, stage: enumeration("listener", "next_request"), error_category: enumeration("unexpected"), prisma_code: prismaCode, db_failure: dbFailure }, level: "error"
  },
  "http.route_resolver_unavailable": {
    fields: { reason: enumeration("missing", "invalid", "unsupported") }, level: "warn"
  },
  // A browser crash reported by a signed-in page: a closed kind and error name,
  // the browser's own booleans and the build manifest's template only, never
  // the raw path, message or stack.
  "client.error": {
    fields: { kind: enumeration("render", "error", "unhandled_rejection", "chunk_load"), routePath: routeTemplate, route_source: enumeration("manifest", "unknown"),
      error_name: enumeration("Error", "TypeError", "NotFoundError", "HierarchyRequestError", "other"), dom_conflict: bool, page_translated: bool },
    level: "warn"
  },
  // How one step of a sign-in attempt ended: closed enumerations, a closed code
  // and the duration, never an address, name, subject, group, token or IdP
  // response. A user's own failure or a refusal warns; an IdP, configuration
  // or unexpected failure is an error, with the caught error's projection.
  "sign_in": { errors: true,
    fields: {
      sign_in_method: enumeration(...ENUMERATIONS.SignInTelemetryMethod),
      step: enumeration(...ENUMERATIONS.SignInStep),
      outcome: enumeration(...ENUMERATIONS.SignInOutcome), code: signInCode, duration_ms: duration
    },
    level: (fields) => fields.outcome === "succeeded" ? "info" : signInCodeLevels[fields.code ?? "sign_in_failed"] === "error" ? "error" : "warn"
  },
  "process.failure": { errors: true,
    fields: {
      stage: enumeration("startup", "uncaught_exception", "unhandled_rejection"),
      outcome: enumeration("terminated", "framework_managed"),
      code: enumeration("unexpected", "runtime_peer_bridge_multiple_servers", "runtime_peer_bridge_listener_missing", "runtime_peer_bridge_not_installed")
    }, level: (fields) => fields.outcome === "terminated" ? "fatal" : "error"
  },
  "process.started": {
    fields: {
      node_version: (value) => typeof value === "string" && /^v\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(value) ? value : undefined,
      attachments: subsystemState,
      mcp: subsystemState, workspace: subsystemState, email: subsystemState
    }, level: "info"
  },
  "subsystem.recovered": { fields: { subsystem, stage: lifecycleStage, duration_ms: duration, repeat_count: integer(0, MAX_DROPPED) }, level: "info" },
  "readiness.changed": { fields: { state: enumeration("ready", "not_ready"), code: safeCode, issue_count: integer(0, 64) }, level: (fields) => fields.state === "not_ready" ? "warn" : "info" },
  "logging.dropped_records": { fields: { count: integer(1, MAX_DROPPED) }, level: "warn" },
  "run_accepted": { fields: { run_id: identifier, kind: enumeration("send", "regenerate"), preparation: enumeration("ready", "pdf"),
    workspace_requested: bool, workspace_reason: enumeration("connector", "installation_disabled", "model_no_tools", "user_declined", "unknown") }, level: "info" },
  "run_preparation": { errors: true, fields: { run_id: identifier, stage: enumeration("preparing"), outcome: preparationOutcome, duration_ms: duration, code: safeCode }, level: preparationLevel },
  "run_execution": { errors: true, fields: { run_id: identifier, stage: enumeration("dispatch", "execution", "completion", "first_output"), outcome: operationOutcome, duration_ms: duration, after: enumeration("dispatch", "tools"), code: safeCode, provider_code: safeCode, reason, abort_source: enumeration("stop", "workspace_deadline", "provider_deadline", "unknown"), timeout_ms: duration, prisma_code: prismaCode, db_failure: dbFailure, ...providerIdentity, httpStatus: integer(100, 599), provider_error_code: providerErrorCode, provider_error_param: providerErrorParam }, level: operationLevel },
  "run_persistence": { fields: { run_id: identifier, stage: enumeration("complete", "fail", "cancel", "preparation"), outcome: enumeration("confirmed", "not_applied", "unconfirmed"), prisma_code: prismaCode, db_failure: dbFailure, duration_ms: duration, lock_wait_ms: duration }, level: (fields) => fields.outcome === "unconfirmed" ? "error" : "info" },
  // One slow tracked transaction: which one, how long it held its rows and how
  // much of that it waited in lock statements. Never its rows or their ids.
  "db_transaction": {
    fields: {
      subsystem: enumeration(...ENUMERATIONS.DbTransactionSubsystem),
      operation: enumeration(...ENUMERATIONS.DbTransactionOperation),
      duration_ms: duration, lock_wait_ms: duration,
      outcome: enumeration("committed", "rolled_back"), db_failure: dbFailure
    }, level: dbTransactionLevel
  },
  "run_stop_requested": { fields: {}, level: "info" },
  "run_stop_admission": { fields: { run_id: identifier, outcome: enumeration("accepted", "not_found", "not_cancelable", "unauthorized", "failed"), prisma_code: prismaCode }, level: operationLevel },
  "run_http_failed": { errors: true, fields: { cause: safeCode, httpStatus: integer(100, 599), stage: enumeration("send", "regenerate", "cancel"), code: safeCode, reason, prisma_code: prismaCode }, level: "error" },
  "run_abort_delivery": { fields: { run_id: identifier, outcome: enumeration("delivered", "already_aborted", "not_running"), abort_source: enumeration("stop") }, level: "info" },
  // A user's answer problem report: its reason and new or updated, never the comment.
  "answer_problem_report": { fields: { reason: enumeration("wrong_or_made_up", "did_not_follow_request", "error_or_broken", "too_slow", "other"), outcome: enumeration("created", "updated") }, level: "info" },
  "job_enqueued": { fields: { job_id: identifier, subsystem: enumeration("attachments", "memory", "pdf", "chat_title") }, level: "info" },
  "job_attempt": { errors: true, fields: { ...lifecycleFields,
    category: enumeration(...ENUMERATIONS.PushTransportFailureCategory),
    // A browser push delivery's service by its endpoint host class, never the endpoint.
    push_service: enumeration(...ENUMERATIONS.PushServiceClass)
  }, level: lifecycleLevel },
  "job_persistence": { errors: true, fields: { ...lifecycleFields, outcome: enumeration("confirmed", "not_applied", "unconfirmed") }, level: (fields) => fields.outcome === "unconfirmed" ? "error" : "info" },
  "run_recovery": { errors: true, fields: lifecycleFields, level: lifecycleLevel },
  "runtime_lifecycle": { errors: true, fields: lifecycleFields, level: lifecycleLevel },
  "service_operation": { errors: true, fields: lifecycleFields, level: lifecycleLevel },
  "image_execution": { errors: true, fields: {
    stage: enumeration("input", "binding", "run", "references", "reference_read", "reference_validation", "authorization", "dispatch_claim", "usage", "provider", "storage", "publication"),
    outcome: enumeration("failed", "refused", "cancelled"),
    code: safeCode, duration_ms: duration, finish_reason: enumeration("safety", "blocked", "other"),
    prisma_code: prismaCode, db_failure: dbFailure,
    image_bound: enumeration("bytes", "pixels", "dimension", "response_bytes"), byte_size: integer(0, MAX_DROPPED),
    width: integer(1, 1_000_000), height: integer(1, 1_000_000),
    declared_mime: enumeration("image/png", "image/jpeg", "image/webp", "other", "none"),
    detected_mime: enumeration("image/png", "image/jpeg", "image/webp")
  }, level: imageExecutionLevel },
  "tool_execution": { errors: true,
    fields: { mcp_server: traceId, tool_identity: toolIdentity, ...toolOperationFields, ...providerIdentity, tool_kind: toolKind, stage: enumeration("admission", "execution", "request", "result", "grounding"), outcome: enumeration("started", "completed", "failed", "cancelled", "degraded"), duration_ms: duration, preparation_duration_ms: duration, provider_duration_ms: duration, timeout_ms: duration, attempt: integer(1, MAX_DROPPED), code: safeCode, reason: toolReason, httpStatus: integer(100, 599), action: lifecycleAction, count: integer(0, MAX_DROPPED), max_bytes: integer(1, Number.MAX_SAFE_INTEGER), operation: workspaceOperation, ...resultTruncationFields, ...toolObservationStoreFields }, level: toolExecutionLevel
  },
  "fetch_proxy": { fields: { outcome: enumeration("started", "read", "failed"), code: safeCode },
    level: (fields) => fields.outcome === "failed" ? "warn" : "info" },
  "tool_call": { errors: true,
    // awaiting_approval: an MCP call paused for its initiator's approval, not a failure.
    fields: { tool_identity: toolIdentity, mcp_server: traceId, reason: toolReason, operation: workspaceOperation, cause: safeCode,
      httpStatus: integer(100, 599), http_status_class: enumeration("1xx", "2xx", "3xx", "4xx", "5xx"),
      fetch_reason: (value) => typeof value === "string" && value.startsWith("fetch_") && safeCodes.has(value) ? value : undefined,
      tool_kind: toolCallKind, outcome: enumeration("completed", "failed", "timeout", "cancelled", "awaiting_approval"), code: safeCode, duration_ms: duration, error_category: enumeration("unexpected"), ...resultTruncationFields },
    level: (fields) => fields.error_category === "unexpected" ? "error" : fields.outcome === "failed" || fields.outcome === "timeout" ? "warn" : "info"
  },
  "tool_deadline": { fields: { ...toolOperationFields, tool_kind: toolKind, outer_timeout_ms: duration, configured_timeout_ms: duration, provider_timeout_ms: duration, effective_timeout_ms: duration, request_timeout_ms: duration }, level: "info" },
  "mcp_discovery": { fields: {
    outcome: enumeration("completed", "failed", "cancelled"), duration_ms: duration, mode: enumeration("select", "keywords"),
    candidate_count: integer(0, MAX_DROPPED), result_count: integer(0, MAX_DROPPED), loaded_count: integer(0, MAX_DROPPED),
    already_loaded_count: integer(0, MAX_DROPPED), unknown_name_count: integer(0, MAX_DROPPED),
    unavailable_server_count: integer(0, MAX_DROPPED)
  }, level: (fields) => fields.outcome === "failed" ? "warn" : "info" },
  // A server that cannot run is an operator signal; a sign-in, credential or bound is the user's to fix.
  "mcp_discovery_server_unavailable": { fields: { code: safeCode, cause: safeCode },
    level: (fields) => fields.code === "mcp_server_unavailable" ? "warn" : "info" },
  "provider_deadline": { fields: { ...providerIdentity, stage: providerStage, configured_timeout_ms: duration, provider_timeout_ms: duration, effective_timeout_ms: duration, poll_timeout_ms: duration, stream_idle_timeout_ms: duration, stream_absolute_timeout_ms: duration }, level: "info" },
  "nested_abort": { fields: { ...providerIdentity, ...toolOperationFields, layer: enumeration("tool", "search", "mcp", "workspace", "vision", "provider"), stage: enumeration("before_start", "delivery"), abort_source: enumeration(...ENUMERATIONS.NestedAbortSource), duration_ms: duration, timeout_ms: duration, deadline_kind: enumeration("operation", "request", "sdk_request", "stream_idle", "stream_absolute", "polling"), operation: providerStage, attempt: integer(1, MAX_DROPPED), last_byte_ms: duration, last_event_ms: duration, response_started: bool }, level: (fields) => typeof fields.abort_source === "string" && fields.abort_source.endsWith("_deadline") ? "warn" : "info" },
  "transport_stage": {
    fields: { ...providerIdentity, transport: enumeration("provider", "mcp"), stage: enumeration("fetch", "headers", "body", "stream", "parse"), operation: providerStage, outcome: operationOutcome, duration_ms: duration, httpStatus: integer(100, 599), code: safeCode, category: enumeration("dns", "tls", "connect", "timeout", "parse", "http", "aborted", "unknown"), bytes: integer(0, Number.MAX_SAFE_INTEGER), chunks: integer(0, Number.MAX_SAFE_INTEGER), last_progress_ms: duration, timeout_ms: duration, attempt: integer(1, MAX_DROPPED), last_event_ms: duration, response_started: bool,
      // A stream's final record: how long its first event took and its longest silences (bytes, events), so a detector can be sized.
      first_event_ms: duration, max_byte_gap_ms: duration, max_event_gap_ms: duration }, level: (fields) => fields.outcome === "failed" ? "warn" : "info"
  },
  "provider_operation": { errors: true, fields: providerFields, level: operationLevel },
  "context_estimate": { fields: {
    providerFamily: providerIdentity.providerFamily,
    estimate_family: enumeration("anthropic", "deepseek", "gemini", "openai", "unknown"),
    estimated_tokens: integer(1, Number.MAX_SAFE_INTEGER), reported_input_tokens: integer(0, Number.MAX_SAFE_INTEGER),
    ratio_permille: integer(0, Number.MAX_SAFE_INTEGER)
  }, level: "info" },
  // One compaction of a native run: its path, mode, trigger, sizes in tokens and items, duration
  // and outcome, never the transcript, summary or item. A failure warns: the run goes on without it
  // or fails visibly on its own.
  "context_compaction": { fields: {
    run_id: identifier, kind: enumeration("clearing", "native", "summary"), mode: enumeration("background", "foreground"),
    reason: enumeration("threshold", "overflow"), outcome: enumeration("adopted", "compacted", "discarded", "failed", "cancelled"),
    detached: bool, code: safeCode, duration_ms: duration, calls: integer(0, 1000), chunks: integer(0, 1000), fallback: bool,
    tokens_before: integer(0, Number.MAX_SAFE_INTEGER), tokens_after: integer(0, Number.MAX_SAFE_INTEGER),
    input_tokens: integer(0, Number.MAX_SAFE_INTEGER), output_tokens: integer(0, Number.MAX_SAFE_INTEGER),
    compacted_items: integer(0, MAX_DROPPED), kept_items: integer(0, MAX_DROPPED)
  }, level: (fields) => fields.outcome === "failed" ? "warn" : "info" },
  // An individual transport attempt has not decided the operation's outcome.
  // The retry owner and provider_operation report the decision and final failure.
  "provider_request": { fields: providerFields, level: (fields) => fields.outcome === "failed" ? "warn" : "info" },
  "provider_retry": { fields: providerFields, level: "warn" },
  // One refused upload request (uploads/uploadRefusal.ts): its code, route and step, a size bucket and the declared
  // MIME family, never the file name, declared type, content or ids. Only an unexpected failure is an error.
  "search_sources_missing": { fields: {
    annotations: integer(-1, 1000), citations: integer(-1, 1000), inline_links: integer(0, 1000), message_citations: integer(-1, 1000),
    search_results: integer(-1, 1000)
  }, level: "warn" },
  "upload_refused": { errors: true, fields: {
    operation: enumeration(...ENUMERATIONS.UploadRefusalOperation),
    stage: enumeration(...ENUMERATIONS.UploadRefusalStage), code: safeCode, httpStatus: integer(100, 599),
    size_class: enumeration(...ENUMERATIONS.UploadSizeClass),
    mime_family: enumeration(...ENUMERATIONS.UploadMimeFamily),
    client_aborted: bool
  }, level: (fields) => fields.client_aborted === true ? "info" : fields.code === "upload_unavailable" ? "error" : "warn" },
  // The gateway session: connects, IDENTIFY, RESUME, readiness, reconnects and closes with their code.
  "discord_gateway": { fields: {
    stage: enumeration("connect", "identify", "resume", "ready", "resumed", "reconnect", "invalid_session", "heartbeat", "close"),
    outcome: enumeration("started", "completed", "failed", "waiting", "blocked"), code: safeCode, close_code: integer(1000, 4999),
    duration_ms: duration, delay_ms: duration, attempt: integer(0, MAX_DROPPED), resumable: bool
  }, level: (fields) => fields.outcome === "blocked" ? "error" : fields.outcome === "failed" ? "warn" : "info" },
  // A REST 429 with its scope and wait, or the invalid-request pause; never a path, header or Discord's text.
  "discord_rest": { fields: {
    route: discordRoute, outcome: enumeration("rate_limited", "paused", "failed", "refused"), httpStatus: integer(100, 599),
    code: safeCode, scope: enumeration("user", "global", "shared"), retry_after_ms: duration, delay_ms: duration,
    attempt: integer(1, 10), count: integer(0, MAX_DROPPED)
  }, level: (fields) => fields.outcome === "paused" ? "error" : fields.outcome === "refused" ? "info" : "warn" },
  // One gateway message's intake: claimed, a repeated event cut off by its claim, ignored by rule or refused.
  "discord_intake": { fields: {
    ...discordIds, outcome: enumeration("claimed", "duplicate", "ignored", "refused"), reason: discordIntakeReason, code: safeCode
  }, level: (fields) => fields.outcome === "refused" ? "warn" : "info" },
  // One question's stages, each with its delay from `received`, and how it ended.
  "discord_request": { fields: {
    ...discordIds, stage: enumeration("received", "acked", "admitted", "first_status", "delivered", "failed", "interrupted", "limited"),
    kind: enumeration("answer", "follow_up", "refused"), duration_ms: duration, code: safeCode, limit_kind: enumeration("author", "thread", "key"),
    redactions: integer(0, MAX_DROPPED)
  }, level: (fields) => fields.stage === "failed" ? "warn" : "info" },
  // A delivered run's totals; one record per MCP server carries that server's calls and errors.
  "discord_run_summary": { fields: {
    ...discordIds, mcp_server: identifier, mcp_calls: integer(0, MAX_DROPPED), mcp_errors: integer(0, MAX_DROPPED),
    compactions: integer(0, MAX_DROPPED), subagents: integer(0, MAX_DROPPED), sources: integer(0, MAX_DROPPED), not_found: bool
  }, level: "info" },
  // A thumbs up or down on an answer, added or removed.
  "discord_rating": { fields: {
    ...discordIds, value: enumeration("up", "down"), outcome: enumeration("added", "removed")
  }, level: "info" },
  "provider_stream_safety_terminated": {
    fields: { ...providerIdentity, code: safeCode, durationMs: duration, limit: duration, observed: duration, totalStreamBytes: duration, termination: enumeration("absolute_deadline", "event_limit", "idle_timeout", "normal", "output_limit", "total_limit", "user_cancelled"), unit: enumeration("bytes", "characters", "milliseconds") }, level: "error"
  }
});

function createTraceId() {
  let value;
  do { value = randomBytes(16).toString("hex"); } while (!traceId(value));
  return value;
}

function getRuntime() {
  if (!globalThis[RUNTIME_KEY]) {
    Object.defineProperty(globalThis, RUNTIME_KEY, {
      value: { storage: new AsyncLocalStorage(), instanceId: createTraceId(), role: "app", routes: new Set(), writer: null },
      configurable: false, enumerable: false, writable: false
    });
  }
  return globalThis[RUNTIME_KEY];
}

function getContext() { return getRuntime().storage.getStore(); }

// Every root frame (an HTTP request, a background job) owns one attribution
// slot that each frame derived from it shares and no other root can reach.
// Authentication fills it once, after the root started, so it lives beside
// the frozen frames; only this module reads or writes it.
function attributionSlots() {
  const runtime = getRuntime();
  return runtime.attributions ??= new WeakMap();
}

function toolCallSlots() {
  return getRuntime().toolCalls ??= new WeakMap();
}

function contextFields(fields, parent) {
  const context = { trace_id: traceId(ownValue(fields, "trace_id")) ?? parent?.trace_id ?? createTraceId() };
  for (const key of ["run_id", "job_id", "tool_call_id", "user_id"]) {
    const value = identifier(ownValue(fields, key)) ?? parent?.[key];
    if (value !== undefined) context[key] = value;
  }
  const executionIndex = integer(0, MAX_DROPPED)(ownValue(fields, "execution_index")) ?? parent?.execution_index;
  if (executionIndex !== undefined) context.execution_index = executionIndex;
  const frame = Object.freeze(context);
  const slots = attributionSlots();
  slots.set(frame, (parent !== undefined && slots.get(parent)) || { user_id: undefined });
  const tool = parent === undefined ? undefined : toolCallSlots().get(parent);
  if (tool !== undefined) toolCallSlots().set(frame, tool);
  return frame;
}

// A frame's own `user_id` (bound from a run or job row) wins over the user its
// root's request authenticated as.
function contextUser(context) {
  if (context === undefined) return undefined;
  return context.user_id ?? getRuntime().attributions?.get(context)?.user_id;
}

// The current request authenticated as `userId`: every record of its root from
// now on carries that internal id. The first authenticated user wins; outside
// a frame (process facts) it does nothing. Callers pass only a user id the
// server resolved from a credential, never one a header or body names.
function attributeRequestUser(userId) {
  try {
    const value = identifier(userId);
    const context = getContext();
    const slot = context === undefined ? undefined : getRuntime().attributions?.get(context);
    if (value !== undefined && slot !== undefined && slot.user_id === undefined) slot.user_id = value;
  } catch { /* Attribution never changes authentication. */ }
}

function runWithContext(fields, fn) {
  return getRuntime().storage.run(contextFields(fields, getContext()), fn);
}

// Only bounded, already validated facts survive nested stages and retries.
// The terminal model-call record owns the incident; standalone executors still own theirs.
function runWithToolCallObservation(fn) {
  const frame = contextFields({}, getContext());
  toolCallSlots().set(frame, { facts: {}, failed: false });
  return getRuntime().storage.run(frame, fn);
}

function runInBackground(fn) {
  return getRuntime().storage.run(contextFields({}, undefined), fn);
}

function bindContext(fn) {
  const context = getContext();
  return function boundContext(...args) {
    return getRuntime().storage.run(context, () => Reflect.apply(fn, this, args));
  };
}

function registerRouteTemplates(paths) {
  const routes = getRuntime().routes;
  for (const value of paths) {
    if (routes.size >= MAX_ROUTE_TEMPLATES) break;
    if (typeof value === "string" && value.length <= 512 && /^\/(?:[a-zA-Z0-9_./@()-]|\[(?:\[)?(?:\.\.\.)?[a-zA-Z0-9_-]+\](?:\])?)*$/.test(value)) routes.add(value);
  }
}

function setProcessRole(role) {
  if (roles.has(role)) getRuntime().role = role;
}

// One in-process consumer (the telemetry recorder) sees every validated record
// as its line carries it, whether or not stdout accepts the line. Records
// emitted before any consumer is set (launcher and worker bootstrap) wait in a
// small bounded buffer for the first one. A consumer never changes the output.
const MAX_EARLY_RECORDS = 32;

function setRecordObserver(observer) {
  try {
    const runtime = getRuntime();
    const early = runtime.earlyRecords ?? [];
    runtime.earlyRecords = undefined;
    runtime.recordObserver = typeof observer === "function" ? observer : null;
    for (const record of early) observeRecord(record);
  } catch { /* Observation never changes logging. */ }
}

function observeRecord(record) {
  try {
    const runtime = getRuntime();
    const observer = runtime.recordObserver;
    if (runtime.observing || observer === null) return;
    if (observer === undefined) {
      const early = runtime.earlyRecords ??= [];
      if (early.length < MAX_EARLY_RECORDS) early.push(Object.freeze({ ...record }));
      return;
    }
    runtime.observing = true;
    try { observer(Object.freeze({ ...record })); } finally { runtime.observing = false; }
  } catch { /* A failed consumer cannot alter or drop the record's own line. */ }
}

function serializeEvent(event, input, observe) {
  try {
    if (typeof event !== "string" || !Object.hasOwn(catalog, event)) return undefined;
    const definition = catalog[event];
    const fields = {};
    for (const [key, validate] of Object.entries(definition.fields)) {
      const value = validate(ownValue(input, key));
      if (value !== undefined) fields[key] = value;
    }
    if (event === "job_persistence" && fields.outcome !== "confirmed") delete fields.retry_at;
    const context = getContext();
    const tool = context === undefined ? undefined : toolCallSlots().get(context);
    if (tool && event === "tool_execution") {
      tool.kind = fields.tool_kind;
      if (fields.stage === "admission" && fields.outcome === "started") { tool.facts = {}; tool.failed = false; }
      for (const key of ["mcp_server", "tool_identity", "reason", "httpStatus", "operation"]) {
        if (fields[key] !== undefined) tool.facts[key] = fields[key];
      }
      if (fields.outcome === "failed") {
        tool.failed = true;
        if (fields.code !== undefined && (fields.code !== "unknown" || tool.facts.cause === undefined)) tool.facts.cause = fields.code;
      }
      fields.tool_scope = "model_call";
    }
    if (tool && event === "tool_call" && ["failed", "timeout"].includes(fields.outcome)) {
      for (const [key, value] of Object.entries(tool.facts)) if (fields[key] === undefined) fields[key] = value;
    }
    const runtime = getRuntime();
    const record = {
      timestamp: new Date().toISOString(),
      level: typeof definition.level === "function" ? definition.level(fields) : definition.level,
      event, role: runtime.role, app_version: version, instance_id: runtime.instanceId
    };
    if (tool && record.level === "error" && (event === "tool_execution" ||
      event === "transport_stage" && fields.transport === "mcp" && tool.kind === "mcp")) record.level = "warn";
    if (tool && event === "tool_call" && fields.outcome === "failed" && tool.failed) record.level = "error";
    for (const key of ["trace_id", "run_id", "job_id", "tool_call_id", "execution_index"]) {
      if (context?.[key] !== undefined) record[key] = context[key];
    }
    const userId = contextUser(context);
    if (userId !== undefined) record.user_id = userId;
    for (const [key, value] of Object.entries(fields)) record[key] = value;
    // Failures and degradations name their site; ordinary progress never does.
    if (definition.errors === true && record.level !== "info") {
      const error = ownValue(input, "error");
      const projection = describeError(error);
      for (const [key, validate] of Object.entries(errorProjection)) {
        const value = validate(projection[key]);
        if (value !== undefined) record[key] = value;
      }
      const facts = describeFailureFacts(error);
      for (const [key, validate] of Object.entries(failureFacts)) {
        if (record[key] !== undefined && record[key] !== "unknown") continue;
        const value = validate(facts[key]);
        if (value !== undefined) record[key] = value;
      }
    }
    if (observe === true) observeRecord(record);
    const line = JSON.stringify(record) + "\n";
    return Buffer.byteLength(line) <= MAX_RECORD_BYTES ? line : undefined;
  } catch {
    return undefined;
  }
}

function createWriter(sink) {
  let blocked = false;
  let dropped = 0;
  const lose = () => { dropped = Math.min(MAX_DROPPED, dropped + 1); };
  const unavailable = () => blocked || sink.destroyed || sink.writable === false || sink.writableNeedDrain || sink.writableLength + MAX_RECORD_BYTES > MAX_OUTPUT_BYTES;
  const write = (line) => {
    try {
      if (unavailable()) return false;
      blocked = sink.write(line) === false;
      return true;
    } catch {
      return false;
    }
  };
  const reportDropped = () => {
    if (!dropped || unavailable()) return;
    // Sink recovery is a process fact, never attributed to the request that
    // happened to trigger drain or the next write.
    const line = getRuntime().storage.run(undefined, () => serializeEvent("logging.dropped_records", { count: dropped }, true));
    if (line && write(line)) dropped = 0;
  };
  sink.on("error", () => { blocked = false; lose(); });
  sink.on("drain", () => { blocked = false; reportDropped(); });
  return Object.freeze({
    logEvent(event, fields, serialize = serializeEvent) {
      try {
        const line = serialize(event, fields);
        if (!line) { lose(); return; }
        reportDropped();
        if (!write(line)) lose();
      } catch { lose(); }
    }
  });
}

function logEvent(event, fields) {
  try {
    const runtime = getRuntime();
    runtime.writer ??= createWriter(process.stdout);
    // HMR keeps one sink and its backpressure state, but each loaded module
    // validates with its current schema instead of the first writer's closure.
    runtime.writer.logEvent(event, fields, emitEvent);
  } catch { /* Diagnostics must not replace an operation's result. */ }
}

function emitEvent(event, fields) {
  return serializeEvent(event, fields, true);
}

function writeEmergencyFailure(fields) {
  try {
    const line = serializeEvent("process.failure", fields, true);
    if (line) fs.writeSync(2, line);
  } catch { /* One bounded best-effort write; never recurse or retry. */ }
}

function processEvent(event, fields) {
  getRuntime().storage.run(undefined, () => logEvent(event, fields));
}

function announceProcess(fields = {}) {
  try {
    const runtime = getRuntime();
    if (runtime.started) return;
    runtime.started = true;
    const summary = { node_version: process.version };
    for (const key of ["attachments", "mcp", "workspace", "email"]) {
      summary[key] = subsystemState(ownValue(fields, key));
    }
    processEvent("process.started", summary);
  } catch { /* Observing startup never changes initialization. */ }
}

function reportSubsystemFailure(input) {
  try {
    const selectedSubsystem = subsystem(ownValue(input, "subsystem"));
    const stage = lifecycleStage(ownValue(input, "stage"));
    if (!selectedSubsystem || !stage) return;
    const code = safeCode(ownValue(input, "code")) ?? "unknown";
    const failures = getRuntime().systemFailures ??= new Map();
    const scopeId = identifier(ownValue(input, "scope_id"));
    const key = `${selectedSubsystem}:${stage}:${code}:${scopeId ?? ""}`;
    const now = Date.now();
    let state = failures.get(key);
    if (!state) {
      if (failures.size >= MAX_SYSTEM_FAILURES) failures.delete(failures.keys().next().value);
      state = { subsystem: selectedSubsystem, stage, scopeId, first: now, last: now, observations: 0, suppressed: 0 };
      failures.set(key, state);
    }
    state.observations = Math.min(MAX_DROPPED, state.observations + 1);
    if (state.observations > 1 && now - state.last < SYSTEM_FAILURE_INTERVAL_MS) {
      state.suppressed = Math.min(MAX_DROPPED, state.suppressed + 1);
      return;
    }
    processEvent("runtime_lifecycle", {
      subsystem: selectedSubsystem, stage, outcome: "failed", code,
      prisma_code: ownValue(input, "prisma_code"), httpStatus: ownValue(input, "httpStatus"), category: ownValue(input, "category"),
      action: ownValue(input, "action"), repeat_count: state.suppressed, error: ownValue(input, "error")
    });
    state.last = now;
    state.suppressed = 0;
  } catch { /* A failed observation cannot alter the coordinator's decision. */ }
}

function reportSubsystemHealthy(selectedSubsystem, stage, selectedScopeId) {
  try {
    if (!subsystem(selectedSubsystem) || !lifecycleStage(stage)) return;
    const scopeId = identifier(selectedScopeId);
    const failures = getRuntime().systemFailures;
    if (!failures) return;
    let first = Date.now();
    let repeats = 0;
    let recovered = false;
    for (const [key, state] of failures) {
      if (state.subsystem !== selectedSubsystem || state.stage !== stage || state.scopeId !== scopeId) continue;
      recovered = true;
      first = Math.min(first, state.first);
      repeats = Math.min(MAX_DROPPED, repeats + state.observations - 1);
      failures.delete(key);
    }
    if (recovered) processEvent("subsystem.recovered", {
      subsystem: selectedSubsystem, stage, duration_ms: Math.max(0, Date.now() - first), repeat_count: repeats
    });
  } catch { /* Healthy polling must not fail because diagnostics failed. */ }
}

function reportReadiness(state, code, issueCount) {
  try {
    if (!["ready", "not_ready"].includes(state)) return;
    const fields = { state, code: state === "ready" ? undefined : safeCode(code), issue_count: integer(0, 64)(issueCount) };
    const key = `${fields.state}:${fields.code}:${fields.issue_count}`;
    if (getRuntime().readiness === key) return;
    getRuntime().readiness = key;
    processEvent("readiness.changed", fields);
  } catch { /* Readiness authority remains with its checks. */ }
}

module.exports = {
  ENUMERATIONS, MAX_RECORD_BYTES, MAX_OUTPUT_BYTES, DB_TRANSACTION_FOREGROUND_BUDGET_MS, DB_TRANSACTION_SLOW_MS, createTraceId, getContext, runWithContext,
  runWithToolCallObservation, runInBackground, bindContext, attributeRequestUser, registerRouteTemplates, setProcessRole,
  serializeEvent, createWriter, logEvent, writeEmergencyFailure,
  setRecordObserver,
  announceProcess, reportSubsystemFailure, reportSubsystemHealthy, reportReadiness
};
