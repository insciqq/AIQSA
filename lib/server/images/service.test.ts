import { createHash } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
import { Prisma, type PrismaClient } from "@prisma/client";
import sharp from "sharp";
import { mixedToolsImagePlan } from "@/tests/support/openRouterTools";
import { captureRunObservation } from "@/tests/support/runObservation";
import { bitmap24, decodedPixels, syntheticTiff, type Rgb } from "@/tests/support/rasterFixtures";
import { imageInputFailure, ImageInputError, imageNotSentFailure } from "./inputError";
import { imageDispatchMustStop } from "./errors";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatAccess } from "../chats/access";
import type { ProviderAttachment, ProviderRunRequest } from "../providers/types";
import type { ProviderHistoryItem } from "../providers/history";
import { projectTranscript, type TranscriptImages, type TranscriptItem } from "../engine/transcript";
import { toolResultOutputText } from "../engine/toolResults";
import { createHeldResultImages } from "../tools/heldResultImages";
import { GENERATED_IMAGE_SEEN_NOTE, GENERATED_IMAGE_UNSEEN_NOTE } from "../tools/imageGeneration";
import { createDirectImageBudget } from "../workspace/directImageView";
import { loadProviderAttachments } from "../runs/runAttachmentMaterialization";
import type { RunAttachmentRecord } from "../runs/runRepositoryContract";
import { StoredObjectTooLargeError, type StorageAdapter } from "../uploads/storage";

const access = vi.hoisted(() => ({ value: null as ChatAccess | null }));
vi.mock("../chats/access", () => ({ resolveChatAccess: vi.fn(async () => access.value) }));
vi.mock("../providers/credentialSecrets", () => ({ decryptProviderCredentialSecret: vi.fn(() => "fixture-secret") }));
// The real provider fit, counted, unless a test makes it fail the way a decoder does or gives the copy it returns.
const fitFault = vi.hoisted(() => ({ value: null as Error | null }));
const fitCopy = vi.hoisted(() => ({ value: null as { bytes: Buffer; height: number; mimeType: string; width: number } | null }));
const fitCalls = vi.hoisted(() => ({ count: 0 }));
vi.mock("../uploads/providerImageFit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../uploads/providerImageFit")>();
  return { ...actual, fitImageForProvider: vi.fn(async (...args: Parameters<typeof actual.fitImageForProvider>) => {
    fitCalls.count += 1;
    if (fitFault.value) throw fitFault.value;
    return fitCopy.value ?? actual.fitImageForProvider(...args);
  }) };
});
// The real preview, unless a test makes it fail the way a decoder or the time limit does.
const previewFault = vi.hoisted(() => ({ value: null as Error | null }));
vi.mock("./rasterPreview", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./rasterPreview")>();
  return { rasterPreview: vi.fn(async (...args: Parameters<typeof actual.rasterPreview>) => {
    if (previewFault.value) throw previewFault.value;
    return actual.rasterPreview(...args);
  }) };
});

const { createPrismaImageGenerationService } = await import("./service");
type ImageGenerationService = import("./service").ImageGenerationService;
type GeneratedImageView = import("./service").GeneratedImageView;

type Row = { id: string; byteSize: number; checksum: string | null; fileName: string; mimeType: string; storageKey: string;
  kind: string; status: string; savedAt: Date | null; userId: string | null };

const USER = "user-1";
const personal: ChatAccess = { userId: USER };

function bytes(id: string, size = 16): Buffer {
  return Buffer.alloc(size, id);
}

function row(id: string, overrides: Partial<Row> = {}): Row {
  const body = bytes(id, overrides.byteSize);
  return { id, byteSize: body.byteLength, checksum: createHash("sha256").update(body).digest("hex"), fileName: `${id}.png`,
    mimeType: "image/png", storageKey: `key-${id}`, kind: "image", status: "ready", savedAt: null, userId: USER, ...overrides };
}

function current(id: string, kind = "image"): ProviderAttachment {
  const body = bytes(id);
  return { id, kind, status: "ready", byteSize: body.byteLength, fileName: `${id}.bin`, mimeType: kind === "image" ? "image/png" : "application/pdf",
    metadata: {}, extractedText: null, base64Data: body.toString("base64"), dataUrl: `data:image/png;base64,${body.toString("base64")}` };
}

function harness(rows: Row[], bodies: Record<string, Buffer> = {}) {
  const findMany = vi.fn(async ({ where }: { where: { id: { in: string[] }; kind: string; status: string; savedAt: null; userId: string } }) =>
    rows.filter((entry) => where.id.in.includes(entry.id) && entry.kind === where.kind && entry.status === where.status &&
      entry.savedAt === null && entry.userId === where.userId));
  const getObject = vi.fn(async (storageKey: string) => {
    const entry = rows.find((candidate) => candidate.storageKey === storageKey)!;
    return { body: bodies[entry.id] ?? bytes(entry.id, entry.byteSize), contentType: entry.mimeType };
  });
  const service = createPrismaImageGenerationService({ attachment: { findMany } } as unknown as PrismaClient,
    { getObject } as unknown as StorageAdapter);
  return { findMany, getObject, service };
}

function request(attachments: ProviderAttachment[], history: Array<{ id: string; messageId: string }>, overrides: Partial<ProviderRunRequest> = {}): ProviderRunRequest {
  return {
    attachmentIds: attachments.map((attachment) => attachment.id),
    attachments,
    chatId: "chat-1",
    content: { blocks: [{ type: "text", text: "What is on the latest screenshot?" }] },
    imageReferences: [
      ...history.map(({ id, messageId }) => ({ attachmentId: id, messageId, fileName: `${id}.png`, origin: "upload" as const })),
      ...attachments.filter((attachment) => attachment.kind === "image").map((attachment) => ({
        attachmentId: attachment.id, messageId: "current-user-message", fileName: attachment.fileName, origin: "upload" as const }))
    ],
    modelCapabilities: { vision: true, pdf: true, nativePdfInput: false, nativeSearch: false, reasoning: false },
    modelId: "vision-model",
    params: {},
    prompt: { developer: null, system: "Base system." },
    provider: "openai",
    searchPlan: { mode: "all_selected", options: [] },
    toolMode: "auto",
    ...overrides
  };
}

const history = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `h${index + 1}`, messageId: `m${index + 1}` }));
const ids = (result: ProviderRunRequest) => result.attachments.map((attachment) => attachment.id);
const system = (result: ProviderRunRequest) => result.prompt.system!.split("\n\n").at(-1)!;

describe("withConversationPixels", () => {
  beforeEach(() => { access.value = personal; });

  it("attaches only the newest earlier image before a fresh current image", async () => {
    const earlier = history(3);
    const { findMany, service } = harness(earlier.map(({ id }) => row(id)));
    const result = await service.withConversationPixels(request([current("c1")], earlier), USER);

    expect(findMany.mock.calls[0]![0].where.id.in).toEqual(["h3"]);
    expect(ids(result)).toEqual(["h3", "c1"]);
    expect(result.attachments.map((attachment) => attachment.imageProvenance)).toEqual([
      { role: "earlier_message", messageId: "m3" }, { role: "current_message" }
    ]);
    // The line holds for this request only, so it is recorded as turn guidance too.
    expect(result.prompt.system).toBe(`Base system.\n\n${system(result)}`);
    expect(result.prompt.turnGuidance).toEqual([system(result)]);
  });

  it("keeps up to four earlier images, oldest first, when the current message has none", async () => {
    const earlier = history(6);
    const { findMany, service } = harness(earlier.map(({ id }) => row(id)));
    const result = await service.withConversationPixels(request([], earlier), USER);

    expect(findMany.mock.calls[0]![0].where.id.in).toEqual(["h3", "h4", "h5", "h6"]);
    expect(ids(result)).toEqual(["h3", "h4", "h5", "h6"]);
    expect(result.attachments.every((attachment) => attachment.imageProvenance?.role === "earlier_message")).toBe(true);
  });

  it("treats a PDF-only current message like a message without images", async () => {
    const earlier = history(6);
    const { service } = harness(earlier.map(({ id }) => row(id)));
    const result = await service.withConversationPixels(request([current("pdf-1", "pdf")], earlier), USER);

    expect(ids(result)).toEqual(["h3", "h4", "h5", "h6", "pdf-1"]);
    expect(result.attachments.at(-1)).not.toHaveProperty("imageProvenance");
  });

  it("reports reading once, before the first stored image, and never when nothing is read", async () => {
    const earlier = history(3);
    const reading = harness(earlier.map(({ id }) => row(id)));
    const order: string[] = [];
    reading.getObject.mockImplementation(async (storageKey: string) => {
      order.push(storageKey);
      const entry = earlier.find(({ id }) => `key-${id}` === storageKey)!;
      return { body: bytes(entry.id), contentType: "image/png" };
    });
    await reading.service.withConversationPixels(request([], earlier), USER, undefined, async () => { order.push("reading"); });
    expect(order).toEqual(["reading", "key-h3", "key-h2", "key-h1"]);

    const onRead = vi.fn(async () => undefined);
    // Only the current message's own image: nothing stored is read.
    await harness([]).service.withConversationPixels(request([current("c1")], []), USER, undefined, onRead);
    // A reference whose row is gone is skipped without a read.
    await harness([]).service.withConversationPixels(request([], history(2)), USER, undefined, onRead);
    expect(onRead).not.toHaveBeenCalled();
  });

  it("loads only the admitted newest references out of eight", async () => {
    const earlier = history(8);
    const withImage = harness(earlier.map(({ id }) => row(id)));
    await withImage.service.withConversationPixels(request([current("c1")], earlier), USER);
    expect(withImage.getObject.mock.calls.map(([key]) => key)).toEqual(["key-h8"]);

    const withoutImage = harness(earlier.map(({ id }) => row(id)));
    await withoutImage.service.withConversationPixels(request([], earlier), USER);
    expect(withoutImage.getObject.mock.calls.map(([key]) => key)).toEqual(["key-h8", "key-h7", "key-h6", "key-h5"]);
  });

  it("separates current-message and earlier-message ids in the system line", async () => {
    const earlier = history(3);
    const { service } = harness(earlier.map(({ id }) => row(id)));
    const result = await service.withConversationPixels(request([current("c1"), current("c2")], earlier), USER);
    const line = system(result);

    expect(line).toBe("Image pixels in this request, in order. From earlier messages (references, not new uploads): [\"h3\"]. " +
      "Accompanying the latest user message: [\"c1\",\"c2\"]. A caption before each image names its image_id and source message. " +
      "Other image references have no visible pixels in this request.");
    expect(result.prompt.system!.startsWith("Base system.\n\n")).toBe(true);
    const [earlierGroup, currentGroup] = [...line.matchAll(/\[[^\]]*\]/g)].map(([match]) => JSON.parse(match) as string[]);
    expect(earlierGroup!.filter((id) => currentGroup!.includes(id))).toEqual([]);
  });

  it("keeps a request without added earlier images byte-identical to the previous output", async () => {
    const attachment = current("c1");
    const input = request([attachment], [], { modelCapabilities: { vision: true, pdf: true, nativePdfInput: false, nativeSearch: false, reasoning: false,
      imageInputLimits: { imageBytes: 1_000_000, imageCount: 1, imagePixels: 1_000_000, payloadBytes: 1_000_000 } } });
    input.imageReferences!.unshift({ attachmentId: "h1", messageId: "m1", fileName: "h1.png", origin: "upload" });
    const { findMany, service } = harness([row("h1")]);
    const result = await service.withConversationPixels(input, USER);

    expect(findMany.mock.calls[0]![0].where.id.in).toEqual([]);
    const line = "Image pixels accompanying the latest user message, in order: [\"c1\"]. Additional images are references from earlier messages, not new uploads. Other image references have no visible pixels in this request.";
    expect(JSON.stringify(result)).toBe(JSON.stringify({ ...input, attachments: [attachment], prompt: { ...input.prompt,
      system: `Base system.\n\n${line}`, turnGuidance: [line] } }));
  });

  it("keeps the per-request image count and byte budgets", async () => {
    const earlier = history(4);
    const limits = (payloadBytes: number, imageBytes = 1_000) => ({ vision: true, pdf: true, nativePdfInput: false, nativeSearch: false, reasoning: false,
      imageInputLimits: { imageBytes, imageCount: 20, imagePixels: 1_000_000, payloadBytes } });
    const rows = [row("h1", { byteSize: 8 }), row("h2", { byteSize: 8 }), row("h3", { byteSize: 8 }), row("h4", { byteSize: 64 })];

    // Newest first: h4 exceeds the payload budget; h3 fits while half the payload stays free for an on-demand view.
    const payload = await harness(rows).service.withConversationPixels(request([], earlier, { modelCapabilities: limits(32) }), USER);
    expect(ids(payload)).toEqual(["h3"]);

    const perImage = await harness(rows).service.withConversationPixels(request([], earlier, { modelCapabilities: limits(1_000, 32) }), USER);
    expect(ids(perImage)).toEqual(["h1", "h2", "h3"]);

    const countLimited = await harness(rows).service.withConversationPixels(request([current("c1")], earlier, { modelCapabilities: {
      ...limits(1_000), imageInputLimits: { imageBytes: 1_000, imageCount: 1, imagePixels: 1_000_000, payloadBytes: 1_000 } } }), USER);
    expect(ids(countLimited)).toEqual(["c1"]);
  });

  it("sends an earlier BMP or TIFF as PNG and leaves an unconvertible one without pixels", async () => {
    const pattern = (x: number, y: number): Rgb => [x * 200, y * 200, 7];
    const bodies = { h1: await syntheticTiff(2, 1, pattern), h2: Buffer.from("BMgarbage"), h3: bitmap24(2, 1, pattern) };
    const stored = (id: keyof typeof bodies, mimeType: string) => row(id, { byteSize: bodies[id].length,
      checksum: createHash("sha256").update(bodies[id]).digest("hex"), fileName: `${id}.img`, mimeType });
    const { service } = harness([stored("h1", "image/tiff"), stored("h2", "image/bmp"), stored("h3", "image/bmp")], bodies);
    const result = await service.withConversationPixels(request([], history(3)), USER);

    expect(ids(result)).toEqual(["h1", "h3"]);
    for (const attachment of result.attachments) {
      expect(attachment.mimeType).toBe("image/png");
      expect(attachment.dataUrl!.startsWith("data:image/png;base64,")).toBe(true);
      const png = Buffer.from(attachment.base64Data!, "base64");
      expect(attachment.byteSize).toBe(png.length);
      expect((await decodedPixels(png)).pixels.map((pixel) => pixel.slice(0, 3))).toEqual([pattern(0, 0), pattern(1, 0)]);
    }
    expect(system(result)).toContain("[\"h1\",\"h3\"]");
  });

  it("sends an earlier animated GIF as its first frame with its note, and an earlier static GIF as it is", async () => {
    const frame = (background: string) => sharp({ create: { background, channels: 3, height: 3, width: 4 } }).png().toBuffer();
    const bodies = { h1: await sharp([await frame("#ff0000"), await frame("#00ff00")], { join: { animated: true } }).gif().toBuffer(),
      h2: await sharp(await frame("#0000ff")).gif().toBuffer() };
    const stored = (id: keyof typeof bodies) => row(id, { byteSize: bodies[id].length,
      checksum: createHash("sha256").update(bodies[id]).digest("hex"), fileName: `${id}.gif`, mimeType: "image/gif" });
    const workspace = { enabled: true, inboxIndexPath: "/workspace/inbox/index.json" } as unknown as NonNullable<ProviderRunRequest["workspace"]>;
    for (const withWorkspace of [false, true]) {
      const { service } = harness([stored("h1"), stored("h2")], bodies);
      const result = await service.withConversationPixels(request([], history(2), withWorkspace ? { workspace } : {}), USER);
      const [animated, still] = result.attachments;
      expect(animated).toMatchObject({ id: "h1", mimeType: "image/png", imageProvenance: { role: "earlier_message", messageId: "m1" } });
      const png = Buffer.from(animated!.base64Data!, "base64");
      expect(animated!.byteSize).toBe(png.length);
      expect((await decodedPixels(png)).pixels[0]!.slice(0, 3)).toEqual([255, 0, 0]);
      expect(animated!.imageNote).toContain("first frame of an animated GIF with 2 frames");
      expect(animated!.imageNote?.includes("/workspace/inbox/index.json")).toBe(withWorkspace);
      expect(still).toMatchObject({ id: "h2", mimeType: "image/gif", base64Data: bodies.h2.toString("base64") });
      expect(still).not.toHaveProperty("imageNote");
    }
  });

  it("keeps the access and checksum fences", async () => {
    const earlier = history(2);
    const foreign = harness([row("h1"), row("h2", { userId: "other-user" })]);
    expect(ids(await foreign.service.withConversationPixels(request([], earlier), USER))).toEqual(["h1"]);

    access.value = null;
    await expect(harness([row("h1")]).service.withConversationPixels(request([], earlier), USER)).rejects.toThrow("image_access_revoked");

    access.value = personal;
    const tampered = harness([row("h1"), row("h2")], { h2: bytes("x") });
    await expect(tampered.service.withConversationPixels(request([], earlier), USER)).rejects.toThrow("image_reference_invalid");
  });
});

describe("image edit preflight", () => {
  beforeEach(() => { access.value = personal; });

  async function editHarness() {
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: "blue" } }).png().toBuffer();
    const reference = row("private-reference", { byteSize: png.length, checksum: null });
    const findMany = vi.fn(async () => [reference]);
    const binding = vi.fn(async () => ({ executionSnapshot: mixedToolsImagePlan.snapshot }));
    const usage = vi.fn();
    const prisma = { providerRunBinding: { findFirst: binding }, attachment: { findFirst: vi.fn(async () => null), findMany },
      modelRun: { findFirst: vi.fn(async () => ({ assistantMessageId: "assistant", id: "run", status: "streaming", subagentTurn: null })) },
      modelRunToolCall: { findFirst: vi.fn(async () => ({ id: "tool" })), count: vi.fn(async () => 0) },
      providerModel: { findFirst: vi.fn(async () => ({ id: "model" })) },
      providerCredentialVersion: { findFirst: vi.fn(async () => ({ id: "key" })) }, usageEvent: { create: usage } };
    const getObject = vi.fn(async () => ({ body: png, contentType: "image/png" }));
    const fetchFn = vi.fn<typeof fetch>();
    const beforeDispatch = vi.fn(async () => { throw new Error("fixture_dispatch_boundary"); });
    const service = createPrismaImageGenerationService(prisma as unknown as PrismaClient, { getObject } as unknown as StorageAdapter, { fetchFn });
    const call = { id: "call", name: "generate_image", arguments: { prompt: "PRIVATE prompt", image_ids: [reference.id] } };
    const context = { runId: "run", userId: USER, persistedToolCallId: "tool", request: {
      chatId: "chat", imagePlan: mixedToolsImagePlan,
      imageReferences: [{ attachmentId: reference.id, messageId: "message", fileName: "PRIVATE.png", origin: "upload" as const }] } };
    return { reference, findMany, binding, usage, getObject, fetchFn, beforeDispatch, prisma, service, call, context };
  }

  it.each(["gif", "mime", "bytes", "kind", "checksum"])("refuses %s before the dispatch claim and usage", async (fault) => {
    const h = await editHarness();
    if (fault === "gif") h.reference.mimeType = "image/gif";
    if (fault === "mime") h.reference.mimeType = "image/jpeg";
    if (fault === "bytes") h.getObject.mockResolvedValue({ body: Buffer.alloc(h.reference.byteSize), contentType: "image/png" });
    if (fault === "kind") h.reference.kind = "file";
    if (fault === "checksum") h.reference.checksum = "bad-checksum";
    const error = await h.service.execute(h.call, h.context, undefined, { beforeDispatch: h.beforeDispatch }).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(ImageInputError);
    expect(imageInputFailure(error)).toMatchObject({ code: fault === "checksum" ? "image_reference_invalid" : "image_reference_unsupported",
      message: expect.stringContaining(h.reference.id) });
    expect(imageDispatchMustStop(error)).toBe(false);
    expect(h.beforeDispatch).not.toHaveBeenCalled();
    expect(h.fetchFn).not.toHaveBeenCalled();
    expect(h.usage).not.toHaveBeenCalled();
  });

  it("accepts a stored 4K output as an edit input up to the dispatch claim", async () => {
    const h = await editHarness();
    const image = await sharp({ create: { width: 6336, height: 2688, channels: 3, background: "blue" } }).jpeg().toBuffer();
    Object.assign(h.reference, { mimeType: "image/jpeg", byteSize: image.byteLength });
    h.getObject.mockResolvedValue({ body: image, contentType: "image/jpeg" });
    await expect(h.service.execute(h.call, h.context, undefined, { beforeDispatch: h.beforeDispatch })).rejects.toThrow("fixture_dispatch_boundary");
    expect(h.beforeDispatch).toHaveBeenCalledOnce();
  });

  it("refuses a call over the answer's image budget as a correctable refusal before the dispatch claim", async () => {
    const h = await editHarness();
    const observation = await captureRunObservation();
    h.prisma.modelRunToolCall.count.mockResolvedValue(5);
    const error = await h.service.execute(h.call, h.context, undefined, { beforeDispatch: h.beforeDispatch }).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(ImageInputError);
    expect(imageNotSentFailure(error)).toEqual({ code: "image_tool_budget_exhausted", message: expect.stringMatching(
      /^This answer already started the maximum of 4 image generations\. .* Nothing was sent to the image provider\.$/u) });
    expect(observation.records()).toContainEqual(expect.objectContaining({ event: "image_execution", stage: "run",
      code: "image_tool_budget_exhausted", outcome: "refused", level: "warn" }));
    expect(JSON.stringify(observation.records())).not.toMatch(/PRIVATE|private-reference/);
    expect(h.beforeDispatch).not.toHaveBeenCalled();
    expect(h.fetchFn).not.toHaveBeenCalled();
  });

  it("counts the answer's image budget over every agent of the run, its sub-agents included", async () => {
    // Integrator decision 2026-10-30: the cap is per answer, shared by the main agent and its sub-agents, so the count names
    // the run and the tool only, never a sub-agent thread, and takes in the background sub-agents' own runs under it.
    const h = await editHarness();
    await h.service.execute(h.call, h.context, undefined, { beforeDispatch: h.beforeDispatch }).catch(() => undefined);
    expect(h.prisma.modelRunToolCall.count).toHaveBeenCalledWith({ where: { OR: [{ modelRunId: "run" },
      { modelRun: { subagentTurn: { is: { mode: "background", OR: [{ parentRunId: { in: ["run"] } },
        { parentRun: { subagentTurn: { is: { parentRunId: { in: ["run"] } } } } }] } } } }],
    startedAt: { not: null }, toolName: "generate_image" } });
  });

  it("marks every failure before the dispatch claim as not sent, and none at or after it", async () => {
    const missing = await editHarness();
    missing.binding.mockResolvedValue(null as never);
    const unbound = await missing.service.execute(missing.call, missing.context).catch((error: unknown) => error);
    expect(imageNotSentFailure(unbound)).toEqual({ code: "image_binding_unavailable",
      message: "The image tool could not run this call. Tell the user the image was not created. Nothing was sent to the image provider." });
    const inactive = await editHarness();
    inactive.prisma.modelRun.findFirst.mockResolvedValue({ assistantMessageId: "assistant", id: "run", status: "completed", subagentTurn: null });
    expect(imageNotSentFailure(await inactive.service.execute(inactive.call, inactive.context).catch((error: unknown) => error)))
      .toMatchObject({ code: "image_run_inactive" });
    const claimed = await editHarness();
    const boundary = await claimed.service.execute(claimed.call, claimed.context, undefined, { beforeDispatch: claimed.beforeDispatch })
      .catch((error: unknown) => error);
    expect(boundary).toMatchObject({ message: "fixture_dispatch_boundary" });
    expect(imageNotSentFailure(boundary)).toBeNull();
  });

  it("refuses invalid prompt and parameters before a dispatch claim", async () => {
    const h = await editHarness();
    for (const arguments_ of [
      { ...h.call.arguments, prompt: "bad\u0000prompt" },
      { ...h.call.arguments, parameters: { quality: "invalid" } }
    ]) {
      const error = await h.service.execute({ ...h.call, arguments: arguments_ }, h.context, undefined,
        { beforeDispatch: h.beforeDispatch }).catch((error: unknown) => error);
      expect(error).toBeInstanceOf(ImageInputError);
      expect(imageDispatchMustStop(error)).toBe(false);
    }
    expect(h.beforeDispatch).not.toHaveBeenCalled();
    expect(h.fetchFn).not.toHaveBeenCalled();
    expect(h.usage).not.toHaveBeenCalled();
  });

  it.each(["11111111-1111-4111-8111-111111111111x", "11111111-1111-4111-8111-111111111112"])("allows correction of an unavailable ID %s", async (id) => {
    const h = await editHarness();
    h.call.arguments.image_ids = [h.reference.id, id];
    const error = await h.service.execute(h.call, h.context, undefined, { beforeDispatch: h.beforeDispatch }).catch((error: unknown) => error);
    const failure = imageInputFailure(error)!;
    expect(failure.code).toBe("image_reference_not_found");
    expect(failure.message).toContain(id);
    expect(failure.message).not.toMatch(/uncertain|not repeat/i);
    expect(h.beforeDispatch).not.toHaveBeenCalled();
    expect(h.getObject).not.toHaveBeenCalled();
    h.call.arguments.image_ids = [h.reference.id];
    await expect(h.service.execute(h.call, h.context, undefined, { beforeDispatch: h.beforeDispatch })).rejects.toThrow("fixture_dispatch_boundary");
    expect(h.beforeDispatch).toHaveBeenCalledOnce();
    expect(h.fetchFn).not.toHaveBeenCalled();
    expect(h.usage).not.toHaveBeenCalled();
  });

  it("logs an unexpected failure at binding without content", async () => {
    const h = await editHarness();
    const observation = await captureRunObservation();
    const error = new Error("PRIVATE exception with https://secret.example and sk-secret");
    h.binding.mockRejectedValue(error);
    await expect(h.service.execute(h.call, h.context)).rejects.toBe(error);
    // Nothing was sent: the model reads a known failure by a code only, never the exception's text.
    expect(imageNotSentFailure(error)).toMatchObject({ code: "image_tool_unavailable" });
    expect(observation.records()).toContainEqual(expect.objectContaining({ event: "image_execution", stage: "binding", code: "tool_call_failed",
      outcome: "failed", level: "error" }));
    expect(JSON.stringify(observation.records())).not.toMatch(/PRIVATE|private-reference|secret.example|sk-secret/);
    expect(h.fetchFn).not.toHaveBeenCalled();
    expect(h.usage).not.toHaveBeenCalled();
  });

  it.each([
    ["a missing object", Object.assign(new Error("PRIVATE ENOENT key-private-reference"), { code: "ENOENT" }), "image_reference_not_found"],
    ["an S3 NoSuchKey", Object.assign(new Error("PRIVATE NoSuchKey"), { name: "NoSuchKey" }), "image_reference_not_found"],
    ["an oversized object", new StoredObjectTooLargeError({ maxBytes: 4, observedBytes: 5 }), "image_reference_invalid"],
    ["a storage outage", new Error("PRIVATE exception with https://secret.example and sk-secret"), "image_reference_unavailable"]
  ] as const)("refuses %s at reference_read as a correctable input error before dispatch", async (_label, failure, code) => {
    const h = await editHarness();
    const observation = await captureRunObservation();
    h.getObject.mockRejectedValue(failure);
    const error = await h.service.execute(h.call, h.context, undefined, { beforeDispatch: h.beforeDispatch }).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(ImageInputError);
    expect(imageInputFailure(error)).toMatchObject({ code, message: expect.stringContaining(h.reference.id) });
    expect(imageInputFailure(error)!.message).toContain("Nothing was sent to the image provider.");
    expect(imageDispatchMustStop(error)).toBe(false);
    // A correctable refusal warns; a lost or unreadable object is the storage read's own error record.
    expect(observation.records()).toContainEqual(expect.objectContaining({ event: "image_execution", stage: "reference_read", code,
      outcome: "refused", level: "warn" }));
    expect(JSON.stringify(observation.records())).not.toMatch(/PRIVATE|private-reference|secret.example|sk-secret/);
    expect(h.beforeDispatch).not.toHaveBeenCalled();
    expect(h.fetchFn).not.toHaveBeenCalled();
    expect(h.usage).not.toHaveBeenCalled();
  });

  it("keeps a cancelled reference read a cancellation", async () => {
    const h = await editHarness();
    const controller = new AbortController();
    const reason = new DOMException("Stopped", "AbortError");
    h.getObject.mockImplementation(async () => { controller.abort(reason); throw reason; });
    const observation = await captureRunObservation();
    await expect(h.service.execute(h.call, h.context, controller.signal, { beforeDispatch: h.beforeDispatch })).rejects.toBe(reason);
    expect(imageNotSentFailure(reason)).toBeNull();
    expect(observation.records().filter((record) => record.event === "image_execution"))
      .toEqual([expect.objectContaining({ stage: "reference_read", outcome: "cancelled", level: "warn" })]);
    expect(h.beforeDispatch).not.toHaveBeenCalled();
    expect(h.fetchFn).not.toHaveBeenCalled();
  });
});

describe("paid image usage write", () => {
  beforeEach(() => { access.value = personal; });

  const prismaError = (code: string) => new Prisma.PrismaClientKnownRequestError("PRIVATE database detail", { code, clientVersion: "fixture" });
  const reported = { input_tokens: 3, output_tokens: 11, total_tokens: 14, cost: 0.04 };

  async function dispatchHarness(answer: "image" | "missing", size = { width: 8, height: 8 }) {
    const image = await sharp({ create: { ...size, channels: 3, background: "blue" } }).jpeg().toBuffer();
    const usage = vi.fn<(input: unknown) => Promise<unknown>>();
    const storageBoundary = new Error("fixture_storage_boundary");
    const prisma = { providerRunBinding: { findFirst: vi.fn(async () => ({ executionSnapshot: mixedToolsImagePlan.snapshot })) },
      attachment: { findFirst: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      modelRun: { findFirst: vi.fn(async () => ({ assistantMessageId: "assistant", id: "run", status: "streaming", subagentTurn: null })) },
      modelRunToolCall: { findFirst: vi.fn(async () => ({ id: "tool" })), count: vi.fn(async () => 0) },
      providerModel: { findFirst: vi.fn(async () => ({ id: "model" })), findUnique: vi.fn(async () => null) },
      providerCredentialVersion: { findFirst: vi.fn(async () => ({ id: "key", credentialId: "image-key", secretEnvelope: "envelope" })) },
      usageEvent: { create: usage, findUnique: vi.fn(async () => null) },
      attachmentDeletionJob: { create: vi.fn(async () => { throw storageBoundary; }), updateMany: vi.fn(async () => ({ count: 0 })) } };
    const fetchFn = vi.fn<typeof fetch>(async () => Response.json(answer === "image"
      ? { data: [{ b64_json: image.toString("base64") }], usage: reported } : { data: [], usage: reported }));
    const service = createPrismaImageGenerationService(prisma as unknown as PrismaClient, {} as StorageAdapter,
      { fetchFn, encryptionKey: () => Buffer.alloc(32) });
    const call = { id: "call", name: "generate_image", arguments: { prompt: "PRIVATE prompt", image_ids: [] } };
    const context = { runId: "run", userId: USER, persistedToolCallId: "tool", request: { chatId: "chat", imagePlan: mixedToolsImagePlan } };
    const execute = () => service.execute(call, context, undefined, { beforeDispatch: async () => undefined });
    return { usage, fetchFn, storageBoundary, execute };
  }

  it("stores a 4K output and refuses a larger one as too large, naming the bound in the log", async () => {
    const accepted = await dispatchHarness("image", { width: 3584, height: 4800 });
    accepted.usage.mockResolvedValueOnce({ id: "usage" });
    await expect(accepted.execute()).rejects.toBe(accepted.storageBoundary);

    const h = await dispatchHarness("image", { width: 5120, height: 4097 });
    h.usage.mockResolvedValueOnce({ id: "usage" });
    const observation = await captureRunObservation();
    await expect(h.execute()).rejects.toMatchObject({ code: "image_response_too_large" });
    expect(h.usage).toHaveBeenCalledOnce();
    expect(observation.records().filter((record) => record.event === "image_execution")).toEqual([expect.objectContaining({
      stage: "provider", outcome: "failed", code: "image_response_too_large", image_bound: "pixels", width: 5120, height: 4097,
      byte_size: expect.any(Number), declared_mime: "none", detected_mime: "image/jpeg" })]);
    expect(observation.records()).toContainEqual(expect.objectContaining({ event: "provider_operation", outcome: "failed",
      code: "image_response_too_large", reason: "safety_limit" }));
    expect(JSON.stringify(observation.records())).not.toMatch(/PRIVATE|fixture-secret/);
  });

  it("retries a transient write once and continues with one recorded row", async () => {
    const h = await dispatchHarness("image");
    h.usage.mockRejectedValueOnce(prismaError("P1017")).mockResolvedValueOnce({ id: "usage" });
    await expect(h.execute()).rejects.toBe(h.storageBoundary);
    expect(h.fetchFn).toHaveBeenCalledOnce();
    expect(h.usage).toHaveBeenCalledTimes(2);
    expect(h.usage.mock.calls[1]![0]).toMatchObject({ data: { imageToolCallId: "tool", inputTokens: 3, outputTokens: 11, totalTokens: 14 } });
  });

  it("treats a unique conflict on the repeat as the earlier attempt's committed row", async () => {
    const h = await dispatchHarness("image");
    h.usage.mockRejectedValueOnce(prismaError("P1001")).mockRejectedValueOnce(prismaError("P2002"));
    await expect(h.execute()).rejects.toBe(h.storageBoundary);
    expect(h.usage).toHaveBeenCalledTimes(2);
  });

  it("retries an uncoded engine failure like a transient code", async () => {
    const h = await dispatchHarness("image");
    h.usage.mockRejectedValueOnce(new Prisma.PrismaClientUnknownRequestError("PRIVATE connection reset", { clientVersion: "fixture" }))
      .mockRejectedValueOnce(prismaError("P2002"));
    await expect(h.execute()).rejects.toBe(h.storageBoundary);
    expect(h.fetchFn).toHaveBeenCalledOnce();
    expect(h.usage).toHaveBeenCalledTimes(2);
  });

  it("does not retry a first-attempt conflict or a non-transient failure", async () => {
    for (const code of ["P2002", "P2003"]) {
      const h = await dispatchHarness("image");
      const failure = prismaError(code);
      h.usage.mockRejectedValueOnce(failure);
      await expect(h.execute()).rejects.toBe(failure);
      expect(h.usage).toHaveBeenCalledOnce();
    }
  });

  it("retries a rejected answer's usage and records it without changing the provider failure", async () => {
    const h = await dispatchHarness("missing");
    h.usage.mockRejectedValueOnce(prismaError("P2024")).mockResolvedValueOnce({ id: "usage" });
    await expect(h.execute()).rejects.toMatchObject({ code: "image_output_missing" });
    expect(h.usage).toHaveBeenCalledTimes(2);
  });

  it("keeps the provider failure and logs one content-free line when every write fails", async () => {
    const h = await dispatchHarness("missing");
    h.usage.mockRejectedValue(prismaError("P1001"));
    const observation = await captureRunObservation();
    await expect(h.execute()).rejects.toMatchObject({ code: "image_output_missing" });
    expect(h.usage).toHaveBeenCalledTimes(3);
    const records = observation.records().filter((record) => record.event === "image_execution");
    expect(records.filter((record) => record.stage === "usage")).toEqual([expect.objectContaining({
      code: "image_usage_unrecorded", prisma_code: "P1001" })]);
    expect(records.filter((record) => record.stage === "provider")).toEqual([expect.objectContaining({ code: "image_output_missing" })]);
    expect(JSON.stringify(observation.records())).not.toMatch(/PRIVATE|images\.example|fixture-secret/);
  });
});


describe("an image a background sub-agent draws", () => {
  beforeEach(() => { access.value = personal; });

  type Run = Readonly<{ assistantMessageId: string | null; id: string; status: string; subagentTurn: unknown }>;
  const mainRun: Run = { assistantMessageId: "main-answer", id: "run-main", status: "complete", subagentTurn: null };
  const backgroundRun = (parentRunId = "run-main"): Run => ({ assistantMessageId: null, id: "run-bg", status: "streaming",
    subagentTurn: { mode: "background", parentRun: { subagentTurn: null }, parentRunId } });

  /** The whole path, publication included, of a call made in the background run `run-bg`. */
  async function backgroundHarness(runs: readonly Run[]) {
    const image = await sharp({ create: { width: 8, height: 8, channels: 3, background: "blue" } }).jpeg().toBuffer();
    let claimToken: unknown = null;
    const attachment = { create: vi.fn(async (_input: { data: Record<string, unknown> }) => ({})) };
    const tx = { attachment, attachmentDeletionJob: { delete: vi.fn(async () => ({})) },
      $queryRaw: vi.fn(async (query: readonly string[]) => query.join("?").includes("AttachmentDeletionJob") ? [{ claimToken }] : [{ id: "run-bg" }]) };
    const binding = vi.fn(async () => ({ executionSnapshot: mixedToolsImagePlan.snapshot }));
    const usage = vi.fn(async (_input: { data: Record<string, unknown> }) => ({ id: "usage" }));
    const count = vi.fn(async () => 0);
    const prisma = { $transaction: vi.fn(async (work: (client: typeof tx) => Promise<unknown>) => work(tx)),
      providerRunBinding: { findFirst: binding },
      attachment: { findFirst: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      attachmentDeletionJob: { create: vi.fn(async ({ data }: { data: { claimToken: unknown } }) => { claimToken = data.claimToken; return {}; }),
        updateMany: vi.fn(async () => ({ count: 0 })) },
      // Runs as the database finds them by the query's own scope.
      modelRun: { findFirst: vi.fn(async ({ where }: { where: { id: string; subagentTurnId?: null } }) =>
        runs.find((run) => run.id === where.id && (where.subagentTurnId !== null || run.subagentTurn === null)) ?? null) },
      modelRunToolCall: { findFirst: vi.fn(async () => ({ id: "tool" })), count },
      providerModel: { findFirst: vi.fn(async () => ({ id: "model" })), findUnique: vi.fn(async () => null) },
      providerCredentialVersion: { findFirst: vi.fn(async () => ({ id: "key", credentialId: "image-key", secretEnvelope: "envelope" })) },
      usageEvent: { create: usage, findUnique: vi.fn(async () => null) } };
    const fetchFn = vi.fn<typeof fetch>(async () => Response.json({ data: [{ b64_json: image.toString("base64") }],
      usage: { input_tokens: 3, output_tokens: 11, total_tokens: 14, cost: 0.04 } }));
    const service = createPrismaImageGenerationService(prisma as unknown as PrismaClient,
      { putObject: vi.fn(async () => undefined) } as unknown as StorageAdapter, { fetchFn, encryptionKey: () => Buffer.alloc(32) });
    const call = { id: "call", name: "generate_image", arguments: { prompt: "PRIVATE prompt", image_ids: [] } };
    const context = { runId: "run-bg", userId: USER, persistedToolCallId: "tool", request: { chatId: "chat", imagePlan: mixedToolsImagePlan } };
    return { attachment, binding, count, fetchFn, usage,
      execute: () => service.execute(call, context, undefined, { beforeDispatch: async () => undefined }) };
  }

  it("draws under its own run's copy of the parent's binding and shows on the main agent's answer, within that answer's budget", async () => {
    const h = await backgroundHarness([mainRun, backgroundRun()]);
    expect(await h.execute()).toMatchObject({ status: "complete", content: [{ value: { displayed_in_chat: true } }] });
    expect(h.binding).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ bindingKey: "image", modelRunId: "run-bg" }) }));
    expect(h.usage.mock.calls[0]![0].data).toMatchObject({ imageToolCallId: "tool", modelRunId: "run-bg" });
    expect(h.attachment.create.mock.calls[0]![0].data).toMatchObject({ imageToolCallId: "tool", messageId: "main-answer",
      producerModelRunId: "run-bg" });
    expect(h.count).toHaveBeenCalledWith({ where: expect.objectContaining({ OR: [{ modelRunId: "run-main" },
      { modelRun: { subagentTurn: { is: expect.objectContaining({ mode: "background" }) } } }] }) });
  });

  it("refuses, unsent, a run whose turn leads to no main-agent run of this chat", async () => {
    const h = await backgroundHarness([mainRun, backgroundRun("run-elsewhere")]);
    expect(imageNotSentFailure(await h.execute().catch((error: unknown) => error))).toMatchObject({ code: "image_run_inactive" });
    expect(h.fetchFn).not.toHaveBeenCalled();
    expect(h.usage).not.toHaveBeenCalled();
    expect(h.attachment.create).not.toHaveBeenCalled();
  });
});

describe("reading a requested earlier chat image", () => {
  beforeEach(() => { access.value = personal; });
  const scope = { attachmentId: "old", chatId: "chat-1", userId: USER };

  it("reserves an image slot for an explicit read and leaves Workspace selection equivalent", async () => {
    const modelCapabilities = { ...request([], []).modelCapabilities,
      imageInputLimits: { imageCount: 4, imageBytes: 1_000_000, imagePixels: 1_000_000, payloadBytes: 8_000_000 } };
    const { service } = harness(history(6).map(({ id }) => row(id)));
    expect(ids(await service.withConversationPixels(request([], history(6), { modelCapabilities }), USER))).toEqual(["h4", "h5", "h6"]);
    const workspace = { enabled: true } as unknown as NonNullable<ProviderRunRequest["workspace"]>;
    expect(ids(await service.withConversationPixels(request([], history(6), { modelCapabilities, workspace }), USER)))
      .toEqual(["h3", "h4", "h5", "h6"]);
  });

  it("checks the exact owner, chat and lifecycle before reading and returns a bounded static preview", async () => {
    const png = await sharp({ create: { background: "#20305a", channels: 3, height: 600, width: 1600 } }).png().toBuffer();
    const record = row("old", { byteSize: png.length, checksum: createHash("sha256").update(png).digest("hex") });
    const findFirst = vi.fn(async () => record);
    const getObject = vi.fn(async () => ({ body: png, contentType: "image/png" }));
    const service = createPrismaImageGenerationService({ attachment: { findFirst } } as unknown as PrismaClient,
      { getObject } as unknown as StorageAdapter);
    const preview = await service.readConversationImage(scope);
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "old", chatId: "chat-1", userId: USER,
      kind: "image", status: "ready", savedAt: null, chat: { userId: USER, permanentDeletionAt: null } } }));
    expect(preview).toMatchObject({ width: 1024, height: 384, mimeType: "image/png" });
    expect(await sharp(preview!.bytes).metadata()).toMatchObject({ width: 1024, height: 384, format: "png" });
    expect(getObject).toHaveBeenCalledWith(record.storageKey, { maxBytes: record.byteSize, signal: expect.any(AbortSignal) });
  });

  it("returns no bytes for absent, foreign or deleted rows, and rejects a changed checksum", async () => {
    const findFirst = vi.fn(async () => null as Row | null);
    const getObject = vi.fn(async () => ({ body: bytes("corrupt"), contentType: "image/png" }));
    const service = createPrismaImageGenerationService({ attachment: { findFirst } } as unknown as PrismaClient,
      { getObject } as unknown as StorageAdapter);
    expect(await service.readConversationImage(scope)).toBeNull();
    expect(getObject).not.toHaveBeenCalled();
    findFirst.mockResolvedValue(row("old"));
    await expect(service.readConversationImage(scope)).rejects.toMatchObject({ code: "image_reference_invalid" });
  });

  it("converts supported static upload formats for result images", async () => {
    const pixel = sharp({ create: { background: "red", channels: 3, height: 2, width: 2 } });
    const examples = [["image/webp", await pixel.clone().webp().toBuffer()], ["image/gif", await pixel.clone().gif().toBuffer()],
      ["image/bmp", bitmap24(2, 2, () => [255, 0, 0])], ["image/tiff", await syntheticTiff(2, 2, () => [255, 0, 0])]] as const;
    for (const [mimeType, body] of examples) {
      const findFirst = vi.fn(async () => row("old", { mimeType, byteSize: body.length, checksum: createHash("sha256").update(body).digest("hex") }));
      const service = createPrismaImageGenerationService({ attachment: { findFirst } } as unknown as PrismaClient,
        { getObject: async () => ({ body, contentType: mimeType }) } as unknown as StorageAdapter);
      const preview = await service.readConversationImage(scope);
      expect(preview).toMatchObject({ width: 2, height: 2, mimeType: "image/png" });
      expect(await sharp(preview!.bytes).metadata()).toMatchObject({ format: "png" });
    }
  });

  it("previews an animated GIF as its first frame and names its frames", async () => {
    const frame = (background: string) => sharp({ create: { background, channels: 3, height: 2, width: 2 } }).png().toBuffer();
    const body = await sharp([await frame("#ff0000"), await frame("#00ff00"), await frame("#0000ff")], { join: { animated: true } }).gif().toBuffer();
    const findFirst = vi.fn(async () => row("old", { mimeType: "image/gif", byteSize: body.length,
      checksum: createHash("sha256").update(body).digest("hex") }));
    const service = createPrismaImageGenerationService({ attachment: { findFirst } } as unknown as PrismaClient,
      { getObject: async () => ({ body, contentType: "image/gif" }) } as unknown as StorageAdapter);
    const preview = await service.readConversationImage(scope);
    expect(preview).toMatchObject({ frames: 3, height: 2, mimeType: "image/png", width: 2 });
    expect((await decodedPixels(preview!.bytes)).pixels[0]!.slice(0, 3)).toEqual([255, 0, 0]);
  });

  it("refuses an image its decoder fails on as unsupported, not as a bare decoder error", async () => {
    const gif = await sharp({ create: { background: "red", channels: 3, height: 20, width: 20 } }).gif().toBuffer();
    // The header reads, the image data stops early: only the decoder refuses it.
    const body = Buffer.concat([gif.subarray(0, 40), Buffer.from([0x3b])]);
    const findFirst = vi.fn(async () => row("old", { mimeType: "image/gif", byteSize: body.length,
      checksum: createHash("sha256").update(body).digest("hex") }));
    const service = createPrismaImageGenerationService({ attachment: { findFirst } } as unknown as PrismaClient,
      { getObject: async () => ({ body, contentType: "image/gif" }) } as unknown as StorageAdapter);
    await expect(service.readConversationImage(scope)).rejects.toMatchObject({ code: "image_reference_unsupported" });
  });
});

describe("the image a call made, shown to the answer model with that call's result", () => {
  beforeEach(() => { access.value = personal; previewFault.value = null; });

  const target = { model: "vision-model", provider: "openai" };
  // Every other bound open: the model takes no image beside its input's own.
  const noRoom = { imageBytes: 5_000_000, imageCount: 0, imagePixels: 30_000_000, payloadBytes: 50_000_000 };
  const visionRequest = (overrides: Partial<ProviderRunRequest["modelCapabilities"]> = {}) => {
    const base = request([], []);
    return request([], [], { modelCapabilities: { ...base.modelCapabilities, ...overrides } });
  };
  /** The run's holder, as the tool registry makes it for a vision model on a route that renders result images. */
  const holder = (forRequest = visionRequest()) => createHeldResultImages({ budget: createDirectImageBudget(), request: forRequest,
    runEnded: null, runId: "run", toolName: "generate_image" });
  const json = (result: Awaited<ReturnType<ImageGenerationService["execute"]>>) => {
    const part = result.content[0]!;
    if (part.type !== "json") throw new Error("Expected JSON");
    return part.value as Record<string, unknown>;
  };
  /** The call's result as the next request of the producing run carries it, and as a later turn reads it. */
  const projected = (result: Awaited<ReturnType<ImageGenerationService["execute"]>>, images?: TranscriptImages) => {
    const items: TranscriptItem[] = [{ id: "c", kind: "tool_call", callId: result.callId, name: result.name, arguments: "{}" },
      { id: "r", kind: "tool_result", callId: result.callId, name: result.name, outcome: result.status, output: toolResultOutputText(result) }];
    return projectTranscript(items, target, images ? { images } : {})[1] as Extract<ProviderHistoryItem, { type: "tool_result" }>;
  };

  /** A successful generation and publication of `size`, or the stored image of an earlier one (`stored`) for `restore`. */
  async function madeImage(size = { width: 2048, height: 1536 }) {
    const image = await sharp({ create: { ...size, channels: 3, background: "#3a6ea5" } }).jpeg().toBuffer();
    let claimToken: unknown = null;
    const tx = { attachment: { create: vi.fn(async () => ({})) }, attachmentDeletionJob: { delete: vi.fn(async () => ({})) },
      $queryRaw: vi.fn(async (query: readonly string[]) => query.join("?").includes("AttachmentDeletionJob") ? [{ claimToken }] : [{ id: "run" }]) };
    const published = vi.fn(async (): Promise<Record<string, unknown> | null> => null);
    const prisma = { $transaction: vi.fn(async (work: (client: typeof tx) => Promise<unknown>) => work(tx)),
      providerRunBinding: { findFirst: vi.fn(async () => ({ executionSnapshot: mixedToolsImagePlan.snapshot })) },
      attachment: { findFirst: published, findMany: vi.fn(async () => []) },
      attachmentDeletionJob: { create: vi.fn(async ({ data }: { data: { claimToken: unknown } }) => { claimToken = data.claimToken; return {}; }),
        updateMany: vi.fn(async () => ({ count: 0 })) },
      modelRun: { findFirst: vi.fn(async () => ({ assistantMessageId: "answer", id: "run", status: "streaming", subagentTurn: null })) },
      modelRunToolCall: { findFirst: vi.fn(async () => ({ id: "tool" })), count: vi.fn(async () => 0) },
      providerModel: { findFirst: vi.fn(async () => ({ id: "model" })), findUnique: vi.fn(async () => null) },
      providerCredentialVersion: { findFirst: vi.fn(async () => ({ id: "key", credentialId: "image-key", secretEnvelope: "envelope" })) },
      usageEvent: { create: vi.fn(async () => ({ id: "usage" })), findUnique: vi.fn(async () => null) } };
    const fetchFn = vi.fn<typeof fetch>(async () => Response.json({ data: [{ b64_json: image.toString("base64") }],
      usage: { input_tokens: 3, output_tokens: 11, total_tokens: 14, cost: 0.04 } }));
    const getObject = vi.fn(async () => ({ body: image, contentType: "image/jpeg" }));
    const service = createPrismaImageGenerationService(prisma as unknown as PrismaClient,
      { getObject, putObject: vi.fn(async () => undefined) } as unknown as StorageAdapter, { fetchFn, encryptionKey: () => Buffer.alloc(32) });
    const call = { id: "call", name: "generate_image", arguments: { prompt: "PRIVATE prompt: make the cat half the size", image_ids: [] } };
    const context = { runId: "run", userId: USER, persistedToolCallId: "tool", request: { chatId: "chat", imagePlan: mixedToolsImagePlan } };
    /** The image an earlier execution of this call published, as `restore` finds it. */
    const stored = (overrides: Record<string, unknown> = {}) => published.mockResolvedValue({ byteSize: image.byteLength,
      checksum: createHash("sha256").update(image).digest("hex"), storageKey: "generated-images/earlier",
      metadata: { image: { attachmentId: "earlier", byteSize: image.byteLength, fileName: "image-earlier.jpeg", mimeType: "image/jpeg",
        width: size.width, height: size.height, sourceAttachmentIds: [] } }, ...overrides });
    return { call, context, fetchFn, getObject, image, service, stored,
      execute: (view?: GeneratedImageView) => service.execute(call, context, undefined, view ? { view } : undefined) };
  }

  it("attaches a preview fitted to 1024×1024 to the call's own result, which says so", async () => {
    const h = await madeImage();
    const held = holder();
    const result = await h.execute({ held, round: 2 });
    expect(result.status).toBe("complete");
    expect(json(result)).toMatchObject({ displayed_in_chat: true, pixels_attached: true, note: GENERATED_IMAGE_SEEN_NOTE, width: 2048, height: 1536 });
    const shown = projected(result, held.images);
    expect(shown.images).toHaveLength(1);
    expect(await sharp(Buffer.from(shown.images![0]!.data, "base64")).metadata()).toMatchObject({ width: 1024, height: 768, format: "png" });
    expect(h.fetchFn).toHaveBeenCalledOnce();
  });

  it("asks for a comparison with the request when the model sees the image, and for no claim when it does not, never for a new call", () => {
    expect(GENERATED_IMAGE_SEEN_NOTE).toMatch(/compare/i);
    expect(GENERATED_IMAGE_SEEN_NOTE).toMatch(/what matches and what does not/);
    expect(GENERATED_IMAGE_SEEN_NOTE).toMatch(/never restate the request as done/i);
    expect(GENERATED_IMAGE_SEEN_NOTE).toMatch(/what you would change/);
    expect(GENERATED_IMAGE_SEEN_NOTE).toMatch(/instead of calling generate_image again unasked/);
    expect(GENERATED_IMAGE_UNSEEN_NOTE).toMatch(/not seen/);
    expect(GENERATED_IMAGE_UNSEEN_NOTE).toMatch(/do not state what it shows or what changed/i);
  });

  it("says the pixels are not attached, and still succeeds, without a holder, decode slot, preview or request room", async () => {
    const unseen = { displayed_in_chat: true, pixels_attached: false, note: GENERATED_IMAGE_UNSEEN_NOTE };
    // No vision, or a route that renders no result image: the registry passes no holder.
    const h = await madeImage();
    const plain = await h.execute();
    expect(plain.status).toBe("complete");
    expect(json(plain)).toMatchObject(unseen);
    expect(plain.artifacts).toEqual([expect.objectContaining({ data: expect.objectContaining({ artifactType: "image" }) })]);
    expect(projected(plain, holder().images).images).toBeUndefined();

    // No decode slot freed in time, or one that fails.
    for (const prepare of [async () => null, async () => { throw new Error("fixture_slot_failure"); }]) {
      const held = holder();
      const busy = await (await madeImage()).execute({ held: { ...held, prepare }, round: 1 });
      expect(json(busy)).toMatchObject(unseen);
      expect(projected(busy, held.images).images).toBeUndefined();
    }

    // A preview the decoder or the time limit refuses.
    previewFault.value = new ImageInputError("image_reference_unsupported");
    const undecodable = holder();
    const failed = await (await madeImage()).execute({ held: undecodable, round: 1 });
    expect(failed.status).toBe("complete");
    expect(json(failed)).toMatchObject(unseen);
    expect(projected(failed, undecodable.images).images).toBeUndefined();
    previewFault.value = null;

    // The request's image room is full: the model's image count is taken.
    const full = holder(visionRequest({ imageInputLimits: noRoom }));
    const roomless = await (await madeImage()).execute({ held: full, round: 1 });
    expect(json(roomless)).toMatchObject(unseen);
    expect(projected(roomless, full.images).images).toBeUndefined();
  });

  it("keeps the result text a later turn reads identical to the text the producing turn read with the pixels", async () => {
    const h = await madeImage();
    const held = holder();
    const result = await h.execute({ held, round: 1 });
    const producing = projected(result, held.images);
    const later = projected(result);
    expect(producing.images).toHaveLength(1);
    expect(later.images).toBeUndefined();
    expect(later.output).toBe(producing.output);
    expect(producing.output).toBe(toolResultOutputText(result));
  });

  it("shows a restored call's stored image like a new one, and says it is not attached when it cannot be read", async () => {
    const h = await madeImage({ width: 1600, height: 900 });
    h.stored();
    const held = holder();
    const restored = await h.execute({ held, round: 3 });
    expect(h.fetchFn).not.toHaveBeenCalled();
    expect(json(restored)).toMatchObject({ image_id: "earlier", pixels_attached: true, note: GENERATED_IMAGE_SEEN_NOTE });
    expect(h.getObject).toHaveBeenCalledWith("generated-images/earlier", { maxBytes: h.image.byteLength, signal: expect.any(AbortSignal) });
    const shown = projected(restored, held.images);
    expect(await sharp(Buffer.from(shown.images![0]!.data, "base64")).metadata()).toMatchObject({ width: 1024, height: 576 });

    // Without a holder, nothing is read.
    const plain = await madeImage();
    plain.stored();
    expect(json(await plain.execute())).toMatchObject({ image_id: "earlier", pixels_attached: false, note: GENERATED_IMAGE_UNSEEN_NOTE });
    expect(plain.getObject).not.toHaveBeenCalled();

    // A lost object, a changed checksum or a full room: no throw, and the result says the pixels are not attached.
    const lost = await madeImage();
    lost.stored();
    lost.getObject.mockRejectedValue(new Error("fixture_object_missing"));
    const changed = await madeImage();
    changed.stored({ checksum: "0".repeat(64) });
    const roomless = await madeImage();
    roomless.stored();
    for (const [made, held] of [[lost, holder()], [changed, holder()], [roomless, holder(visionRequest({ imageInputLimits: noRoom }))]] as const) {
      const result = await made.execute({ held, round: 1 });
      expect(result.status).toBe("complete");
      expect(json(result)).toMatchObject({ image_id: "earlier", pixels_attached: false, note: GENERATED_IMAGE_UNSEEN_NOTE });
      expect(projected(result, held.images).images).toBeUndefined();
      expect(made.fetchFn).not.toHaveBeenCalled();
    }
  });
});

describe("an earlier image fitted for the provider like an image of the current message", () => {
  beforeEach(() => { access.value = personal; fitFault.value = null; fitCopy.value = null; fitCalls.count = 0; });

  const sha = (body: Buffer) => createHash("sha256").update(body).digest("hex");
  const sentBytes = (attachment: ProviderAttachment) => Buffer.from(attachment.dataUrl!.split(",")[1]!, "base64");
  const patches = (width: number, height: number) => Math.ceil(width / 32) * Math.ceil(height / 32);
  const vision = request([], []).modelCapabilities;
  /** What the current message's own materialization sends for this upload on its turn. */
  async function turnOne(id: string, body: Buffer, mimeType: string): Promise<ProviderAttachment> {
    const record: RunAttachmentRecord = { byteSize: body.length, checksum: null, extractedText: null, fileName: `${id}.png`, id,
      kind: "image", metadata: {}, mimeType, processingErrorCode: null, status: "ready", storageKey: `key-${id}` };
    const [sent] = await loadProviderAttachments({ repository: { loadAttachments: vi.fn(async () => [record]) },
      storage: { getObject: vi.fn(async (storageKey: string) => ({ body, contentType: mimeType, storageKey })) } }, USER, [id],
    { capabilities: vision, limits: { maxCount: 20, maxEncodedBytes: 50_000_000, maxMaterializedBytes: 50_000_000, readConcurrency: 2 } });
    return sent!;
  }
  /** A PNG whose header alone names its size: enough for the fit to measure it, nothing to decode. */
  function headerOnlyPng(width: number, height: number): Buffer {
    const chunk = (type: string, data: Buffer) => {
      const typed = Buffer.concat([Buffer.from(type, "ascii"), data]);
      const length = Buffer.alloc(4);
      length.writeUInt32BE(data.length);
      const crc = Buffer.alloc(4);
      crc.writeUInt32BE(crc32(typed) >>> 0);
      return Buffer.concat([length, typed, crc]);
    };
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width, 0);
    header.writeUInt32BE(height, 4);
    header[8] = 8;
    header[9] = 2;
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header),
      chunk("IDAT", deflateSync(Buffer.alloc(64))), chunk("IEND", Buffer.alloc(0))]);
  }

  it("sends a 7710×4337 PNG from an earlier message at the size and bytes its own turn sent", { timeout: 60_000 }, async () => {
    const png = await sharp({ create: { width: 7710, height: 4337, channels: 3, background: "#4a7f3c" } }).png().toBuffer();
    const first = await turnOne("wide", png, "image/png");
    const firstSize = await sharp(sentBytes(first)).metadata();
    expect(patches(firstSize.width!, firstSize.height!)).toBeLessThanOrEqual(30_000);
    expect(firstSize.width).toBeLessThan(7710);

    const { service } = harness([row("wide", { byteSize: png.length, checksum: sha(png) })], { wide: png });
    const later = (await service.withConversationPixels(request([], [{ id: "wide", messageId: "m1" }]), USER))
      .attachments.find((attachment) => attachment.id === "wide")!;
    expect(later).toMatchObject({ mimeType: first.mimeType, byteSize: first.byteSize, imageProvenance: { role: "earlier_message" } });
    expect(later.dataUrl).toBe(first.dataUrl);
    expect(await sharp(sentBytes(later)).metadata()).toMatchObject({ width: firstSize.width, height: firstSize.height, format: "png" });
    expect(later.metadata).toEqual({ image: { width: firstSize.width, height: firstSize.height } });
  });

  /** A complete, valid one-bit grayscale PNG with grid lines, small on disk however many pixels it has. */
  function gridPng(width: number, height: number): Buffer {
    const chunk = (type: string, data: Buffer) => {
      const typed = Buffer.concat([Buffer.from(type, "ascii"), data]);
      const length = Buffer.alloc(4);
      length.writeUInt32BE(data.length);
      const crc = Buffer.alloc(4);
      crc.writeUInt32BE(crc32(typed) >>> 0);
      return Buffer.concat([length, typed, crc]);
    };
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width, 0);
    header.writeUInt32BE(height, 4);
    header[8] = 1;
    const stride = Math.ceil(width / 8);
    const line = Buffer.alloc(stride + 1);
    const pattern = Buffer.alloc(stride + 1, 0xff);
    pattern[0] = 0;
    for (let x = 0; x < width; x += 160) pattern[1 + (x >> 3)]! &= ~(0x80 >> (x % 8));
    const rows = Buffer.alloc((stride + 1) * height);
    for (let y = 0; y < height; y += 1) (y % 160 === 0 ? line : pattern).copy(rows, y * (stride + 1));
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header),
      chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
  }

  it("refuses a valid 300 MP PNG on its own turn and leaves it out of a later one, never sent unfitted", { timeout: 60_000 }, async () => {
    // Past the reader's own pixel limit as well as the fit's source limit (`PROVIDER_IMAGE_MAX_SOURCE_PIXELS`).
    const grid = gridPng(20_000, 15_000);
    await expect(turnOne("grid", grid, "image/png")).rejects.toMatchObject({ code: "attachment_materialization_limit_exceeded",
      status: 413, actual: { width: 20_000, height: 15_000 } });
    const small = await sharp({ create: { width: 4, height: 4, channels: 3, background: "red" } }).png().toBuffer();
    const result = await harness([row("grid", { byteSize: grid.length, checksum: sha(grid) }),
      row("small", { byteSize: small.length, checksum: sha(small) })], { grid, small })
      .service.withConversationPixels(request([], [{ id: "grid", messageId: "m1" }, { id: "small", messageId: "m2" }]), USER);
    expect(ids(result)).toEqual(["small"]);
    expect(JSON.stringify(result.attachments)).not.toContain(grid.toString("base64").slice(0, 64));
  });

  it("leaves out an earlier image whose source the fit refuses or fails on, never sending it unfitted, and answers on", async () => {
    // 120 MP: the current message refuses it with a 413 (`PROVIDER_IMAGE_MAX_SOURCE_PIXELS`).
    const huge = headerOnlyPng(12_000, 10_000);
    const small = await sharp({ create: { width: 4, height: 4, channels: 3, background: "red" } }).png().toBuffer();
    await expect(turnOne("huge", huge, "image/png")).rejects.toMatchObject({ code: "attachment_materialization_limit_exceeded", status: 413 });
    const rows = [row("huge", { byteSize: huge.length, checksum: sha(huge) }), row("small", { byteSize: small.length, checksum: sha(small) })];
    const references = [{ id: "huge", messageId: "m1" }, { id: "small", messageId: "m2" }];
    const refused = await harness(rows, { huge, small }).service.withConversationPixels(request([], references), USER);
    expect(ids(refused)).toEqual(["small"]);
    expect(system(refused)).toContain('From earlier messages (references, not new uploads): ["small"]');

    // A resize that fails for any other reason leaves the image out the same way.
    fitFault.value = new Error("fixture_resize_failed");
    const failed = await harness([row("small", { byteSize: small.length, checksum: sha(small) })], { small })
      .service.withConversationPixels(request([], [{ id: "small", messageId: "m2" }]), USER);
    expect(ids(failed)).toEqual([]);
    expect(system(failed)).toContain("Other image references have no visible pixels in this request.");
  });

  it("fits each earlier image it reads once, and holds the copy it sends to the byte limits", async () => {
    const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: "blue" } }).png().toBuffer();
    const bodies = Object.fromEntries(history(6).map(({ id }) => [id, png]));
    const { getObject, service } = harness(history(6).map(({ id }) => row(id, { byteSize: png.length, checksum: sha(png) })), bodies);
    const result = await service.withConversationPixels(request([], history(6)), USER);
    // The count limit still picks the newest four before anything is read; each of them is read and fitted once.
    expect(ids(result)).toEqual(["h3", "h4", "h5", "h6"]);
    expect(getObject).toHaveBeenCalledTimes(4);
    expect(fitCalls.count).toBe(4);

    // A fitted copy larger than its stored source (a re-encoded, heavily compressed file): the per-image limit holds the copy.
    fitCopy.value = { bytes: Buffer.alloc(5_000, 7), height: 2, mimeType: "image/png", width: 2 };
    const limited = (imageBytes: number) => harness([row("photo", { byteSize: png.length, checksum: sha(png) })], { photo: png })
      .service.withConversationPixels(request([], [{ id: "photo", messageId: "m1" }], { modelCapabilities: { ...vision,
        imageInputLimits: { imageBytes, imageCount: 20, imagePixels: 100_000_000, payloadBytes: 50_000_000 } } }), USER);
    expect(ids(await limited(4_999))).toEqual([]);
    expect((await limited(5_000)).attachments[0]).toMatchObject({ byteSize: 5_000, metadata: { image: { height: 2, width: 2 } },
      dataUrl: `data:image/png;base64,${fitCopy.value.bytes.toString("base64")}` });
    // The request's shared image room holds it the same way (`DIRECT_IMAGE_VIEW_LIMITS` without a Workspace).
    const roomy = { imageBytes: 50_000_000, imageCount: 20, imagePixels: 100_000_000 };
    const room = (payloadBytes: number) => harness([row("photo", { byteSize: png.length, checksum: sha(png) })], { photo: png })
      .service.withConversationPixels(request([], [{ id: "photo", messageId: "m1" }], { modelCapabilities: { ...vision,
        imageInputLimits: { ...roomy, payloadBytes } } }), USER);
    // Without a Workspace, an earlier image may take three quarters of the half the read_chat_file reserve leaves here.
    expect(ids(await room(Math.ceil(5_000 / 0.375) - 8))).toEqual([]);
    expect(ids(await room(Math.ceil(5_000 / 0.375) + 8))).toEqual(["photo"]);
  });
});
