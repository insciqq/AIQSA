/**
 * Opt-in, paid, bounded qualification of three prod-1209 changes on a DISPOSABLE stand. Never a default lane: it runs
 * only with AIQSA_FEATURES_PAID_E2E=DISPOSABLE, and each test skips with a reason when its own keys are absent. Run one
 * test at a time with one worker (`--grep "<title>" --workers=1`); the tests are independent and nothing retries (a
 * retry would pay again).
 *
 * The answer model is one codex-lb model through custom setup (CODEX_LB_API_KEY, CODEX_LB_BASE_URL — the Codex root
 * ending in `/backend-api/codex`), declared with image input; AIQSA_FEATURES_CODEX_MODEL names it (the production case
 * of test 2 was GPT-6.2 Sol), and a stand whose endpoint does not list that model fails instead of answering on another
 * one. An earlier run's "Prod 1209 model" on the stand is reused, so a later `--grep` pays no second setup.
 *
 * 1. "generated image is shown to the model" (codex keys + GEMINI_API_KEY): Gemini's gemini-3.1-flash-image comes from
 *    `quickSetupConnection` (an enabled, checked Gemini connection is reused) and is published as the default image
 *    model without parameters, the account's own image choice cleared; one turn asks for a simple image at the default
 *    size. Oracles: the run is `complete`, exactly one `generate_image` call is `complete`, and its stored result says
 *    `pixels_attached: true` (`lib/server/images/service.ts`).
 *    Paid calls: Gemini Quick Setup's checks only when the stand has no Gemini connection, one image-model check only
 *    when its generation is unverified; one answer turn of about two codex-lb rounds and one Gemini image generation.
 * 2. "past-chat search is not repeated" (codex keys + OPENROUTER_API_KEY): the past-chat embedding and reranker roles on
 *    OpenRouter (`support/pastChatSearchRoles.ts`), Memory and past-chat search switched on, the note emptied. Two
 *    ordinary earlier chats each hold one made-up fact and are indexed as `memory-note-paid.spec.ts` prepares its past
 *    chats. In a new chat, turn 1 asks about the first earlier chat's work, turns 2–4 are small follow-ups on the answer
 *    already in this chat, and turn 5 asks about the second earlier chat's work. Oracles: each run's tool calls in the
 *    database — turns 1 and 5 call `search_past_chats` at least once; turns 2, 3 and 4 call neither `search_past_chats`
 *    nor `read_past_chat`. The follow-up checks are soft, so one run reports every turn.
 *    Paid calls: OpenRouter Quick Setup or helper-model checks only when the stand lacks them; seven answer turns
 *    (two in the earlier chats, five in the new one; turns 1 and 5 about two or three rounds, the others one); the
 *    passages' embeddings, and one query embedding and at most one rerank per search. Restoring roles that were on
 *    other models re-embeds the stand's index with them.
 * 3. "a large image survives the next turn" (codex keys only): a synthetic, non-flat 7710×4337 PNG, made here and kept
 *    under 4 MiB so a later turn still carries it with its request (`withConversationPixels` in
 *    `lib/server/images/service.ts`), is uploaded with turn 1, which asks about it; turn 2 is a text-only follow-up.
 *    Oracles: both runs are `complete` with no error payload; the summary names each run's status and error code, so
 *    the spec also reproduces the failure on code without the fix.
 *    Paid calls: two answer turns of one codex-lb round each.
 *
 * Shared setup: codex-lb discovery and the model's checks on a first setup only.
 *
 * Oracles are persisted state, never the model's wording. Prompts, answers, image bytes and identifiers are never
 * printed: each test attaches and prints one summary of counts, states, codes, dimensions, model names and durations.
 * Each test restores what it changed (the image role and choice; the note, the Memory switches and the past-chat roles)
 * and deletes its chats; connections stay on the stand like the other paid specs' connections.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { PrismaClient, type ModelRun } from "@prisma/client";
import { expect, test, type APIRequestContext, type TestInfo } from "@playwright/test";
import sharp from "sharp";
import type { AdminImageModelCandidate, AdminSystemModelPolicyResponse } from "../../lib/contracts/adminSystemModelPolicy";
import { decodeCatalogResponse, type CatalogModel } from "../../lib/contracts/catalog";
import type { ImageGenerationParameters } from "../../lib/contracts/imageGeneration";
import type { MemoryNote, MemorySwitches } from "../../lib/contracts/memoryNote";
import { READ_PAST_CHAT_TOOL_NAME, SEARCH_PAST_CHATS_TOOL_NAME } from "../../lib/contracts/pastChats";
import type { ContentBlock } from "../../lib/domain/content";
import { journeyRunParams, modelInConnection, readConnections, type JourneyConnection } from "../../scripts/context-compaction-journey-support";
import { deleteOwnedChatPermanently } from "./support/chatCleanup";
import { authenticateWithLocalToken } from "./support/localAuth";
import {
  newExcludedChat, paidEnv, pollUntil, PAID_SETUP_TIMEOUT_MS, PAID_TURN_TIMEOUT_MS, quickSetupConnection, setupCodexLbAnswerModel,
  waitForCatalogModel
} from "./support/paidProviders";
import { readSystemModelPolicy, savePastChatSearchRoles, setupPastChatSearchRoles } from "./support/pastChatSearchRoles";

const enabled = process.env.AIQSA_FEATURES_PAID_E2E === "DISPOSABLE";
const codexConfigured = Boolean(paidEnv("CODEX_LB_API_KEY") && paidEnv("CODEX_LB_BASE_URL"));

test.skip(!enabled, "paid: requires AIQSA_FEATURES_PAID_E2E=DISPOSABLE on a disposable stand");
test.skip(!codexConfigured, "paid: requires CODEX_LB_API_KEY and CODEX_LB_BASE_URL");
// Independent tests: a failure must not skip the rest, and a retry would pay again.
test.describe.configure({ mode: "default", retries: 0 });
// Traces, screenshots and videos would hold prompts and answers.
test.use({ trace: "off", screenshot: "off", video: "off" });

let prismaClient: PrismaClient | null = null;
/** Created on first use, so listing this file never loads database settings. */
const db = (): PrismaClient => prismaClient ??= new PrismaClient();
test.afterAll(async () => { await prismaClient?.$disconnect(); });

const LABEL = "Prod 1209";
/** Enough for a tool call or two and a short answer at the lowest reasoning effort. */
const MAX_OUTPUT_TOKENS = 2_048;
const ACTIVE_RUN_STATUSES = ["preparing", "queued", "streaming", "in_progress"];
const IMAGE_TOOL_NAME = "generate_image";
/** The cheapest Gemini image model; this spec uses its default size. */
const GEMINI_IMAGE_MODEL = "gemini-3.1-flash-image";
const INDEX_WAIT_MS = 60_000;
/** The production case: over the 30000-patch provider bound (`lib/server/uploads/providerImageFit.ts`). */
const LARGE_IMAGE = { height: 4_337, width: 7_710 } as const;
/** Under the room a later turn leaves an earlier image (about 6 MiB without Workspace), so turn 2 carries it. */
const LARGE_IMAGE_MAX_BYTES = 4 * 1024 * 1024;

type Summary = Record<string, unknown>;
type AnswerModel = Readonly<{ connectionId: string; imageInput: boolean; modelId: string; params: Record<string, unknown>;
  upstreamModelId: string | null }>;

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const safeCode = (value: unknown): string | null => typeof value === "string" && /^[a-z][a-z0-9_]{0,63}$/u.test(value) ? value : null;
const runCode = (run: ModelRun): string | null => safeCode((run.errorPayload as { code?: unknown } | null)?.code);
const runState = (run: ModelRun) => ({ status: run.status, code: runCode(run), errorPayload: run.errorPayload !== null });

/** The stand must be the disposable target before anything is changed on it. */
function disposableTarget(): void {
  execFileSync(process.execPath, ["--import", "tsx", "scripts/stateful-test-target.ts"], { stdio: "pipe" });
}

async function report(testInfo: TestInfo, name: string, summary: Summary): Promise<void> {
  await testInfo.attach(`${name}.json`, { body: JSON.stringify(summary, null, 2), contentType: "application/json" });
  console.log(`${name} ${JSON.stringify(summary)}`);
}

// ---------------------------------------------------------------------------
// The answer model

function answerModelOf(model: CatalogModel): AnswerModel {
  return { connectionId: model.provider, imageInput: model.capabilities.imageInput, modelId: model.modelId,
    params: journeyRunParams(model, MAX_OUTPUT_TOKENS), upstreamModelId: model.upstreamModelId ?? null };
}

let sharedModel: AnswerModel | null = null;

/**
 * An earlier run's codex-lb model of this spec on the stand, else a new custom setup with image input. The model named by
 * AIQSA_FEATURES_CODEX_MODEL must be the one that answers: the setup helper's fallback to another model fails here.
 */
async function answerModel(request: APIRequestContext, summary: Summary): Promise<AnswerModel> {
  const wanted = paidEnv("AIQSA_FEATURES_CODEX_MODEL");
  if (!sharedModel) {
    const catalog = decodeCatalogResponse(await (await request.get("/api/me/catalog")).json());
    const earlier = catalog?.models.find((candidate) => candidate.displayName.startsWith(`${LABEL} model `) &&
      candidate.capabilities.toolCalling && candidate.capabilities.imageInput && (!wanted || candidate.upstreamModelId === wanted));
    summary.answerModelReused = Boolean(earlier);
    if (earlier) sharedModel = answerModelOf(earlier);
    else {
      const setup = await setupCodexLbAnswerModel(request, { label: LABEL, nativeSearch: false, preferredModel: wanted, vision: true });
      const model = await waitForCatalogModel(request, setup.connectionId, (candidate) => candidate.modelId === setup.modelId);
      sharedModel = { ...answerModelOf(model), upstreamModelId: setup.upstreamModelId };
    }
  }
  summary.answerModel = sharedModel.upstreamModelId;
  summary.answerModelImageInput = sharedModel.imageInput;
  if (wanted) expect(sharedModel.upstreamModelId, "the answer model is the one AIQSA_FEATURES_CODEX_MODEL names").toBe(wanted);
  return sharedModel;
}

// ---------------------------------------------------------------------------
// Turns

const toolCallSelect = { result: true, state: true, toolName: true } as const;
type ToolCall = Readonly<{ result: unknown; state: string; toolName: string }>;
type Turn = Readonly<{ calls: ToolCall[]; durationMs: number; run: ModelRun }>;

/**
 * One turn through the ordinary send route on the answer model, without MCP, Skills, Search or the Workspace; returns
 * the settled run (unasserted) and its tool calls in order. A refused send is written to `refused` before it fails the test.
 */
async function apiTurn(request: APIRequestContext, chatId: string, model: AnswerModel, blocks: readonly ContentBlock[],
  refused?: Summary): Promise<Turn> {
  const earlier = (await db().modelRun.findMany({ select: { id: true }, where: { chatId } })).map((run) => run.id);
  const chat = await db().chat.findUniqueOrThrow({ where: { id: chatId }, select: { activeLeafMessageId: true } });
  const started = Date.now();
  const response = await request.post(`/api/chats/${chatId}/messages`, { timeout: PAID_TURN_TIMEOUT_MS, data: {
    content: { blocks }, expectedActiveLeafId: chat.activeLeafMessageId, mcp: { mode: "off" }, modelId: model.modelId,
    params: model.params, provider: model.connectionId, searchPlan: { mode: "all_selected", optionIds: [] }, skills: { mode: "off" },
    timeZone: "UTC", workspace: { enabled: false }
  } });
  const code = response.ok() ? null : safeCode((await response.json().catch(() => null) as { error?: unknown } | null)?.error);
  if (!response.ok() && refused) Object.assign(refused, { refusedHttpStatus: response.status(), code });
  expect(response.ok(), `the paid turn is accepted (${response.status()} ${code ?? ""})`).toBe(true);
  await response.body();
  const admitted = await pollUntil(60_000, async () => db().modelRun.findFirst({ orderBy: { createdAt: "desc" },
    where: { chatId, id: { notIn: earlier } } }), "prod_1209_run_not_admitted");
  const run = await pollUntil(PAID_TURN_TIMEOUT_MS, async () => {
    const current = await db().modelRun.findUniqueOrThrow({ where: { id: admitted.id } });
    return ACTIVE_RUN_STATUSES.includes(current.status) ? null : current;
  }, "prod_1209_turn_timeout");
  const calls = await db().modelRunToolCall.findMany({ orderBy: [{ roundIndex: "asc" }, { ordinal: "asc" }], select: toolCallSelect,
    where: { modelRunId: run.id } });
  return { calls, durationMs: Date.now() - started, run };
}

const text = (value: string): ContentBlock[] => [{ text: value, type: "text" }];
const callsOf = (turn: Turn, toolName: string) => turn.calls.filter((call) => call.toolName === toolName);

/** Content-free facts of a turn: its state, its tools in order and how long it took. */
function turnFacts(turn: Turn): Summary {
  return { ...runState(turn.run), durationMs: turn.durationMs, tools: turn.calls.map((call) => `${call.toolName}:${call.state}`) };
}

// ---------------------------------------------------------------------------
// 1. The generated image is shown to the model

type ImageRole = Readonly<{
  imageProviderModelId: string | null;
  imageModels: ReadonlyArray<Readonly<{ providerModelId: string; parameters: ImageGenerationParameters }>>;
}>;

async function systemModelPolicy(request: APIRequestContext): Promise<AdminSystemModelPolicyResponse["systemModelPolicy"]> {
  const response = await request.get("/api/admin/providers/system-model-policy");
  expect(response.ok(), `the system model policy is readable (${response.status()})`).toBe(true);
  return (await response.json() as AdminSystemModelPolicyResponse).systemModelPolicy;
}

async function imageCandidate(request: APIRequestContext, providerModelId: string): Promise<AdminImageModelCandidate | null> {
  return (await systemModelPolicy(request)).imageCandidates?.find((candidate) => candidate.id === providerModelId) ?? null;
}

async function settledConnection(request: APIRequestContext, connectionId: string): Promise<JourneyConnection> {
  return pollUntil(PAID_SETUP_TIMEOUT_MS, async () => {
    const found = readConnections(await (await request.get("/api/admin/providers")).json())?.find((candidate) => candidate.id === connectionId);
    return found && !found.checkRunning ? found : null;
  }, "gemini_checks_timeout");
}

/** The Gemini image deployment with verified generation; only that model is rechecked when it is unverified. */
async function geminiImageModel(request: APIRequestContext, summary: Summary): Promise<string> {
  const connectionId = await quickSetupConnection(request, "gemini", paidEnv("GEMINI_API_KEY")!, /flash/iu);
  const connection = await settledConnection(request, connectionId);
  const model = modelInConnection(connection, GEMINI_IMAGE_MODEL);
  expect(model, `${GEMINI_IMAGE_MODEL} is on the Gemini connection`).toBeTruthy();
  expect(model!.enabled, `${GEMINI_IMAGE_MODEL} is enabled`).toBe(true);
  let candidate = await imageCandidate(request, model!.id);
  summary.imageModelRecheck = !candidate?.generation;
  if (!candidate?.generation) {
    expect(connection.defaultCredentialId, "the Gemini connection has a default key").toBeTruthy();
    const started = await request.post(`/api/admin/providers/${encodeURIComponent(connectionId)}/actions`, { timeout: PAID_SETUP_TIMEOUT_MS,
      data: { action: "check_models", credentialId: connection.defaultCredentialId, modelIds: [model!.id] } });
    expect(started.ok(), `the image model check starts (${started.status()})`).toBe(true);
    await settledConnection(request, connectionId);
    candidate = await imageCandidate(request, model!.id);
  }
  summary.imageModelGenerationVerified = candidate?.generation ?? false;
  expect(candidate?.generation, `${GEMINI_IMAGE_MODEL} has verified generation`).toBe(true);
  return model!.id;
}

async function saveImageRole(request: APIRequestContext, role: ImageRole): Promise<void> {
  const { version } = (await systemModelPolicy(request)).policy;
  const response = await request.patch("/api/admin/providers/system-model-policy", { timeout: PAID_SETUP_TIMEOUT_MS, data: {
    expectedVersion: version, imageProviderModelId: role.imageProviderModelId, imageModels: role.imageModels
  } });
  expect(response.ok(), `the Image generation role is saved (${response.status()})`).toBe(true);
}

/** Publishes the model as the default without parameters, keeping the other published models; returns the previous role. */
async function publishDefaultImageModel(request: APIRequestContext, providerModelId: string): Promise<ImageRole> {
  const { policy } = await systemModelPolicy(request);
  const previous: ImageRole = { imageProviderModelId: policy.imageModel?.id ?? null,
    imageModels: (policy.imageModels ?? []).map((model) => ({ providerModelId: model.id, parameters: model.parameters })) };
  await saveImageRole(request, { imageProviderModelId: providerModelId, imageModels: [
    ...previous.imageModels.filter((entry) => entry.providerModelId !== providerModelId), { providerModelId, parameters: {} }
  ] });
  expect((await systemModelPolicy(request)).policy.imageModel?.id, "the Gemini image model is the default").toBe(providerModelId);
  return previous;
}

/** The `generate_image` result value the model read, from the call's persisted result. */
function imageResultValue(call: ToolCall): Record<string, unknown> | null {
  const content = record(call.result) && Array.isArray(call.result.content) ? call.result.content : [];
  for (const part of content) {
    if (record(part) && part.type === "json" && record(part.value)) return part.value;
  }
  return null;
}

const IMAGE_PROMPT = "Use the image generation tool exactly once, with empty image_ids and no parameters, to create a new image: " +
  "one red circle on a plain white background. Do not call any other tool. Then reply in one short sentence whether the image matches the request.";

test("generated image is shown to the model", async ({ request }, testInfo) => {
  test.skip(!paidEnv("GEMINI_API_KEY"), "paid: requires GEMINI_API_KEY");
  test.setTimeout(1_800_000);
  disposableTarget();
  await authenticateWithLocalToken(request);
  const summary: Summary = { imageModel: GEMINI_IMAGE_MODEL };
  let chatId: string | null = null;
  let previousRole: ImageRole | null = null;
  let previousChoice: string | null | undefined;
  try {
    const model = await answerModel(request, summary);
    expect(model.imageInput, "the answer model takes image input").toBe(true);
    const imageModelId = await geminiImageModel(request, summary);
    previousRole = await publishDefaultImageModel(request, imageModelId);
    // The run follows the organization default, whatever the account chose before.
    const choice = await request.get("/api/me/image-models");
    expect(choice.ok()).toBe(true);
    previousChoice = (await choice.json() as { imageModel: { selectedId: string | null } }).imageModel.selectedId;
    if (previousChoice !== null) {
      const cleared = await request.patch("/api/me/image-models", { data: { providerModelId: null } });
      expect(cleared.ok(), `the personal image choice is cleared (${cleared.status()})`).toBe(true);
    }

    chatId = await newExcludedChat(request, `${LABEL} image ${randomUUID().slice(0, 8)}`);
    const turn = await apiTurn(request, chatId, model, text(IMAGE_PROMPT));
    const binding = await db().providerRunBinding.findFirst({ where: { modelRunId: turn.run.id, bindingKey: "image" },
      select: { providerModelId: true } });
    const imageCalls = callsOf(turn, IMAGE_TOOL_NAME);
    const values = imageCalls.map(imageResultValue);
    Object.assign(summary, turnFacts(turn), {
      imageBindingIsGemini: binding?.providerModelId === imageModelId,
      imageCalls: imageCalls.map((call, index) => ({ state: call.state, code: safeCode(record(call.result) ? call.result.code : null),
        pixelsAttached: values[index]?.pixels_attached ?? null,
        width: typeof values[index]?.width === "number" ? values[index]!.width : null,
        height: typeof values[index]?.height === "number" ? values[index]!.height : null })),
      imageUsageRows: await db().usageEvent.count({ where: { modelRunId: turn.run.id, imageGeneration: true } })
    });
    expect(turn.run.status, `the run completes (${runCode(turn.run) ?? turn.run.status})`).toBe("complete");
    // Counts and booleans only: a failed matcher prints what it received.
    expect(imageCalls.length, "exactly one generate_image call").toBe(1);
    expect(imageCalls[0]!.state, "the generate_image call completed").toBe("complete");
    expect(values[0]?.pixels_attached === true, "its stored result says the pixels were attached").toBe(true);
  } finally {
    if (chatId) await deleteOwnedChatPermanently(request, chatId, { timeout: 60_000 }).catch(() => { summary.chatCleanup = "failed"; });
    if (previousChoice) {
      await request.patch("/api/me/image-models", { data: { providerModelId: previousChoice } })
        .then((response) => { if (!response.ok()) summary.imageChoiceRestore = response.status(); })
        .catch(() => { summary.imageChoiceRestore = "failed"; });
    }
    // A default of null admits no published models; such a legacy state is left as published here.
    if (previousRole && (previousRole.imageProviderModelId !== null || previousRole.imageModels.length === 0)) {
      await saveImageRole(request, previousRole).catch(() => { summary.imageRoleRestore = "failed"; });
    } else if (previousRole) summary.imageRoleRestore = "skipped_legacy_publication";
    await report(testInfo, "prod_1209_generated_image_summary", summary);
  }
});

// ---------------------------------------------------------------------------
// 2. Past-chat search is not repeated inside a chat

async function readNote(request: APIRequestContext): Promise<MemoryNote> {
  const response = await request.get("/api/me/memory/note");
  expect(response.ok(), `the note is read (${response.status()})`).toBe(true);
  return await response.json() as MemoryNote;
}

/** Saves `value` as the whole note, as Settings › Memory does, unless it already is. */
async function writeNote(request: APIRequestContext, value: string): Promise<void> {
  const current = await readNote(request);
  if (current.text === value) return;
  const response = await request.put("/api/me/memory/note", { data: { revision: current.revision, text: value } });
  expect(response.ok(), `the note is saved (${response.status()})`).toBe(true);
}

async function patchSwitches(request: APIRequestContext, switches: Partial<MemorySwitches>): Promise<void> {
  const response = await request.patch("/api/me/memory/preferences", { data: switches });
  expect(response.ok(), `the Memory switches are saved (${response.status()})`).toBe(true);
}

async function newOrdinaryChat(request: APIRequestContext, chats: Set<string>, title: string): Promise<string> {
  const created = await request.post("/api/chats", { data: { title } });
  expect(created.ok(), `the chat is created (${created.status()})`).toBe(true);
  const chatId = (await created.json() as { chat: { id: string } }).chat.id;
  chats.add(chatId);
  return chatId;
}

/** Waits until past-chat search has the chat's passages, as memory-note-paid.spec.ts does; returns content-free facts. */
async function indexed(chatId: string): Promise<Summary> {
  const started = Date.now();
  const passages = await pollUntil(INDEX_WAIT_MS, async () => {
    const count = await db().chatSearchPassage.count({ where: { chatId } });
    return count > 0 ? count : null;
  }, "prod_1209_chat_not_indexed");
  const embedded = await db().$queryRaw<Array<{ count: number }>>`
    SELECT count(*)::int AS "count" FROM "ChatSearchPassage" WHERE "chatId" = ${chatId} AND "embedding" IS NOT NULL`;
  return { embeddedPassages: embedded[0]?.count ?? 0, passages, searchableAfterMs: Date.now() - started };
}

// Ordinary work the model answers, not a request to keep anything; each holds one made-up fact.
const EARLIER_FIRST = "Draft a three-line kickoff note for the tiling project Halvard-9173: the vendor is Brightmoor Tiles, " +
  "delivery in week 37, site lead Oskar.";
const EARLIER_SECOND = "Write a two-line status update for the greenhouse sensor pilot GH-5528: 14 sensors installed, " +
  "calibration on Tuesday, contact Ilse.";
const NEW_CHAT_TURNS = [
  { expect: "search", text: "In an earlier chat we drafted a kickoff note for the tiling project Halvard-9173. Which vendor did we pick there?" },
  { expect: "none", text: "Say that again in one short sentence." },
  { expect: "none", text: "Now make that sentence more formal." },
  { expect: "none", text: "Translate your last sentence into German." },
  { expect: "search", text: "In another earlier chat I wrote a status update on the greenhouse sensor pilot GH-5528. How many sensors did it have?" }
] as const;

test("past-chat search is not repeated", async ({ request }, testInfo) => {
  test.skip(!paidEnv("OPENROUTER_API_KEY"), "paid: requires OPENROUTER_API_KEY");
  test.setTimeout(2_400_000);
  disposableTarget();
  await authenticateWithLocalToken(request);
  const summary: Summary = {};
  const chats = new Set<string>();
  let originalNote: string | null = null;
  let originalSwitches: MemorySwitches | null = null;
  let originalRoles: { embedding: string | null; reranker: string | null } | null = null;
  let roles: { embedding: string; reranker: string } | null = null;
  try {
    const model = await answerModel(request, summary);
    const policy = (await readSystemModelPolicy(request)).policy;
    originalRoles = { embedding: policy.embeddingModel?.id ?? null, reranker: policy.rerankerModel?.id ?? null };
    const setup = await setupPastChatSearchRoles(request, paidEnv("OPENROUTER_API_KEY")!);
    roles = { embedding: setup.embeddingModelId, reranker: setup.rerankerModelId };
    summary.roles = setup.evidence;
    const switches = await (await request.get("/api/me/memory/preferences")).json() as MemorySwitches;
    originalSwitches = switches;
    if (!switches.memoryEnabled || !switches.pastChatSearchEnabled) await patchSwitches(request, { memoryEnabled: true, pastChatSearchEnabled: true });
    summary.switchesWereOn = switches.memoryEnabled && switches.pastChatSearchEnabled;
    originalNote = (await readNote(request)).text;
    await writeNote(request, "");

    // Two ordinary earlier chats, each indexed for past-chat search.
    const earlier: Summary[] = [];
    for (const [index, prompt] of [EARLIER_FIRST, EARLIER_SECOND].entries()) {
      const chatId = await newOrdinaryChat(request, chats, `${LABEL} earlier ${index + 1} ${randomUUID().slice(0, 8)}`);
      const turn = await apiTurn(request, chatId, model, text(prompt));
      earlier.push(turnFacts(turn));
      expect(turn.run.status, `earlier chat ${index + 1} is answered (${runCode(turn.run) ?? turn.run.status})`).toBe("complete");
      earlier[index]!.index = await indexed(chatId);
    }
    summary.earlier = earlier;
    // The facts must be found in the earlier chats, never in the note: a note change the model made anyway is undone.
    summary.noteClearedAfterEarlierChats = (await readNote(request)).text !== "";
    await writeNote(request, "");

    const chatId = await newOrdinaryChat(request, chats, `${LABEL} follow-ups ${randomUUID().slice(0, 8)}`);
    const turns: Summary[] = [];
    summary.turns = turns;
    for (const [index, step] of NEW_CHAT_TURNS.entries()) {
      const turn = await apiTurn(request, chatId, model, text(step.text));
      const searches = callsOf(turn, SEARCH_PAST_CHATS_TOOL_NAME).length;
      const reads = callsOf(turn, READ_PAST_CHAT_TOOL_NAME).length;
      turns.push({ turn: index + 1, expected: step.expect, ...turnFacts(turn), searches, reads });
      expect(turn.run.status, `turn ${index + 1} completes (${runCode(turn.run) ?? turn.run.status})`).toBe("complete");
      if (step.expect === "search") {
        expect.soft(searches, `turn ${index + 1} searches past chats`).toBeGreaterThan(0);
      } else {
        expect.soft(searches, `turn ${index + 1} does not search past chats again`).toBe(0);
        expect.soft(reads, `turn ${index + 1} does not read a past chat again`).toBe(0);
      }
    }
  } finally {
    for (const chatId of chats) {
      await deleteOwnedChatPermanently(request, chatId, { timeout: 60_000 }).catch(() => { summary.chatCleanup = "failed"; });
    }
    if (originalNote !== null) await writeNote(request, originalNote).catch(() => { summary.noteRestore = "failed"; });
    if (originalSwitches && summary.switchesWereOn === false) {
      await patchSwitches(request, { memoryEnabled: originalSwitches.memoryEnabled, pastChatSearchEnabled: originalSwitches.pastChatSearchEnabled })
        .catch(() => { summary.switchesRestore = "failed"; });
    }
    if (originalRoles && roles) {
      const changes = {
        ...(originalRoles.embedding === roles.embedding ? {} : { embeddingProviderModelId: originalRoles.embedding }),
        ...(originalRoles.reranker === roles.reranker ? {} : { rerankerProviderModelId: originalRoles.reranker })
      };
      summary.rolesRestored = Object.keys(changes).length;
      if (Object.keys(changes).length > 0) await savePastChatSearchRoles(request, changes).catch(() => { summary.rolesRestore = "failed"; });
    }
    await report(testInfo, "prod_1209_past_chat_repeat_summary", summary);
  }
});

// ---------------------------------------------------------------------------
// 3. A large image survives the next turn

const SHAPE_COLOURS = { circle: [220, 30, 30], disc: [30, 160, 60], square: [250, 210, 20] } as const;

/** A synthetic, non-flat PNG of the production case's size: a two-way gradient with three shapes. */
async function largeSyntheticPng(): Promise<Buffer> {
  const { width, height } = LARGE_IMAGE;
  const pixels = Buffer.alloc(width * height * 3);
  const circle = { x: width * 0.3, y: height * 0.5, r: height * 0.3 };
  const square = { x0: width * 0.55, x1: width * 0.55 + height * 0.35, y0: height * 0.2, y1: height * 0.55 };
  const disc = { x: width * 0.8, y: height * 0.75, r: height * 0.15 };
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 3;
      const shape = (x - circle.x) ** 2 + (y - circle.y) ** 2 <= circle.r ** 2 ? SHAPE_COLOURS.circle
        : x >= square.x0 && x < square.x1 && y >= square.y0 && y < square.y1 ? SHAPE_COLOURS.square
          : (x - disc.x) ** 2 + (y - disc.y) ** 2 <= disc.r ** 2 ? SHAPE_COLOURS.disc : null;
      pixels[offset] = shape ? shape[0] : 40 + Math.floor(150 * x / width);
      pixels[offset + 1] = shape ? shape[1] : 70 + Math.floor(120 * y / height);
      pixels[offset + 2] = shape ? shape[2] : 200;
    }
  }
  return sharp(pixels, { raw: { channels: 3, height, width } }).png({ compressionLevel: 9 }).toBuffer();
}

async function uploadImage(request: APIRequestContext, bytes: Buffer): Promise<string> {
  const response = await request.post("/api/uploads", { timeout: PAID_SETUP_TIMEOUT_MS, multipart: {
    file: { buffer: bytes, mimeType: "image/png", name: "synthetic-large.png" }
  } });
  const body = await response.json().catch(() => null) as { attachment?: { id?: unknown }; error?: unknown } | null;
  expect(response.ok() && typeof body?.attachment?.id === "string",
    `the large image is uploaded (${response.status()} ${safeCode(body?.error) ?? ""})`).toBe(true);
  return body!.attachment!.id as string;
}

const LARGE_IMAGE_FIRST = "Which shapes and colours does this image show? Answer in one short sentence.";
const LARGE_IMAGE_SECOND = "Which of those shapes is the largest? Answer in one short sentence.";

test("a large image survives the next turn", async ({ request }, testInfo) => {
  test.setTimeout(1_200_000);
  disposableTarget();
  await authenticateWithLocalToken(request);
  const summary: Summary = {};
  let chatId: string | null = null;
  try {
    const model = await answerModel(request, summary);
    expect(model.imageInput, "the answer model takes image input").toBe(true);
    const png = await largeSyntheticPng();
    const meta = await sharp(png).metadata();
    summary.image = { format: meta.format ?? null, width: meta.width ?? null, height: meta.height ?? null, bytes: png.byteLength };
    expect({ format: meta.format, width: meta.width, height: meta.height }).toEqual({ format: "png", ...LARGE_IMAGE });
    expect(png.byteLength, "small enough for a later turn to carry it").toBeLessThanOrEqual(LARGE_IMAGE_MAX_BYTES);

    chatId = await newExcludedChat(request, `${LABEL} large image ${randomUUID().slice(0, 8)}`);
    const attachmentId = await uploadImage(request, png);
    const ready = await pollUntil(PAID_SETUP_TIMEOUT_MS, async () => {
      const row = await db().attachment.findUnique({ where: { id: attachmentId }, select: { status: true } });
      return row && row.status !== "processing" ? row.status : null;
    }, "prod_1209_upload_not_ready");
    summary.uploadStatus = ready;
    expect(ready, "the upload is ready").toBe("ready");

    summary.turn1 = {};
    const first = await apiTurn(request, chatId, model, [{ text: LARGE_IMAGE_FIRST, type: "text" }, { attachmentId, type: "image" }],
      summary.turn1 as Summary);
    summary.turn1 = turnFacts(first);
    summary.turn2 = {};
    const second = await apiTurn(request, chatId, model, text(LARGE_IMAGE_SECOND), summary.turn2 as Summary);
    summary.turn2 = turnFacts(second);
    const states = [first, second].map((turn, index) => `turn ${index + 1}: ${turn.run.status} ${runCode(turn.run) ?? "-"}`).join("; ");
    expect.soft(first.run.status, `turn 1 completes (${states})`).toBe("complete");
    expect.soft(first.run.errorPayload === null, `turn 1 has no error payload (${states})`).toBe(true);
    expect.soft(second.run.status, `turn 2 completes (${states})`).toBe("complete");
    expect.soft(second.run.errorPayload === null, `turn 2 has no error payload (${states})`).toBe(true);
  } finally {
    if (chatId) await deleteOwnedChatPermanently(request, chatId, { timeout: 60_000 }).catch(() => { summary.chatCleanup = "failed"; });
    await report(testInfo, "prod_1209_large_image_summary", summary);
  }
});
