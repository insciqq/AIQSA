import type { ModelRunSseEvent } from "../../domain/modelRunEvents";
import type { ThreadWorkspaceActivityEntry, WorkspaceActivityKind } from "../../contracts/workspace";
import type { WorkspaceMcpToolName } from "../../domain/workspace";
import type { ArtifactService } from "../artifacts/service";
import type { ConnectorTurn } from "../connectors/turn";
import { imageNotSentFailure } from "../images/inputError";
import { imageProviderRejection } from "../images/errors";
import type { ImageGenerationService } from "../images/service";
import { MCP_FIND_TOOLS_NAME, mcpFindToolsTool } from "../mcp/discovery";
import { executeDurableMcpDiscovery } from "../mcp/durableDiscovery";
import type { McpRunPlanBinding, McpRunPlanResult, McpRunPlanSnapshot } from "../mcp/runPlan";
import type { McpToolAccessFilter } from "../mcp/toolAccess";
import { mcpDispatchError } from "../mcp/dispatchStatus";
import { mcpToolFailureGuidance } from "../mcp/toolFailureGuidance";
import { dispatchMcpTool, mcpRunTools, mcpToolExecutionResult, resolveMcpRunTool, type McpToolRuntimeCall } from "../mcp/toolExecutor";
import { mcpApprovalRequest, type McpApprovalRequest } from "../mcp/writeApproval";
import type { ProviderRuntimeBinding } from "../providers/runtimeFactory";
import type { ProviderRunRequest } from "../providers/types";
import { guardedMcpApprovalRequestForCall, mcpApprovalRequestForCall } from "../runs/mcpApprovalGate";
import { attachmentIdsFromContentBlocks } from "../runs/runAttachmentMaterialization";
import type { RunRepository, RunUsageAttribution } from "../runs/runRepositoryContract";
import { toolRunBudgetsForRequest } from "../runs/toolBudgets";
import { createSearchPlanToolRouter, searchExecutionsFromToolResult, searchUsageAttribution } from "../search/toolExecutor";
import type { SkillToolService } from "../skills/toolService";
import { deliverSkillWorkspaceBundle } from "../skills/workspaceDelivery";
import { skillToolActivityFacts, toolActivityDescriptors } from "../tools/activityDescriptors";
import { ANALYZE_IMAGE_TOOL_NAME, analyzeImageTools } from "../tools/analyzeImage";
import {
  APPLY_PATCH_TOOL_NAME,
  APPLY_PATCH_WORKSPACE_TOOLS,
  applyPatchTool,
  executeApplyPatch,
  workspaceApplyPatchFiles,
  type WorkspaceToolCaller
} from "../tools/applyPatch";
import { artifactTool, readArtifactTool } from "../tools/artifact";
import { BROWSER_HANDOFF_TOOL_NAME, browserHandoffTool, executeBrowserHandoff, type BrowserHandoffMode } from "../tools/browserHandoff";
import { checkpointOutputsToolForRequest } from "../tools/checkpointOutputs";
import { decodeFrozenComputerBinding } from "../tools/computerBinding";
import { executeComputerAttachFile } from "../tools/computerAttachFile";
import { createComputerReadFiles } from "../tools/computerReadFiles";
import { createRequestImageAllowance } from "../tools/requestImageAllowance";
import { computerEngineTools } from "../tools/computerTools";
import type { ComputerOps } from "../connect/computerPort";
import type { ComputerOutputStore } from "../connect/computerOutputs";
import { createFetchUrlSession, type FetchUrlBrowserStep, type FetchUrlSession, type FetchUrlSessionDeps } from "../tools/fetchUrl";
import { FETCH_URL_TOOL_NAME, fetchUrlActivityFacts, fetchUrlToolsForRequest, isFetchUrlPlan } from "../tools/fetchUrlPlan";
import { patchActivityChanges, patchActivityEntry, planActivityEntry } from "../tools/harnessActivity";
import type { HarnessToolEffects } from "../tools/harnessTool";
import { createHeldResultImages } from "../tools/heldResultImages";
import { IMAGE_GENERATION_TOOL_NAME, imageGenerationTool } from "../tools/imageGeneration";
import { executeMonitoringVerdict, monitoringVerdictTool } from "../tools/monitoringVerdict";
import {
  createPastChatsCallBudget,
  pastChatsTimeZone,
  readPastChatTool,
  searchPastChatsTool,
  type PastChatTools,
  type PastChatsToolContext
} from "../tools/pastChats";
import { createChatFileTool, readChatFileTool, type ChatFileReader } from "../tools/readChatFile";
import { executeReadSecret, readSecretTool } from "../tools/readSecret";
import { changeResearchFrameEngineTool, type ChangeResearchFrameTarget } from "../tools/changeResearchFrame";
import { recordEvidenceEngineTool, type RecordEvidenceTarget } from "../tools/recordEvidence";
import type { liveToolCallStatus } from "../runs/liveToolStatus";
import { executeCreateScheduledTask, isScheduledTaskCreateCall, scheduledTaskToolsForRequest } from "../tools/scheduledTaskCreation";
import {
  executeManageScheduledTask,
  isScheduledTaskManageCall,
  scheduledTaskManagementToolsForRequest
} from "../tools/scheduledTaskManagement";
import { MANAGE_SKILL_TOOL_NAME } from "../tools/manageSkill";
import {
  MANAGE_MEMORY_TOOL_NAME,
  SELF_SERVICE_TOOLS,
  createToolCallSelfServiceStore,
  executeSelfServiceTool,
  type SelfServiceRunDeps
} from "../tools/selfServiceTools";
import { READ_SKILL_FILE_TOOL_NAME, acceptsSkillTool, skillToolsForRequest } from "../tools/skill";
import { SAVE_SKILL_TOOL_NAME, executeSaveSkill, isSkillSaveCall, runSkillSaveCommitter, skillSaveToolsForRequest } from "../tools/skillSave";
import type { ModelToolCall, RunTool, ToolExecutionResult } from "../tools/types";
import { executeUpdatePlan, parsePlanUpdate, updatePlanTool } from "../tools/updatePlan";
import { viewWorkspaceImageTool } from "../tools/viewWorkspaceImage";
import type { ToolObservationSource, ToolObservationSourceBinding } from "../toolObservations/contract";
import type { VisionAnalysisService } from "../vision/service";
import type { WorkspaceAgent } from "../subagents/guestProtocol";
import { SUBAGENT_MANAGEMENT_TOOLS, executeSubagentManagementTool, type SubagentManagementRunDeps } from "../subagents/managementTools";
import { workspaceBrowserAgentAvailableFor } from "../workspace/browserAgentIdentity";
import { WORKSPACE_BROWSER_OLD_IMAGE_NOTICE } from "../workspace/browserGuidance";
import { defaultWorkspaceCheckpoints } from "../workspace/checkpoints";
import type { WorkspaceCoordinator } from "../workspace/coordinator";
import { createWorkspaceImageViewer, defaultWorkspaceImageCaptures, type WorkspaceImageCaptures } from "../workspace/directImageView";
import type { RunSecretSource } from "../workspace/secrets/runSecrets";
import { defaultSkillSaveWorkspaceReader } from "../workspace/skillSaveCapture";
import { namespacedWorkspaceToolName, workspaceToolNameFromNamespaced } from "../workspace/toolCatalog";
import { executeReadToolResult, readToolResultTool, type SavedToolResultReader } from "./toolResults";
import { IMAGE_ANALYZE_NOTE, IMAGE_REFERENCE_NOTE, IMAGE_VIEW_NOTE, type TranscriptImages } from "./transcript";

/**
 * The native engine's one tool registry, built once at the start of a run
 * from the tools its admission froze and the existing executors. Every tool
 * declares its effects in one vocabulary (`HarnessToolEffects`): `none` only
 * reads, `local` changes the user's own AIQSA state or this chat's Workspace
 * files and is never tried again, `external` may act outside and is never
 * sent twice. A tool that needs its initiator's approval says so per call.
 * Workspace tools are always registered when the run has a Workspace; the VM
 * starts at the first call that needs it. `view_workspace_image` is offered
 * only where admission froze direct view for the chat model's verified vision,
 * which a fixed model keeps across turns, so the tool list stays the same for
 * provider prompt caches. Discovery (`find_tools`) adds MCP
 * tools to the registry for the run's later requests. The harness tools
 * (`HARNESS_TOOLS`) ride on every request that offers tools, and the
 * self-service tools (`SELF_SERVICE_TOOLS`) on those of interactive personal
 * and temporary chats, whose handler gives their owners. A monitoring
 * check's verdict is the run's reserved report (`toolBatch.ts`, `loop.ts`).
 * The `computer_*` tools ride on a run admission bound to the user's computer
 * (`NormalizedRunRequest.computer`), whether or not it is online, and never on
 * a connector, scheduled, monitoring or Assistant run, which admission already
 * refuses and the registry checks again (`computerTools.ts`).
 */
export type EngineToolEffects = HarnessToolEffects;

export type EngineToolActivity = NonNullable<Parameters<typeof liveToolCallStatus>[1]>;

export type EngineToolExecution = Readonly<{
  call: ModelToolCall;
  /** The call's place in its round. */
  ordinal: number;
  /** The call's `ModelRunToolCall` row. */
  persistedToolCallId: string;
  round: number;
  signal: AbortSignal;
}>;

export type EngineToolLinks = Readonly<{ mcpRunBindingId?: string; workspaceRunBindingId?: string }>;

/**
 * The shared resource one call touches, and whether it only reads it (`EngineTool.resource`). The calls of one response on
 * one key run in the response's order: a change starts once every call before it on the key settled, a read once every
 * change before it settled, so reads between two changes run side by side (`runToolBatch`). Models expect "edit, then run
 * the tests" in one response to run in that order (operator decision 2026-11-24).
 */
export type ToolResource = Readonly<{ key: string; reads: boolean }>;

/**
 * The run's one Workspace, whatever touches its files: the Workspace tools, `apply_patch`, checkpoint outputs, direct view,
 * the browser handoff, and in a run with a Workspace `analyze_image` and the Skill tools. A run has one, so one key serves
 * every call of its batches.
 */
export const WORKSPACE_RESOURCE_KEY = "workspace";

/**
 * The Workspace tools that only read, by a fixed list: their effects stay `external`, which decides retries and unknown
 * outcomes. `sandbox_exec_poll` reads an exec session's stored output from a cursor and changes no file or process (the
 * pinned microsandbox-mcp marks it read-only). A command is always a change: commands are never parsed.
 */
const WORKSPACE_READ_TOOLS: ReadonlySet<WorkspaceMcpToolName> = new Set<WorkspaceMcpToolName>([
  "sandbox_exec_poll", "sandbox_fs_exists", "sandbox_fs_list", "sandbox_fs_read", "sandbox_fs_stat"
]);

const workspaceResource = (reads: boolean) => (): ToolResource => ({ key: WORKSPACE_RESOURCE_KEY, reads });

/** One MCP server's key: an unannotated server's independent calls would otherwise queue behind another server's. */
export function mcpResourceKey(serverId: string): string {
  return `mcp:${serverId}`;
}

export type EngineTool = Readonly<{
  activity(call: ModelToolCall): EngineToolActivity;
  /** The initiator's approval this call needs before it is sent. */
  approval?(call: ModelToolCall): McpApprovalRequest | undefined;
  /** A server-admitted human decision; the store still matches its exact call and owner. */
  approvedBy?: string;
  guardedApproval?(call: ModelToolCall, signal: AbortSignal): Promise<McpApprovalRequest | undefined>;
  definition: RunTool;
  effects: EngineToolEffects;
  execute(execution: EngineToolExecution): Promise<ToolExecutionResult>;
  /** The rows the call's record links; null when the binding it needs is gone. */
  links?(call: ModelToolCall): EngineToolLinks | null;
  /**
   * For a tool without external effects, why its thrown failure happened and what the model should do next, in
   * place of the batch's generic text; content-free by construction (MCP: `lib/server/mcp/toolFailureGuidance.ts`).
   * A call whose effect may be unknown never uses it.
   */
  failureGuidance?(error: unknown): Readonly<{ message: string; reason: string }>;
  /** The store a long result is saved in. */
  observationSource: ToolObservationSource;
  /**
   * The accepted source a saved result of this call is bound to, which the
   * store rechecks before it publishes one of an MCP or Search store (issue
   * #50); undefined when the call has none, and its long result goes unsaved.
   */
  observationBinding?(call: ModelToolCall, result: ToolExecutionResult): ToolObservationSourceBinding | undefined;
  /**
   * The result is disclosed only within the run that produced it: it is never
   * saved for a later read (its own budget bounds it, so it stays whole) and
   * the transcript keeps a note in its place, so a later turn searches again
   * and the source's authority is rechecked (Memory, `agent_docs/MEMORY.md`).
   */
  runScopedResult?: true;
  /**
   * What later turns read in place of a run-scoped result, when the default note (call again if still needed) would
   * invite a tool that changes something to repeat its change.
   */
  runScopedNote?: string;
  /**
   * The approval request of exactly this call, whatever standing consent the
   * initiator gave: the card in which the user decides whether a call whose
   * earlier equivalent has an unknown outcome is sent again (MCP tools).
   */
  retryApproval?(call: ModelToolCall): McpApprovalRequest | undefined;
  /**
   * The shared resource this call touches (the run's Workspace, its computer, one MCP server) and whether it only reads
   * it, which orders it among the calls of its response on that resource (`ToolResource`). Absent, or undefined for a call,
   * the call orders with nothing. It is no effect: `effects` alone decides retries and unknown outcomes.
   */
  resource?(call: ModelToolCall): ToolResource | undefined;
  /**
   * The tool's calls of one batch run one at a time, in the response's order: each starts, and gets its record, once the
   * one before it settled, and one waiting for that takes no place among the batch's running calls. For a tool whose open
   * record is what others read of it (`ask_parent`, whose open call is the question the main agent is owed), so two never
   * stand open side by side.
   */
  serial?: true;
  /**
   * The tool's call waits on work that runs on its own, a sub-agent's turn (`call_subagent`), so its calls of one batch take
   * places of their own (`TOOL_BATCH_LIMITS.delegatedConcurrency`) and none of the batch's shared ones: a response that
   * starts a research round runs its researchers side by side instead of four at a time (acceptance run 2, 2026-11-03).
   */
  delegated?: true;
  /** The call's own records after it ran (Search rows and their usage). */
  settled?(execution: EngineToolExecution, result: ToolExecutionResult): Promise<void>;
}>;

export type ToolRegistry = Readonly<{
  /**
   * This agent drives the Workspace browser: the run has one, its tools run commands, and the guest gives this agent a tab. The main
   * agent's `record_evidence` reads it (`lib/server/tools/recordEvidence.ts`).
   */
  browser?: true;
  definitions(): readonly RunTool[];
  /**
   * The previews this run viewed itself (`view_workspace_image`, `read_chat_file`,
   * `computer_read`), which its requests carry with their results, and how a
   * Workspace result image they do not carry is seen again; absent where the
   * run offers none of them nor System Vision.
   */
  images?: TranscriptImages;
  /**
   * The run's page-reader session: its read cache and research refusals are the answer's, so a sub-agent's registry
   * reuses its parent's (`ToolRegistryInput.fetchUrlSession`).
   */
  fetchUrlSession?: FetchUrlSession;
  /**
   * For a call of an older tool this run does not offer because a newer one
   * replaces it (a name the model may know from a Workspace guide or an
   * earlier turn), what to call instead: the refusal the model reads.
   */
  replacement?(name: string): string | undefined;
  /**
   * The `find_tools` call, with provider call `id`, that loads the MCP tool
   * `name` from the run's frozen Auto catalog: how the server loads an
   * approved call's tool into a run that admitted none. Undefined without a
   * catalog or when the catalog lacks the tool.
   */
  mcpLoadCall?(name: string, id: string): ModelToolCall | undefined;
  resolve(name: string): EngineTool | undefined;
}>;

/**
 * Older tools a newer one of this registry replaces, and how to do the same
 * with it. The old core keeps offering them; a native run offers only the
 * newer one, so the model never chooses between two ways of doing one thing.
 */
const SUPERSEDED_TOOLS: ReadonlyMap<string, Readonly<{ by: string; how: string }>> = new Map([
  [SAVE_SKILL_TOOL_NAME, { by: MANAGE_SKILL_TOOL_NAME, how: "action \"save\", target \"new\" or the Skill's alias, and files with each " +
    "file's path and text content, SKILL.md first. For a folder built in the Workspace, read its files and pass them" }]
]);

/** One accepted MCP runtime of the run: the generation its calls use and their binding row. */
export type EngineMcpBinding = Readonly<{ fingerprint: string; mcpRunBindingId: string; runtimeGenerationId: string }>;

/** One `McpRunBinding` row of the run: an accepted runtime generation, by its fingerprint. */
export type EngineMcpBindingRow = Readonly<{ id: string; runtimeGenerationFingerprint: string; runtimeGenerationId: string | null }>;

export type ToolRegistryServices = Readonly<{
  mcpGuard?: Pick<import("../mcp/guard").McpGuardService, "check">;
  /** `archive` takes back a research page that the answer does not show (`lib/server/research/page.ts`). */
  artifacts?: Pick<ArtifactService, "execute"> & Partial<Pick<ArtifactService, "archive">>;
  /** Test seams of the page reader; production uses the pinned SSRF-safe transport and the parser process. */
  extractPage?: FetchUrlSessionDeps["extractPage"];
  fetchPage?: FetchUrlSessionDeps["fetchPage"];
  /** Credentials of the proxies a run froze; absent, a plan's proxies read as unavailable and never go direct. */
  runProxies?: FetchUrlSessionDeps["runProxies"];
  images?: Pick<ImageGenerationService, "execute" | "withConversationPixels"> & Partial<Pick<ImageGenerationService, "readConversationImage">>;
  chatFiles?: ChatFileReader;
  /** Test seam of the computer port; absent, the process's (`getComputerOps`), read at each call. */
  computer?: ComputerOps;
  /** Where `computer_attach_file` puts files on the answer; absent, the tool is not offered. */
  computerOutputs?: ComputerOutputStore;
  mcp?: Readonly<{
    filterTools: McpToolAccessFilter;
    materialize?(userId: string, tools: readonly Readonly<{ namespacedName: string; revisionId: string; serverId: string }>[]):
      Promise<McpRunPlanResult>;
  }>;
  /** The MCP runtime of this process (`getDefaultMcpRuntimeCoordinator`). */
  mcpRuntime?: () => Readonly<{ callTool: McpToolRuntimeCall; ensureAcceptedGeneration(generationId: string): Promise<boolean> }>;
  /** `search_past_chats` and `read_past_chat` (`createPrismaPastChatTools`), offered where admission froze `memory.pastChats`. */
  pastChats?: PastChatTools;
  repository: Pick<RunRepository, "appendMcpDiscoveryEpoch" | "createScheduledTaskForCall" | "createSearchRun" |
    "loadRunFetchUrlCalls" | "manageScheduledTaskForCall" | "recordMonitoringVerdict" | "saveSkillForCall">;
  savedResults: SavedToolResultReader;
  searchRuntimes?: Readonly<Record<string, ProviderRuntimeBinding>>;
  /** The saved secrets `read_secret` reads (`createRunSecretSource`), with or without a Workspace. */
  secrets?: RunSecretSource;
  /**
   * The owners behind the self-service tools, given only for interactive
   * chats, on the web or in Telegram (`nativeRunResponse`), with the tools the chat takes when not all
   * of them (`selfServiceToolsFor`); the registry adds the run's own facts.
   * They need `secrets` too, for the Skill save guard.
   */
  selfService?: Pick<SelfServiceRunDeps, "assistants" | "db" | "storage"> & Readonly<{
    /** The owners of the user's custom sub-agents (`create_subagent`, `edit_subagent`, `delete_subagent`). */
    subagents?: Pick<SubagentManagementRunDeps, "db" | "models">;
    tools?: readonly string[];
  }>;
  skillTools?: Pick<SkillToolService, "execute">;
  vision?: Pick<VisionAnalysisService, "execute">;
  workspace?: WorkspaceCoordinator;
  /** Test seam of direct view's capture owner; production loads the default at the run's first view. */
  workspaceImageCaptures?: () => Promise<WorkspaceImageCaptures>;
}>;

export type ToolRegistryInput = Readonly<{
  /**
   * Who the registry's Workspace calls run for (`main`, or a sub-agent's thread): the agent id the cgroup launcher and
   * the browser lease take. Absent: the run's own agent, as the coordinator reads it from the run's binding.
   */
  agent?: WorkspaceAgent;
  /** Where the run's `browser_handoff` goes; absent where the run has no Workspace browser. */
  browserHandoff?: BrowserHandoffMode;
  chatId: string;
  /** The answer's page-reader session to share (a sub-agent's registry); absent, the registry starts the run's own. */
  fetchUrlSession?: FetchUrlSession;
  fetchUrlResearch?: FetchUrlSessionDeps["research"];
  /** The run's accepted MCP runtimes, by server; discovery adds to it. */
  mcpBindings: Map<string, EngineMcpBinding>;
  /**
   * The run's `McpRunBinding` rows, read after every discovery epoch: the
   * epoch writes the rows of the servers it loaded (Auto admits none).
   */
  loadMcpBindingRows?(): Promise<readonly EngineMcpBindingRow[]>;
  onEvent(event: ModelRunSseEvent): Promise<void>;
  onUsage(attribution: RunUsageAttribution): void;
  onWorkspaceActivity(entry: ThreadWorkspaceActivityEntry): Promise<void>;
  /** The run's request as admission froze it; executors read their frozen plans from it. */
  request: ProviderRunRequest;
  /**
   * Where `record_evidence` writes, in a sub-agent's registry of a run that offers research: a run's research is made after its services,
   * and a background child's registry has a run of its own, so `buildRegistry` binds it (`execution.ts`). Absent, the tool is not offered.
   */
  researchEvidence?: RecordEvidenceTarget;
  /** Where `change_research_frame` writes, bound as `researchEvidence` is. Absent, the tool is not offered. */
  researchFrame?: ChangeResearchFrameTarget;
  /**
   * This agent's answer route carries a tool result's image (`rendersToolResultImages`): only then do `read_chat_file`
   * and `computer_read` show an image to a vision model, since elsewhere its pixels would never reach it.
   */
  resultImages?: true;
  runId: string;
  /** A scheduled task's occurrence (a schedule, a webhook or a monitoring check): it never works on the user's computer. */
  scheduled?: true;
  services: ToolRegistryServices;
  /**
   * A connector's turn. A Discord turn saves no Skills: its runs belong to a service account with no one to show a
   * change to. Telegram shows changes as messages with Undo, like the web (`agent_docs/RUN_CONTRACTS.md`).
   */
  connectorTurn?: ConnectorTurn;
  /** How long this agent's tool time still lasts; a call on the user's computer never waits past it. Absent: its own bound. */
  toolTimeLeftMs?(): number;
  userId: string;
}>;

/** A command that drives the Workspace browser (`aiqsa-browser`, or the helper's Python module). */
const BROWSER_COMMAND = /aiqsa-browser|from\s+aiqsa\s+import\s+browser|aiqsa\.browser/u;

export function drivesBrowser(call: ModelToolCall): boolean {
  try {
    return BROWSER_COMMAND.test(JSON.stringify(call.arguments));
  } catch {
    return false;
  }
}

/** A sub-agent's browser call on an older guest image: refused before anything starts, with the stable notice. */
function oldImageBrowserRefusal(call: ModelToolCall): ToolExecutionResult {
  return { callId: call.id, content: [{ type: "json", value: { error: "browser_unavailable_for_subagents",
    message: WORKSPACE_BROWSER_OLD_IMAGE_NOTICE } }], name: call.name, status: "error" };
}

function unavailable(call: ModelToolCall, code: string): ToolExecutionResult {
  return { callId: call.id, content: [{ type: "json", value: { error: code } }], name: call.name, status: "error" };
}

/** Workspace lifecycle rows (the VM starting, staging, retiring), which every Workspace call reports as it goes. */
const WORKSPACE_LIFECYCLE_KINDS: ReadonlySet<WorkspaceActivityKind> = new Set<WorkspaceActivityKind>([
  "attachments_prepare", "execution_status", "outputs_export", "workspace_recreated", "workspace_start", "workspace_stopped"
]);

/** What later turns read of a `manage_memory` result, which stays within its run (`runScopedResult`). */
export const MANAGE_MEMORY_RUN_SCOPED_NOTE =
  "This result was used only in the answer that produced it and is not kept. That answer says what was changed or " +
  "offered, and the memory note as it is now is in the prompt whenever this chat reads Memory. Do not repeat the change; " +
  "call the tool again only for a new request of the user.";

/**
 * What later turns read of a `search_past_chats` or `read_past_chat` result, which stays within its run
 * (`runScopedResult`). The generic note's "call the tool again if it is still needed" made a model search again on every
 * later turn of a chat once it had searched, trivial follow-ups included (production audit 2026-12-09).
 */
export const PAST_CHATS_RUN_SCOPED_NOTE =
  "These past-chat excerpts were used only in the answer that produced them and are not kept; that answer says what they " +
  "showed. Search or read past chats again only when the user's new message needs something from an earlier chat that " +
  "this conversation does not already hold.";

/** Conversation files the self-service tools may read: those of the run's frozen branch and its own message. */
const ADMITTED_ATTACHMENTS_LIMIT = 256;

function admittedAttachmentIds(request: ProviderRunRequest): string[] {
  const ids = new Set<string>();
  const add = (blocks: readonly unknown[]) => {
    try {
      for (const id of attachmentIdsFromContentBlocks(blocks)) ids.add(id);
    } catch {
      // Admission bounded and checked these blocks; a block it could not read references nothing.
    }
  };
  for (const message of request.context?.messages ?? []) {
    if (message.purpose === undefined) add(message.content.blocks);
  }
  add(request.content.blocks);
  for (const id of request.attachmentIds) ids.add(id);
  return [...ids].slice(-ADMITTED_ATTACHMENTS_LIMIT);
}

/**
 * An MCP call refused before it was sent (a stale runtime, invalid arguments): its outcome is known, nothing happened,
 * and the model reads why and what to do next.
 */
function notSent(call: ModelToolCall, error: unknown): ToolExecutionResult {
  const own = error instanceof Error ? (error as Error & { code?: unknown }).code : undefined;
  const code = typeof own === "string" && /^[a-z][a-z0-9_]{0,63}$/u.test(own) ? own : "mcp_call_not_sent";
  const { message, reason } = mcpToolFailureGuidance(error, "not_sent");
  return { callId: call.id, content: [{ type: "json", value: { error: code, message, reason } }], name: call.name,
    status: "error" };
}

/** Builds the registry of one run. */
export async function buildToolRegistry(input: ToolRegistryInput): Promise<ToolRegistry> {
  const request = input.request;
  const owner = { runId: input.runId, userId: input.userId };
  // A tool that reads guest files without a command (a direct view, a System Vision capture) starts the Workspace first.
  const coordinator = input.services.workspace;
  const runWorkspace = request.workspace;
  const prepareWorkspace = coordinator?.prepareExecution && runWorkspace
    ? (signal?: AbortSignal) => coordinator.prepareExecution!({ onActivity: input.onWorkspaceActivity, runId: input.runId,
      ...(signal ? { signal } : {}), userId: input.userId, workspace: runWorkspace })
    : undefined;
  const context = (execution: EngineToolExecution) => ({
    persistedToolCallId: execution.persistedToolCallId, ...(prepareWorkspace ? { prepareWorkspace } : {}), request, runId: input.runId,
    userId: input.userId
  });
  const tools = new Map<string, EngineTool>();
  const descriptors = toolActivityDescriptors(request);
  const add = (tool: EngineTool) => {
    if (!tools.has(tool.definition.name)) tools.set(tool.definition.name, tool);
  };
  const named = (definition: RunTool, serverName: string | undefined, extra?: (call: ModelToolCall) => Partial<EngineToolActivity>) =>
    (call: ModelToolCall): EngineToolActivity => ({
      origin: definition.capability,
      ...(serverName ? { serverName } : {}),
      ...(extra ? extra(call) : {})
    });
  const clientTools = request.toolMode !== "none";
  const listedTool = (name: string) => (): EngineToolActivity => descriptors.get(name) ?? {};

  // Past-chat search (operator decision 2026-11-22, replacing `memory_search`): read only, where admission froze it. Its
  // results stay within this run (`runScopedResult`), so a later turn that needs them searches again and every disclosure
  // is rechecked against the owner, the switches and the chats' eligibility; one call budget counts the run's searches and reads.
  const pastChats = input.services.pastChats;
  if (clientTools && request.memory?.pastChats === true && pastChats) {
    const budget = createPastChatsCallBudget();
    const timeZone = pastChatsTimeZone(request);
    const pastChatsContext = (execution: EngineToolExecution): PastChatsToolContext => ({ budget, chatId: input.chatId,
      runId: input.runId, signal: execution.signal, timeZone, userId: input.userId });
    add({ activity: listedTool(searchPastChatsTool.name), definition: searchPastChatsTool, effects: "none", observationSource: "workspace",
      runScopedNote: PAST_CHATS_RUN_SCOPED_NOTE, runScopedResult: true,
      execute: (execution) => pastChats.search(execution.call, pastChatsContext(execution)) });
    add({ activity: listedTool(readPastChatTool.name), definition: readPastChatTool, effects: "none", observationSource: "workspace",
      runScopedNote: PAST_CHATS_RUN_SCOPED_NOTE, runScopedResult: true,
      execute: (execution) => pastChats.read(execution.call, pastChatsContext(execution)) });
  }

  for (const definition of skillToolsForRequest(request)) {
    if (!input.services.skillTools || !acceptsSkillTool(request, definition.name)) continue;
    const service = input.services.skillTools;
    add({ activity: named(definition, undefined, (call) => skillToolActivityFacts(request, call.name, call.arguments)),
      definition, effects: "none", observationSource: "workspace",
      // With a Workspace, `load_skill` installs the Skill's bundle there and `read_skill_file` may read it back from there.
      ...(request.workspace ? { resource: workspaceResource(definition.name === READ_SKILL_FILE_TOOL_NAME) } : {}),
      execute: async (execution) => {
        const result = await service.execute(execution.call, context(execution));
        // A loaded Skill's bundle reaches the Workspace only if the run has one.
        return deliverSkillWorkspaceBundle({ call: execution.call, coordinator: input.services.workspace, onActivity: input.onWorkspaceActivity,
          request, result, runId: input.runId, signal: execution.signal, userId: input.userId });
      } });
  }

  if (request.workspaceCheckpoints) {
    const definition = checkpointOutputsToolForRequest(request);
    add({ activity: named(definition, "Workspace"), definition, effects: "local", observationSource: "workspace",
      resource: workspaceResource(false),
      execute: async (execution) => (await defaultWorkspaceCheckpoints()).execute(execution.call, context(execution), execution.signal) });
  }

  // A result image the run's requests do not carry is named with the way this run can see it again.
  let images: TranscriptImages | undefined;
  // One request's image room for every tool whose results carry previews: count, bytes and window share are the request's.
  const imageAllowance = createRequestImageAllowance(request);
  for (const definition of analyzeImageTools(request)) {
    if (definition.name !== ANALYZE_IMAGE_TOOL_NAME || !input.services.vision) continue;
    const service = input.services.vision;
    add({ activity: named(definition, "System Vision"), definition, effects: "none", observationSource: "workspace",
      // Its Workspace form reads an image file there; the conversation form reads only the chat's own images.
      ...(request.workspace ? { resource: workspaceResource(true) } : {}),
      execute: (execution) => service.execute(execution.call, context(execution), execution.signal) });
    images = { attached: () => undefined, note: IMAGE_ANALYZE_NOTE };
  }

  // Direct view, frozen at admission with the chat model's verified vision: the run's requests carry its own
  // previews as image content of their results (`directImageView.ts`).
  if (clientTools && request.workspaceImageView === true && request.workspace && input.services.workspace) {
    const viewer = createWorkspaceImageViewer({ allowance: imageAllowance,
      captures: input.services.workspaceImageCaptures ?? defaultWorkspaceImageCaptures,
      ...(prepareWorkspace ? { prepareWorkspace } : {}), request, runId: input.runId, userId: input.userId });
    add({ activity: named(viewWorkspaceImageTool, "Workspace"), definition: viewWorkspaceImageTool, effects: "none",
      observationSource: "workspace", resource: workspaceResource(true),
      execute: (execution) => viewer.execute(execution.call, execution, execution.signal) });
    images = { attached: (item) => viewer.attached(item), note: IMAGE_VIEW_NOTE };
  }

  if (!request.workspace) {
    const files = createChatFileTool({ allowance: imageAllowance, request, runId: input.runId, userId: input.userId,
      resultImages: input.resultImages === true,
      reader: input.services.chatFiles, readImage: input.services.images?.readConversationImage });
    add({ activity: named(readChatFileTool, "Chat files"), definition: readChatFileTool, effects: "none", observationSource: "workspace",
      execute: (execution) => files.execute(execution.call, execution.round, execution.signal) });
    const previous = images;
    images = { attached: (item) => files.images.attached(item) ?? previous?.attached(item), note: previous?.note ?? IMAGE_REFERENCE_NOTE };
  }

  if (clientTools && request.imagePlan && input.services.images) {
    const definition = imageGenerationTool(request.imagePlan);
    const service = input.services.images;
    // A vision model whose route renders result images sees each image it made with that call's result, in the request room
    // its other image tools share (operator decision 2026-12-09); elsewhere the result says it has not seen the image.
    const held = request.modelCapabilities.vision && input.resultImages === true
      ? createHeldResultImages({ allowance: imageAllowance, request, runId: input.runId, toolName: IMAGE_GENERATION_TOOL_NAME })
      : undefined;
    add({ activity: named(definition, "Images"), definition, effects: "external", observationSource: "workspace",
      execute: async (execution) => {
        try {
          return await service.execute(execution.call, context(execution), execution.signal,
            held ? { view: { held, round: execution.round } } : undefined);
        } catch (error) {
          // A failure before the dispatch claim sent nothing, and a provider rejection proves no image was made: an
          // ordinary error the model can correct, explain or answer around, never an unknown effect. Any other failure
          // (a timeout, a lost connection, a 5xx), or a stop, is the batch's.
          const failure = execution.signal.aborted ? null : imageNotSentFailure(error) ?? imageProviderRejection(error);
          if (!failure) throw error;
          return { callId: execution.call.id, content: [{ type: "json", value: { error: failure.code, message: failure.message } }],
            name: execution.call.name, status: "error" };
        }
      } });
    if (held) {
      const previous = images;
      images = { attached: (item) => held.images.attached(item) ?? previous?.attached(item), note: previous?.note ?? IMAGE_REFERENCE_NOTE };
    }
  }

  if (clientTools && request.artifactTool && input.services.artifacts) {
    const service = input.services.artifacts;
    const create = artifactTool(request.artifactToolDescription);
    add({ activity: named(create, "Artifacts"), definition: create, effects: "local", observationSource: "workspace",
      execute: (execution) => service.execute(execution.call, context(execution), { signal: execution.signal }) });
    if (request.artifactReferences?.length) {
      const read = readArtifactTool();
      add({ activity: named(read, "Artifacts"), definition: read, effects: "none", observationSource: "workspace",
        execute: (execution) => service.execute(execution.call, context(execution), { signal: execution.signal }) });
    }
  }

  add({ activity: named(readToolResultTool, "Chat context"), definition: readToolResultTool, effects: "none",
    observationSource: "workspace",
    execute: (execution) => executeReadToolResult(execution.call, { chatId: input.chatId, reader: input.services.savedResults,
      signal: execution.signal, userId: input.userId }) });

  // The harness tools of every chat that offers tools, none of which needs the VM: the plan
  // the user sees as progress, and the user's saved secrets.
  const listed = (name: string) => (): EngineToolActivity => descriptors.get(name) ?? {};
  if (clientTools) {
    add({ activity: listed(updatePlanTool.name), definition: updatePlanTool.tool, effects: updatePlanTool.effects,
      observationSource: "workspace",
      execute: async (execution) => {
        const result = executeUpdatePlan(execution.call);
        const parsed = result.status === "complete" ? parsePlanUpdate(execution.call.arguments) : null;
        const entry = parsed?.ok ? planActivityEntry({ callId: execution.persistedToolCallId, runId: input.runId, update: parsed.update })
          : null;
        if (entry) await input.onWorkspaceActivity(entry);
        return result;
      } });
  }
  /** Set once the Workspace tools below are known, which `record_evidence` reads only when a record is made. */
  let browser = false;
  if (clientTools && input.researchEvidence) add(recordEvidenceEngineTool(input.researchEvidence, input.agent, { browser: () => browser }));
  if (clientTools && input.researchFrame) add(changeResearchFrameEngineTool(input.researchFrame, input.agent));
  const secrets = input.services.secrets;
  if (clientTools && secrets) {
    add({ activity: listed(readSecretTool.name), definition: readSecretTool.tool, effects: readSecretTool.effects,
      observationSource: "workspace",
      execute: (execution) => executeReadSecret(secrets, execution.call, owner, { signal: execution.signal }) });
  }

  // The self-service tools: the user's own resources through their owners, each call settled
  // with its change and card in one transaction, which fences the run once more.
  const selfService = input.services.selfService;
  const selfServiceOffered = clientTools && selfService !== undefined && secrets !== undefined &&
    !request.monitoringVerdictTool;
  if (selfServiceOffered && selfService && secrets) {
    const deps: SelfServiceRunDeps = { ...selfService, attachmentIds: admittedAttachmentIds(request), request: { skills: request.skills },
      run: { chatId: input.chatId, runId: input.runId, userId: input.userId }, secretSource: secrets };
    for (const descriptor of SELF_SERVICE_TOOLS) {
      if (selfService.tools && !selfService.tools.includes(descriptor.name)) continue;
      add({ activity: listed(descriptor.name), definition: descriptor.tool, effects: descriptor.effects, observationSource: "workspace",
        // A refused note change carries the whole note as it is now (`current`), so its result stays within this run,
        // never replayed, compacted or saved for a later read, whatever Memory or the chat's mode is by then; the change
        // and offer cards are the answer's own artifacts and stay.
        ...(descriptor.name === MANAGE_MEMORY_TOOL_NAME
          ? { runScopedNote: MANAGE_MEMORY_RUN_SCOPED_NOTE, runScopedResult: true as const } : {}),
        execute: async (execution) => await executeSelfServiceTool(deps, execution.call, {
          callId: execution.persistedToolCallId, signal: execution.signal,
          store: createToolCallSelfServiceStore({ callId: execution.persistedToolCallId, runId: input.runId, toolName: execution.call.name,
            userId: input.userId })
        }) ?? unavailable(execution.call, "tool_unavailable") });
    }
    // The user's custom sub-agents, through the same service as Settings, each change with its card and Undo.
    const definitions = selfService.subagents;
    for (const descriptor of definitions ? SUBAGENT_MANAGEMENT_TOOLS : []) {
      if (!definitions || selfService.tools && !selfService.tools.includes(descriptor.name)) continue;
      const runDeps: SubagentManagementRunDeps = { ...definitions, run: { chatId: input.chatId, runId: input.runId, userId: input.userId } };
      add({ activity: listed(descriptor.name), definition: descriptor.tool, effects: descriptor.effects, observationSource: "workspace",
        execute: async (execution) => await executeSubagentManagementTool(runDeps, execution.call, {
          callId: execution.persistedToolCallId, signal: execution.signal,
          store: createToolCallSelfServiceStore({ callId: execution.persistedToolCallId, runId: input.runId, toolName: execution.call.name,
            userId: input.userId })
        }) ?? unavailable(execution.call, "tool_unavailable") });
    }
  }

  // The run's one reserved report, frozen from its server-only admission and never from a request
  // field (`reservedToolCallForRequest`): a monitoring check's verdict, which only its own running
  // occurrence takes.
  if (request.monitoringVerdictTool === true) {
    const record = input.services.repository.recordMonitoringVerdict?.bind(input.services.repository);
    add({ activity: named(monitoringVerdictTool, "Monitoring"), definition: monitoringVerdictTool, effects: "local",
      observationSource: "workspace", execute: (execution) => executeMonitoringVerdict(execution.call, owner, record) });
  }
  const scheduledServer = "Automations";
  for (const definition of scheduledTaskToolsForRequest(request)) {
    if (!isScheduledTaskCreateCall(request, definition.name)) continue;
    const create = input.services.repository.createScheduledTaskForCall?.bind(input.services.repository);
    add({ activity: named(definition, scheduledServer), definition, effects: "local", observationSource: "workspace",
      execute: (execution) => executeCreateScheduledTask(execution.call, context(execution), create) });
  }
  for (const definition of scheduledTaskManagementToolsForRequest(request)) {
    if (!isScheduledTaskManageCall(request, definition.name)) continue;
    const manage = input.services.repository.manageScheduledTaskForCall?.bind(input.services.repository);
    add({ activity: named(definition, scheduledServer), definition, effects: "local", observationSource: "workspace",
      execute: (execution) => executeManageScheduledTask(execution.call, context(execution), manage) });
  }
  for (const definition of skillSaveToolsForRequest(request)) {
    // `manage_skill` saves Skills in any interactive chat and supersedes the Workspace folder save (`SUPERSEDED_TOOLS`);
    // a connector turn other than Telegram saves none.
    if (!isSkillSaveCall(request, definition.name) || selfServiceOffered || (input.connectorTurn && input.connectorTurn !== "telegram")) continue;
    add({ activity: named(definition, "Skills"), definition, effects: "local", observationSource: "workspace",
      execute: (execution) => executeSaveSkill(execution.call, context(execution), {
        commit: runSkillSaveCommitter(input.services.repository, { callId: execution.persistedToolCallId, ...owner }),
        reader: defaultSkillSaveWorkspaceReader, signal: execution.signal
      }) });
  }

  const fetchPlan = isFetchUrlPlan(request.fetchUrl) ? request.fetchUrl : null;
  let fetchUrlSession: FetchUrlSession | undefined;
  let browserStep: FetchUrlBrowserStep | null = null;
  if (fetchPlan) {
    const repository = input.services.repository;
    const session = input.fetchUrlSession ?? createFetchUrlSession({
      browserStep: () => browserStep,
      research: input.fetchUrlResearch,
      ...(request.proxies ? { proxyPlan: request.proxies, userId: owner.userId } : {}),
      ...(input.services.runProxies ? { runProxies: input.services.runProxies } : {}),
      ...(input.services.fetchPage ? { fetchPage: input.services.fetchPage } : {}),
      ...(input.services.extractPage ? { extractPage: input.services.extractPage } : {}),
      ...(repository.loadRunFetchUrlCalls ? { loadCalls: () => repository.loadRunFetchUrlCalls!(owner) } : {})
    });
    fetchUrlSession = session;
    for (const definition of fetchUrlToolsForRequest(request)) {
      if (definition.name !== FETCH_URL_TOOL_NAME) continue;
      add({ activity: named(definition, "Web", (call) => fetchUrlActivityFacts(call.name, call.arguments)), definition,
        effects: "none", observationSource: "workspace",
        execute: (execution) => session.execute(execution.call, { signal: execution.signal }) });
    }
  }

  const router = clientTools ? createSearchPlanToolRouter({ plan: request.searchPlan, runtimes: input.services.searchRuntimes ?? {} }) : null;
  for (const definition of router?.tools ?? []) {
    add({ activity: named(definition, "Web search", () => descriptors.get(definition.name) ?? {}), definition, effects: "none",
      observationSource: "search",
      observationBinding: (_call, result) => {
        const sources = [...new Map(searchExecutionsFromToolResult(result)
          .map((executed) => [`${executed.optionId}\n${executed.revisionId}`, { optionId: executed.optionId, revisionId: executed.revisionId }]))
          .values()];
        return sources.length > 0 ? { source: "search", sources, version: 1 } : undefined;
      },
      // The whole result: a long one reaches the model as an excerpt with a saved reference (`toolBatch.ts`), so
      // no engine's findings are dropped for size.
      execute: (execution) => router!.execute(execution.call, request, { retainOriginal: true, signal: execution.signal }),
      settled: async (_execution, result) => {
        // Each engine call keeps its sources (page-reader authority, counts)
        // and its usage; a failed one keeps its reported usage too. Usage is
        // counted first, so a lost record never loses another engine's usage.
        const executions = searchExecutionsFromToolResult(result);
        for (const executed of executions) {
          if (executed.usage) input.onUsage(searchUsageAttribution(executed));
        }
        for (const executed of executions) {
          await input.services.repository.createSearchRun({
            artifacts: { sources: executed.sources }, invocationId: executed.invocationId, modelId: executed.modelId,
            modelRunId: input.runId, provider: executed.provider, searchRevisionId: executed.revisionId,
            status: executed.status, strategyId: executed.optionId
          });
        }
      } });
  }

  const mcpLoadCall = clientTools ? addMcpTools(input, add, tools) : undefined;

  if (clientTools && request.workspace && input.services.workspace) {
    const workspace = request.workspace;
    const coordinator = input.services.workspace;
    const agent = input.agent;
    // An older guest image has no per-agent tabs: only the main agent may drive its browser (`browserGuidance.ts`).
    const browserRefused = agent !== undefined && !workspaceBrowserAgentAvailableFor(agent, workspace.imageRef);
    const workspaceTools = await coordinator.tools({ runId: input.runId, userId: input.userId, workspace });
    for (const definition of workspaceTools) {
      if (!coordinator.accepts({ name: definition.name, workspace })) continue;
      const original = workspaceToolNameFromNamespaced(definition.name);
      add({ activity: () => ({ origin: definition.capability, serverName: "Workspace", toolName: original ?? definition.name }),
        definition, effects: "external", links: () => ({ workspaceRunBindingId: input.runId }), observationSource: "workspace",
        resource: workspaceResource(original !== null && WORKSPACE_READ_TOOLS.has(original)),
        execute: (execution) => browserRefused && drivesBrowser(execution.call)
          ? Promise.resolve(oldImageBrowserRefusal(execution.call))
          : coordinator.execute({ ...(agent ? { agent } : {}), call: execution.call, modelRunToolCallId: execution.persistedToolCallId,
            onActivity: input.onWorkspaceActivity, runId: input.runId, signal: execution.signal, userId: input.userId, workspace }) });
    }
    const offered = new Set(workspaceTools.map((definition) => definition.name));
    if (APPLY_PATCH_WORKSPACE_TOOLS.every((name) => offered.has(namespacedWorkspaceToolName(name)) &&
      coordinator.accepts({ name: namespacedWorkspaceToolName(name), workspace }))) {
      add(applyPatchEngineTool(input, coordinator, workspace));
    }
    // The Workspace browser's handoff to the user, in every run with a Workspace so the browser guide's advice holds
    // everywhere; where nobody can take over (Telegram, unattended runs) it answers with a stable code.
    const handoffMode = input.browserHandoff;
    if (handoffMode && offered.has(namespacedWorkspaceToolName("sandbox_exec"))) {
      browserStep = handoffMode.kind === "interactive" ? "user" : "nobody";
      browser = !browserRefused;
      add({ activity: () => ({ origin: "workspace", serverName: "Workspace", toolName: BROWSER_HANDOFF_TOOL_NAME }),
        definition: browserHandoffTool, effects: "external", observationSource: "workspace", resource: workspaceResource(false),
        execute: (execution) => browserRefused ? Promise.resolve(oldImageBrowserRefusal(execution.call))
          : executeBrowserHandoff(execution.call, handoffMode, execution.signal) });
    }
  }

  // The user's computer, as admission froze it: only an interactive web run of a personal or temporary chat has one, and
  // the registry checks again that this is none of the runs that never do (D-07). Online or not, the tools are the same.
  const computer = clientTools && !input.connectorTurn && !input.scheduled && request.monitoringVerdictTool !== true &&
    request.prompt.baseline?.source !== "assistant_chat" ? decodeFrozenComputerBinding(request.computer) : null;
  if (computer) {
    // Documents and images `computer_read` reads, in this run's memory: its previews ride on its own requests whether or not
    // the run has a Workspace, gated on the model this request names and its route (a sub-agent's own).
    const files = createComputerReadFiles({ allowance: imageAllowance, request, resultImages: input.resultImages === true,
      runId: input.runId });
    const context = { binding: computer, ...(input.services.computer ? { ops: input.services.computer } : {}), runId: input.runId,
      ...(input.toolTimeLeftMs ? { timeLeftMs: input.toolTimeLeftMs } : {}), userId: input.userId };
    const outputs = input.services.computerOutputs;
    // A sub-agent's registry filters `computer_attach_file` out (`SUBAGENT_EXCLUDED_TOOL_NAMES`): only the main answer shows files.
    for (const tool of computerEngineTools({ ...context, files, serverName: descriptors.get("computer_shell")?.serverName,
      ...(outputs ? { attachFile: (execution: EngineToolExecution) => executeComputerAttachFile({ ...context, outputs }, execution) } : {})
    })) add(tool);
    const previous = images;
    images = { attached: (item) => files.images.attached(item) ?? previous?.attached(item), note: previous?.note ?? IMAGE_REFERENCE_NOTE };
  }

  return {
    ...(browser ? { browser: true as const } : {}),
    definitions: () => [...tools.values()].map((tool) => tool.definition),
    ...(fetchUrlSession ? { fetchUrlSession } : {}),
    ...(images ? { images } : {}),
    ...(mcpLoadCall ? { mcpLoadCall } : {}),
    replacement: (name) => {
      const superseded = SUPERSEDED_TOOLS.get(name);
      return superseded && tools.has(superseded.by) && !tools.has(name)
        ? `${name} is not available in this chat, so nothing was executed. Use ${superseded.by} instead: ${superseded.how}.`
        : undefined;
    },
    resolve: (name) => tools.get(name)
  };
}

/**
 * `apply_patch` over the Workspace: each file step (exists, read, write,
 * remove, mkdir) is a Workspace call on the patch's own record, which starts
 * the VM like any other Workspace tool. Of those steps only the VM's
 * lifecycle reaches the thread; the patch shows as one row of its files.
 */
function applyPatchEngineTool(input: ToolRegistryInput, coordinator: WorkspaceCoordinator,
  workspace: NonNullable<ProviderRunRequest["workspace"]>): EngineTool {
  const lifecycle = async (entry: ThreadWorkspaceActivityEntry) => {
    if (WORKSPACE_LIFECYCLE_KINDS.has(entry.kind)) await input.onWorkspaceActivity(entry);
  };
  return {
    activity: () => ({ origin: "workspace", serverName: "Workspace", toolName: APPLY_PATCH_TOOL_NAME }),
    definition: applyPatchTool.tool,
    effects: applyPatchTool.effects,
    links: () => ({ workspaceRunBindingId: input.runId }),
    observationSource: "workspace",
    resource: workspaceResource(false),
    execute: async (execution) => {
      const call: WorkspaceToolCaller = (name, args, signal) => coordinator.execute({
        ...(input.agent ? { agent: input.agent } : {}),
        call: { arguments: args, id: execution.call.id, name: namespacedWorkspaceToolName(name) },
        modelRunToolCallId: execution.persistedToolCallId, onActivity: lifecycle, runId: input.runId,
        signal: signal ?? execution.signal, userId: input.userId, workspace
      });
      const changes = patchActivityChanges(execution.call.arguments);
      const startedAt = new Date();
      const row = async (phase: "cancelled" | "failed" | "running" | "succeeded") => {
        if (changes.length === 0) return;
        await input.onWorkspaceActivity(patchActivityEntry({ callId: execution.persistedToolCallId, changes,
          ...(phase === "running" ? {} : { durationMs: Date.now() - startedAt.getTime() }), phase, startedAt }));
      };
      await row("running");
      try {
        const result = await executeApplyPatch(workspaceApplyPatchFiles(call), execution.call, { signal: execution.signal });
        await row(result.status === "complete" ? "succeeded" : "failed");
        return result;
      } catch (error) {
        await row(execution.signal.aborted ? "cancelled" : "failed").catch(() => undefined);
        throw error;
      }
    }
  };
}

/**
 * MCP tools of the admitted snapshot, and `find_tools` adding more under Auto;
 * under Auto, also the server's own `find_tools` call for one catalog tool
 * (`ToolRegistry.mcpLoadCall`).
 */
function addMcpTools(input: ToolRegistryInput, add: (tool: EngineTool) => void,
  tools: Map<string, EngineTool>): ToolRegistry["mcpLoadCall"] {
  const request = input.request;
  let snapshot: McpRunPlanSnapshot | undefined = request.mcp;
  let discovery = request.mcpDiscovery;
  const runtime = input.services.mcpRuntime;

  const addTool = (definition: RunTool) => {
    const route = () => resolveMcpRunTool(snapshot, definition.name);
    const readOnly = (() => {
      const annotations = route()?.tool.annotations;
      return annotations?.readOnlyHint === true && annotations.destructiveHint !== true;
    })();
    add({
      activity: () => {
        const current = route();
        return { origin: "mcp", ...(current ? { serverName: current.tool.serverName, toolName: current.originalName } : {}) };
      },
      approval: (call) => mcpApprovalRequestForCall({ admission: request.mcpApproval, call, snapshot }),
      ...((request.mcpApproval?.approvedBy ?? request.mcpApproval?.guard?.approvedBy)
        ? { approvedBy: request.mcpApproval?.approvedBy ?? request.mcpApproval?.guard?.approvedBy } : {}),
      ...(request.mcpApproval?.guard ? { guardedApproval: (call: ModelToolCall, signal: AbortSignal) =>
        guardedMcpApprovalRequestForCall({ admission: request.mcpApproval, call, snapshot, signal,
          runId: input.runId, userId: input.userId, check: input.services.mcpGuard?.check }) } : {}),
      definition,
      retryApproval: (call) => {
        const current = request.mcpApproval ? route() : null;
        if (!current) return undefined;
        const annotatedTitle = typeof current.tool.annotations?.title === "string" ? current.tool.annotations.title : undefined;
        return mcpApprovalRequest({ arguments: call.arguments, definitionHash: current.tool.definitionHash,
          originalName: current.originalName, serverId: current.serverId, serverName: current.tool.serverName,
          title: current.tool.title ?? annotatedTitle, toolName: call.name });
      },
      effects: readOnly ? "none" : "external",
      failureGuidance: (error) => mcpToolFailureGuidance(error, "read_only"),
      links: () => {
        const current = route();
        const binding = current ? input.mcpBindings.get(current.serverId) : undefined;
        return current && binding && binding.fingerprint === current.fingerprint ? { mcpRunBindingId: binding.mcpRunBindingId } : null;
      },
      observationSource: "mcp",
      // One queue per server, its read-only tools reading it.
      resource: () => {
        const current = route();
        return current ? { key: mcpResourceKey(current.serverId), reads: readOnly } : undefined;
      },
      observationBinding: () => {
        const current = route();
        const binding = current ? input.mcpBindings.get(current.serverId) : undefined;
        const server = current ? snapshot?.servers.find((candidate) => candidate.serverId === current.serverId) : undefined;
        return current && binding && server && binding.fingerprint === current.fingerprint
          ? { fingerprint: binding.fingerprint, originalName: current.originalName, revisionId: server.revisionId,
            serverId: current.serverId, source: "mcp", version: 1 }
          : undefined;
      },
      execute: async (execution) => {
        const current = route();
        const binding = current ? input.mcpBindings.get(current.serverId) : undefined;
        if (!current || !binding || !runtime) return unavailable(execution.call, "mcp_run_binding_unavailable");
        let dispatched = false;
        try {
          const raw = await dispatchMcpTool({
            arguments: execution.call.arguments,
            // Entitlement was checked at admission. The accepted runtime is
            // started on demand, and it refuses a definition that changed since.
            assertCurrent: async () => {
              if (!await runtime().ensureAcceptedGeneration(binding.runtimeGenerationId)) throw mcpDispatchError("mcp_runtime_unavailable");
            },
            callTool: (call) => runtime().callTool(call),
            generationId: binding.runtimeGenerationId,
            onDispatch: () => { dispatched = true; },
            route: current,
            signal: execution.signal
          });
          return mcpToolExecutionResult(execution.call, raw);
        } catch (error) {
          // A write refused before it was sent has a known outcome; a read-only call fails for the batch to try again.
          if (!readOnly && !dispatched && !execution.signal.aborted) return notSent(execution.call, error);
          throw error;
        }
      }
    });
  };
  for (const definition of mcpRunTools(snapshot)) addTool(definition);

  const materialize = input.services.mcp?.materialize;
  const appendEpoch = input.services.repository.appendMcpDiscoveryEpoch;
  if (!discovery || !materialize || !appendEpoch || !input.services.mcp) return undefined;
  const filterTools = input.services.mcp.filterTools;
  const budgets = toolRunBudgetsForRequest(request);
  let queue: Promise<unknown> = Promise.resolve();
  add({
    activity: () => ({ origin: "discovery", serverName: "Auto tools" }),
    definition: mcpFindToolsTool,
    effects: "none",
    // The listing comes from the run's own frozen catalog, not from a server: the run owns it.
    observationSource: "workspace",
    execute: (execution) => {
      // Discovery calls of one batch run one after another: each epoch builds on the last.
      const run = async (): Promise<ToolExecutionResult> => {
        if (!discovery) return unavailable(execution.call, "mcp_discovery_not_available");
        const executed = await executeDurableMcpDiscovery({
          activeDiscovery: discovery,
          ...(snapshot ? { activeSnapshot: snapshot } : {}),
          appendEpoch: appendEpoch.bind(input.services.repository),
          call: execution.call,
          filterTools,
          materialize,
          maxResults: budgets.maxMcpToolsPerDiscovery,
          modelRunToolCallId: execution.persistedToolCallId,
          roundIndex: execution.round,
          runId: input.runId,
          signal: execution.signal,
          userId: input.userId
        });
        snapshot = executed.snapshot;
        discovery = executed.discovery;
        // The accepted bindings of newly loaded servers (their rows, written with the epoch), then their tools.
        if (input.loadMcpBindingRows) {
          for (const [serverId, binding] of engineSnapshotMcpBindings(snapshot, await input.loadMcpBindingRows())) {
            input.mcpBindings.set(serverId, binding);
          }
        }
        for (const definition of mcpRunTools(snapshot)) if (!tools.has(definition.name)) addTool(definition);
        return executed.toolResult;
      };
      const next = queue.then(run, run);
      queue = next.catch(() => undefined);
      return next;
    }
  });
  // Exactly that tool, by its name in the frozen catalog the model's `find_tools` searches; nothing outside it.
  return (name, id) => discovery?.catalog.servers.some((server) => server.tools.some((tool) => tool.namespacedName === name))
    ? { arguments: { query: `select:${name}` }, id, name: MCP_FIND_TOOLS_NAME } : undefined;
}

/**
 * The bindings of a snapshot's servers, by server, from the run's rows: the
 * row of the runtime generation whose fingerprint is the server's. Admission
 * and every discovery epoch write those rows with the run, so a server Auto
 * loaded mid-run is bound like one admission bound.
 */
export function engineSnapshotMcpBindings(snapshot: McpRunPlanSnapshot | undefined,
  rows: readonly EngineMcpBindingRow[]): Map<string, EngineMcpBinding> {
  const byFingerprint = acceptedRowsByFingerprint(rows);
  const result = new Map<string, EngineMcpBinding>();
  for (const server of snapshot?.servers ?? []) {
    const row = byFingerprint.get(server.fingerprint);
    if (row) result.set(server.serverId, { fingerprint: server.fingerprint, mcpRunBindingId: row.id, runtimeGenerationId: row.runtimeGenerationId });
  }
  return result;
}

/** The rows of accepted runtime generations, by fingerprint. */
function acceptedRowsByFingerprint(rows: readonly EngineMcpBindingRow[]): Map<string, Readonly<{ id: string; runtimeGenerationId: string }>> {
  return new Map(rows.flatMap((row) => row.runtimeGenerationId
    ? [[row.runtimeGenerationFingerprint, { id: row.id, runtimeGenerationId: row.runtimeGenerationId }] as const] : []));
}

/** The accepted bindings of a run, by server, from its `McpRunBinding` rows. */
export function engineMcpBindings(
  bindings: readonly McpRunPlanBinding[],
  rows: readonly EngineMcpBindingRow[]
): Map<string, EngineMcpBinding> {
  const byFingerprint = acceptedRowsByFingerprint(rows);
  const result = new Map<string, EngineMcpBinding>();
  for (const binding of bindings) {
    const row = byFingerprint.get(binding.fingerprint);
    if (row && row.runtimeGenerationId === binding.runtimeGenerationId) {
      result.set(binding.serverId, { fingerprint: binding.fingerprint, mcpRunBindingId: row.id,
        runtimeGenerationId: binding.runtimeGenerationId });
    }
  }
  return result;
}
