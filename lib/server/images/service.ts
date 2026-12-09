import { randomUUID, createHash } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { decodeThreadGeneratedImage, IMAGE_MAX_BYTES, IMAGE_MAX_INPUT_BYTES, IMAGE_MAX_INPUTS, IMAGE_MAX_PROMPT_CHARACTERS, IMAGE_MIME_TYPES, normalizeImageGenerationParameters, type ImageGenerationParameters, type ThreadGeneratedImage } from "../../contracts/imageGeneration";
import { createImageModelRoleResolver, type AcceptedImageGenerationPlan } from "../providerRuntime/imageModelRole";
import { createImageGenerationAdapter, ImageGenerationError, validateImageReference, type ImageGenerationInput, type ImageGenerationUsage } from "../providers/imageGeneration";
import { decryptProviderCredentialSecret } from "../providers/credentialSecrets";
import { getSecretEncryptionKey } from "../secrets/envelope";
import { resolveChatAccess } from "../chats/access";
import { runBindingOwner, turnsOfMainRuns } from "../subagents/nesting";
import { GENERATED_IMAGE_SEEN_NOTE, GENERATED_IMAGE_UNSEEN_NOTE, IMAGE_GENERATION_CALLS_PER_ANSWER, IMAGE_GENERATION_TOOL_NAME } from "../tools/imageGeneration";
import type { HeldResultImages } from "../tools/heldResultImages";
import type { ModelToolCall, ToolExecutionContext, ToolExecutionResult } from "../tools/types";
import { isStoredObjectMissingError, isStoredObjectTooLargeError, type StorageAdapter } from "../uploads/storage";
import { convertRasterForProvider, ProviderRasterConversionError, providerRasterNeedsConversion } from "../uploads/providerRasterConversion";
import { animatedGifFrameCount } from "../uploads/imageMetadata";
import { fitImageForProvider, gifStillFrameForProvider, ProviderImageFrameError, ProviderImageTooLargeError,
  type FittedProviderImage } from "../uploads/providerImageFit";
import { animatedGifFrameNote } from "../providers/attachmentPayload";
import { DIRECT_IMAGE_VIEW_LIMITS } from "../workspace/directImageView";
import type { ChatFileScope, ChatImagePreview } from "../tools/readChatFile";
import { WORKSPACE_IMAGE_LIMITS } from "../workspace/imageCapture";
import { rasterPreview } from "./rasterPreview";
import type { ProviderRunRequest, ProviderAttachment } from "../providers/types";
import { normalizeProviderExecutionSnapshot } from "../providers/runtimeFactory";
import { loadProviderModelCostBasis, providerModelUsageCostMicros, storedTokenUsage } from "../usage";
import { ImageInputError, ImageToolError, markImageFailureNotSent } from "./inputError";
import { logEvent, type EventFields } from "../observability";
import { observedFailureCode } from "../providers/providerObservability";
import { databaseFailureCode, databaseFailureKind } from "../observability/databaseFailure";

const USAGE_WRITE_RETRY_DELAYS_MS = [100, 250] as const;
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

type ImageToolContext = Omit<ToolExecutionContext, "request"> & {
  request: Pick<ToolExecutionContext["request"], "chatId" | "imagePlan" | "imageReferences">;
};
/** Where the answer model sees the image a call made, with that call's result: the run's holder and the call's loop round. */
export type GeneratedImageView = Readonly<{ held: Pick<HeldResultImages, "hold" | "prepare">; round: number }>;
type ImageExecutionOptions = {
  /** Atomically authorize the one paid dispatch after input checks. */
  beforeDispatch?: () => Promise<void>;
  beforeSettlement?: (tx: Prisma.TransactionClient) => Promise<void>;
  /** The result as published, before any preview is held: it says the pixels are not attached. */
  onResult?: (tx: Prisma.TransactionClient, result: ToolExecutionResult) => Promise<void>;
  /** Absent where the answer model cannot see a result's image (no vision, a route that renders none). */
  view?: GeneratedImageView;
};

/** Connection loss, pool exhaustion, or an expired, timed-out, conflicting or
 * deadlocked statement: the write did not commit, or its outcome is unknown.
 * An uncoded engine failure (a raw dropped connection) is equally unknown, and
 * the unique tool-call link keeps its repeat idempotent. */
function transientUsageWriteFailure(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientUnknownRequestError || databaseFailureKind(error) !== undefined ||
    ["P1001", "P1002", "P1008", "P1017", "P2024", "P2028"].includes(databaseFailureCode(error));
}

/** Writes the one usage row of a paid dispatch, retrying a transient failure
 * a bounded number of times. Its only unique column is the tool-call link, so
 * a conflict on a repeat proves an earlier ambiguous attempt committed. */
async function writeImageUsage(write: () => Promise<unknown>): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await write();
      return;
    } catch (error) {
      if (attempt > 0 && databaseFailureCode(error) === "P2002") return;
      const delay = USAGE_WRITE_RETRY_DELAYS_MS[attempt];
      if (delay === undefined || !transientUsageWriteFailure(error)) throw error;
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
    }
  }
}

function databaseFields(error: unknown): Pick<EventFields["image_execution"], "prisma_code" | "db_failure"> {
  const code = databaseFailureCode(error);
  const kind = databaseFailureKind(error);
  return { ...(code === "unknown" ? {} : { prisma_code: code }), ...(kind ? { db_failure: kind } : {}) };
}

/** What the model reads; `pixelsAttached` only when a preview of the image is held for exactly this text. */
function resultValue(image: ThreadGeneratedImage, pixelsAttached: boolean) {
  return { image_id: image.attachmentId, width: image.width, height: image.height, source_image_ids: image.sourceAttachmentIds,
    displayed_in_chat: true, pixels_attached: pixelsAttached, note: pixelsAttached ? GENERATED_IMAGE_SEEN_NOTE : GENERATED_IMAGE_UNSEEN_NOTE };
}

function result(call: ModelToolCall, image: ThreadGeneratedImage, pixelsAttached: boolean): ToolExecutionResult {
  return { callId: call.id, name: call.name, status: "complete", content: [{ type: "json", value: resultValue(image, pixelsAttached) }],
    artifacts: [{ type: "artifact", data: { artifactType: "image", payload: image } }] };
}

/**
 * Shows the answer model the image a call made with the call's own result (operator decision 2026-12-09), so it reads the
 * pixels in the round it reads the JSON: a preview fitted like any result image (`rasterPreview`), held in the run's request
 * room (`createHeldResultImages`) for the exact text of the result that says so (`JSON.stringify`, `toolResultOutputText`).
 * The image is already the user's, so this never throws: no holder, no decode slot in time, a preview that fails or times out
 * (Stop included), or no room left all answer false, and the result says the model has not seen the image.
 */
async function viewImage(view: GeneratedImageView | undefined, call: ModelToolCall, image: ThreadGeneratedImage,
  load: (signal: AbortSignal) => Promise<Uint8Array | null>, signal?: AbortSignal): Promise<boolean> {
  if (!view) return false;
  let release: (() => void) | null = null;
  try {
    release = await view.held.prepare(signal);
    if (!release) return false;
    const bounded = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(WORKSPACE_IMAGE_LIMITS.timeoutMs)]);
    const bytes = await load(bounded);
    if (!bytes) return false;
    const preview = await rasterPreview(Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      image.mimeType, bounded);
    return view.held.hold(call, view.round, preview, JSON.stringify(resultValue(image, true)));
  } catch {
    return false;
  } finally {
    release?.();
  }
}

/** One durable tool call owns one paid dispatch and at most one immutable image. */
export function createPrismaImageGenerationService(prisma: PrismaClient, storage: StorageAdapter, options: {
  encryptionKey?: () => Buffer;
  fetchFn?: typeof fetch;
} = {}) {
  const resolver = createImageModelRoleResolver(prisma);
  const service = {
    resolveFor: resolver.resolveFor,
    /** `onRead` runs once, just before the first stored image is read, so a caller can show that work. */
    async withConversationPixels(request: ProviderRunRequest, userId: string, signal?: AbortSignal,
      onRead?: () => Promise<void>): Promise<ProviderRunRequest> {
      const references = request.imageReferences;
      if (!request.modelCapabilities.vision || !references?.length) return request;
      const access = await resolveChatAccess(prisma, { chatId: request.chatId, userId });
      if (!access) throw new Error("image_access_revoked");
      const attached = new Set(request.attachments.map((attachment) => attachment.id));
      const currentImages = request.attachments.filter((attachment) => attachment.kind === "image").length;
      // A fresh image keeps only the newest earlier one for comparison.
      const historyLimit = currentImages > 0 ? 1 : 4;
      const imageLimit = Math.min(historyLimit, Math.max(0, (request.modelCapabilities.imageInputLimits?.imageCount ?? 20) - currentImages - (request.workspace ? 0 : 1)));
      const ids = imageLimit ? [...new Set(references.map((reference) => reference.attachmentId))].filter((id) => !attached.has(id)).slice(-imageLimit) : [];
      const rows = await prisma.attachment.findMany({ where: { id: { in: ids }, kind: "image", status: "ready", savedAt: null, userId } });
      let remaining = Math.min(IMAGE_MAX_BYTES, request.modelCapabilities.imageInputLimits?.payloadBytes ?? Infinity) - request.attachments.reduce((sum, attachment) => sum + (attachment.base64Data || attachment.dataUrl ? attachment.byteSize : 0), 0);
      // Leave room for an older image requested through read_chat_file; Workspace has its own file viewer.
      if (!request.workspace) {
        const ownEncoded = request.attachments.reduce((sum, file) => sum + (file.dataUrl?.length ?? file.base64Data?.length ?? 0), 0);
        const available = Math.max(0, Math.min(DIRECT_IMAGE_VIEW_LIMITS.requestBytes,
          request.modelCapabilities.imageInputLimits?.payloadBytes ?? Infinity) - ownEncoded);
        const reserved = Math.min(available / 2, Math.ceil(DIRECT_IMAGE_VIEW_LIMITS.imageBytes * 4 / 3));
        remaining = Math.min(remaining, Math.floor((available - reserved) * 3 / 4));
      }
      const extra: ProviderAttachment[] = [];
      let reading = false;
      for (const id of [...ids].reverse()) {
        const row = rows.find((entry) => entry.id === id);
        if (!row || row.byteSize > remaining || row.byteSize > (request.modelCapabilities.imageInputLimits?.imageBytes ?? IMAGE_MAX_BYTES)) continue;
        if (!reading) {
          reading = true;
          await onRead?.();
        }
        const stored = await storage.getObject(row.storageKey, { maxBytes: Math.min(row.byteSize, IMAGE_MAX_BYTES), signal });
        if (stored.body.byteLength !== row.byteSize || row.checksum && hash(stored.body) !== row.checksum) throw new Error("image_reference_invalid");
        let body = stored.body;
        let mimeType = row.mimeType;
        if (providerRasterNeedsConversion(row.mimeType)) {
          // Like the current message's images, an earlier BMP or TIFF is sent
          // as PNG; one that cannot be converted or no longer fits stays
          // without pixels, as the system line below tells the model.
          try {
            body = await convertRasterForProvider(stored.body, row.mimeType, WORKSPACE_IMAGE_LIMITS, signal);
          } catch (error) {
            signal?.throwIfAborted();
            if (error instanceof ProviderRasterConversionError) continue;
            throw error;
          }
          mimeType = "image/png";
          if (body.byteLength > remaining || body.byteLength > (request.modelCapabilities.imageInputLimits?.imageBytes ?? IMAGE_MAX_BYTES)) continue;
        }
        // An earlier animated GIF goes as its first frame with the same note as on its own turn; one whose frame
        // cannot be made or no longer fits stays without pixels.
        let imageNote: string | undefined;
        const frames = row.mimeType === "image/gif" ? animatedGifFrameCount(stored.body) : null;
        if (frames) {
          try {
            body = (await gifStillFrameForProvider(stored.body, signal)).bytes;
          } catch (error) {
            signal?.throwIfAborted();
            if (error instanceof ProviderImageTooLargeError || error instanceof ProviderImageFrameError) continue;
            throw error;
          }
          mimeType = "image/png";
          imageNote = animatedGifFrameNote({ attachmentId: id, frames,
            ...(request.workspace ? { inboxIndexPath: request.workspace.inboxIndexPath } : {}) });
          if (body.byteLength > remaining || body.byteLength > (request.modelCapabilities.imageInputLimits?.imageBytes ?? IMAGE_MAX_BYTES)) continue;
        }
        // Any other earlier image gets the provider fit its own turn gave it (`fittedImageAttachment`), so a later turn
        // sends the same copy (audit 2026-12-09: an unfitted 7710×4337 PNG is over the patch limit some providers refuse).
        // A source too large to fit, or one the fit fails on, stays without pixels instead of going unfitted.
        let size: Readonly<{ height: number; width: number }> | undefined;
        if (!frames && !providerRasterNeedsConversion(row.mimeType)) {
          let fitted: FittedProviderImage | null;
          try {
            fitted = await fitImageForProvider(stored.body, signal);
          } catch {
            signal?.throwIfAborted();
            continue;
          }
          if (fitted) {
            body = fitted.bytes;
            mimeType = fitted.mimeType;
            size = { height: fitted.height, width: fitted.width };
            if (body.byteLength > remaining || body.byteLength > (request.modelCapabilities.imageInputLimits?.imageBytes ?? IMAGE_MAX_BYTES)) continue;
          }
        }
        const encoded = body.toString("base64");
        extra.unshift({ id, kind: "image", status: "ready", byteSize: body.byteLength, fileName: row.fileName,
          mimeType, metadata: size ? { image: size } : {}, extractedText: null, base64Data: encoded,
          dataUrl: `data:${mimeType};base64,${encoded}`, ...(imageNote ? { imageNote } : {}) });
        remaining -= body.byteLength;
      }
      const visible = (attachments: readonly ProviderAttachment[]) => attachments
        .filter((attachment) => attachment.kind === "image" && (attachment.dataUrl || attachment.base64Data)).map((attachment) => attachment.id);
      // The line holds for this request's pixels only: turn guidance, which the native engine sends with the input.
      const withSystem = (attachments: ProviderAttachment[], line: string): ProviderRunRequest => ({ ...request, attachments,
        prompt: { ...request.prompt, system: [request.prompt.system, line].filter(Boolean).join("\n\n"),
          turnGuidance: [...(request.prompt.turnGuidance ?? []), line] } });
      if (!extra.length) {
        return withSystem([...request.attachments], `Image pixels accompanying the latest user message, in order: ${JSON.stringify(visible(request.attachments))}. Additional images are references from earlier messages, not new uploads. Other image references have no visible pixels in this request.`);
      }
      // Earlier images go first and every image is captioned, so the newest
      // upload is the last image the model sees and is never read as history.
      const earlier = extra.map((attachment): ProviderAttachment => ({ ...attachment, imageProvenance: { role: "earlier_message",
        messageId: references.find((reference) => reference.attachmentId === attachment.id)!.messageId } }));
      const current = request.attachments.map((attachment): ProviderAttachment => attachment.kind === "image"
        ? { ...attachment, imageProvenance: { role: "current_message" } } : attachment);
      return withSystem([...earlier, ...current], `Image pixels in this request, in order. From earlier messages (references, not new uploads): ${JSON.stringify(visible(earlier))}. Accompanying the latest user message: ${JSON.stringify(visible(current))}. A caption before each image names its image_id and source message. Other image references have no visible pixels in this request.`);
    },
    async readConversationImage(scope: ChatFileScope, signal?: AbortSignal): Promise<ChatImagePreview | null> {
      const row = await prisma.attachment.findFirst({ where: { id: scope.attachmentId, chatId: scope.chatId, userId: scope.userId,
        kind: "image", status: "ready", savedAt: null, chat: { userId: scope.userId, permanentDeletionAt: null } } });
      if (!row) return null;
      if (row.byteSize < 1 || row.byteSize > WORKSPACE_IMAGE_LIMITS.maxBytes) throw new ImageInputError("image_input_invalid");
      const boundedSignal = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(WORKSPACE_IMAGE_LIMITS.timeoutMs)]);
      const stored = await storage.getObject(row.storageKey, { maxBytes: row.byteSize, signal: boundedSignal });
      if (stored.body.length !== row.byteSize || row.checksum && hash(stored.body) !== row.checksum) {
        throw new ImageInputError("image_reference_invalid");
      }
      const preview = await rasterPreview(stored.body, row.mimeType, boundedSignal);
      if (!await resolveChatAccess(prisma, scope)) return null;
      return { bytes: preview.bytes, width: preview.width, height: preview.height, mimeType: preview.mimeType,
        ...(preview.frames ? { frames: preview.frames } : {}) };
    },
    async authorize(plan: AcceptedImageGenerationPlan): Promise<boolean> {
      try {
        const [model, credential] = await Promise.all([
          prisma.providerModel.findFirst({ where: { id: plan.authority.providerModelId, connectionId: plan.authority.connectionId, enabled: true, connection: { enabled: true } }, select: { id: true } }),
          prisma.providerCredentialVersion.findFirst({ where: { id: plan.authority.credentialVersionId, credentialId: plan.authority.credentialId,
            revokedAt: null, credential: { enabled: true, connectionId: plan.authority.connectionId } }, select: { id: true } })
        ]);
        return Boolean(model && credential);
      } catch { return false; }
    },
    /** The image an earlier execution of this call published; with `view`, read back from storage for the model to see. */
    async restore(call: ModelToolCall, context: ImageToolContext, view?: GeneratedImageView, signal?: AbortSignal): Promise<ToolExecutionResult | null> {
      if (!context.persistedToolCallId || !context.runId || !context.userId) return null;
      const attachment = await prisma.attachment.findFirst({ where: {
        imageToolCallId: context.persistedToolCallId, producerModelRunId: context.runId,
        chatId: context.request.chatId, origin: "IMAGE_OUTPUT", status: "ready"
      }, select: { byteSize: true, checksum: true, metadata: true, storageKey: true } });
      if (!attachment || !await resolveChatAccess(prisma, { chatId: context.request.chatId, userId: context.userId })) return null;
      const image = object(attachment.metadata) ? decodeThreadGeneratedImage(attachment.metadata.image) : null;
      if (!image) return null;
      // No bytes are in memory here: a stored object that is missing, changed or too large leaves the model without pixels.
      return result(call, image, await viewImage(view, call, image, async (bounded) => {
        if (attachment.byteSize < 1 || attachment.byteSize > WORKSPACE_IMAGE_LIMITS.maxBytes) return null;
        const stored = await storage.getObject(attachment.storageKey, { maxBytes: attachment.byteSize, signal: bounded });
        return stored.body.byteLength === attachment.byteSize && (!attachment.checksum || hash(stored.body) === attachment.checksum)
          ? stored.body : null;
      }, signal));
    },
    async execute(call: ModelToolCall, context: ImageToolContext, signal?: AbortSignal, execution?: ImageExecutionOptions): Promise<ToolExecutionResult> {
      let stage: EventFields["image_execution"]["stage"] = "input";
      // Until the dispatch claim nothing can have reached the image provider.
      let claimed = false;
      const startedAt = performance.now();
      try {
        const { runId, userId, persistedToolCallId: toolCallId, request } = context;
        const plan = request.imagePlan;
        if (!runId || !userId || !toolCallId || !plan || call.name !== IMAGE_GENERATION_TOOL_NAME) throw new ImageToolError("image_tool_unavailable");
        const args = call.arguments;
        if (!object(args) || Object.keys(args).some((key) => !["prompt", "image_ids", "parameters"].includes(key)) ||
          typeof args.prompt !== "string" || !args.prompt.trim() || args.prompt.length > IMAGE_MAX_PROMPT_CHARACTERS || args.prompt.includes("\u0000") ||
          !Array.isArray(args.image_ids) || args.image_ids.length > IMAGE_MAX_INPUTS ||
          !args.image_ids.every((id) => typeof id === "string" && id.length > 0 && id.length <= 128) ||
          new Set(args.image_ids).size !== args.image_ids.length) throw new ImageInputError("image_input_invalid");
        const ids = args.image_ids as string[];
        stage = "binding";
        const binding = await prisma.providerRunBinding.findFirst({ where: { modelRunId: runId, bindingKey: "image", role: "image",
          connectionId: plan.authority.connectionId, providerModelId: plan.authority.providerModelId,
          credentialId: plan.authority.credentialId, credentialVersionId: plan.authority.credentialVersionId }, select: { executionSnapshot: true } });
        if (!binding) throw new ImageToolError("image_binding_unavailable");
        const snapshot = normalizeProviderExecutionSnapshot(binding.executionSnapshot);
        const model = snapshot.model;
        if (model.adapterKind === "fake" || !model.image || !(ids.length ? model.capabilities.imageEditing : model.capabilities.imageGeneration)) {
          throw new ImageToolError(ids.length ? "image_editing_unavailable" : "image_generation_unavailable");
        }
        stage = "input";
        let parameters: ImageGenerationParameters;
        try {
          const overrides = normalizeImageGenerationParameters(args.parameters ?? {}, model.image, model.upstreamModelId);
          parameters = normalizeImageGenerationParameters({ ...model.defaultParams, ...plan.parameters, ...overrides }, model.image, model.upstreamModelId);
        } catch { throw new ImageInputError("image_parameters_invalid"); }
        stage = "run";
        const existing = await service.restore(call, context, execution?.view, signal);
        if (existing) return existing;
        const run = await prisma.modelRun.findFirst({ where: { id: runId, userId, chatId: request.chatId }, select: { status: true } });
        // A background sub-agent's own run answers nothing: its image joins the answer of the main-agent run behind its
        // turn, where a foreground sub-agent's lands too, and counts toward that answer's budget.
        const answer = run && ["streaming", "in_progress"].includes(run.status)
          ? await runBindingOwner(prisma, { chatId: request.chatId, runId, userId }) : null;
        const messageId = answer?.assistantMessageId;
        if (!answer || !messageId) throw new ImageToolError("image_run_inactive");
        const access = await resolveChatAccess(prisma, { chatId: request.chatId, userId });
        if (!access) throw new ImageToolError("image_access_revoked");
        const tool = await prisma.modelRunToolCall.findFirst({ where: { id: toolCallId, modelRunId: runId,
          state: execution?.beforeDispatch ? "pending" : "running", toolName: call.name } });
        if (!tool) throw new ImageToolError("image_tool_not_claimed");
        if (await prisma.modelRunToolCall.count({ where: { OR: [{ modelRunId: answer.runId },
          { modelRun: { subagentTurn: { is: { mode: "background", ...turnsOfMainRuns([answer.runId]) } } } }],
        startedAt: { not: null }, toolName: call.name } }) > IMAGE_GENERATION_CALLS_PER_ANSWER) {
          throw new ImageInputError("image_tool_budget_exhausted");
        }
        stage = "references";
        const admitted = new Set(request.imageReferences?.map((reference) => reference.attachmentId) ?? []);
        const rows = ids.length ? await prisma.attachment.findMany({ where: {
          id: { in: ids }, status: "ready", savedAt: null, userId,
          OR: [{ id: { in: [...admitted] } }, { origin: "IMAGE_OUTPUT", producerModelRunId: runId, chatId: request.chatId }]
        } }) : [];
        for (const id of ids) {
          if (!rows.some((row) => row.id === id)) throw new ImageInputError("image_reference_not_found", id);
        }
        if (rows.reduce((sum, row) => sum + row.byteSize, 0) > IMAGE_MAX_INPUT_BYTES) throw new ImageInputError("image_input_invalid");
        const images: ImageGenerationInput[] = [];
        for (const id of ids) {
          const row = rows.find((entry) => entry.id === id)!;
          stage = "reference_validation";
          if (row.kind !== "image" || !(IMAGE_MIME_TYPES as readonly string[]).includes(row.mimeType) || row.byteSize > IMAGE_MAX_BYTES) {
            throw new ImageInputError("image_reference_unsupported", id);
          }
          stage = "reference_read";
          let stored: Awaited<ReturnType<StorageAdapter["getObject"]>>;
          // Nothing has been sent yet, so a lost or unreadable reference is a
          // correctable refusal for the model, never a failed paid dispatch.
          try { stored = await storage.getObject(row.storageKey, { maxBytes: IMAGE_MAX_BYTES, signal }); }
          catch (error) {
            signal?.throwIfAborted();
            throw new ImageInputError(isStoredObjectMissingError(error) ? "image_reference_not_found"
              : isStoredObjectTooLargeError(error) ? "image_reference_invalid" : "image_reference_unavailable", id);
          }
          if (stored.body.byteLength !== row.byteSize || row.checksum && hash(stored.body) !== row.checksum) throw new ImageInputError("image_reference_invalid", id);
          stage = "reference_validation";
          try { await validateImageReference(stored.body, row.mimeType); }
          catch (error) {
            if (error instanceof ImageInputError) throw new ImageInputError(error.code, id);
            throw error;
          }
          images.push({ bytes: stored.body, mimeType: row.mimeType as ImageGenerationInput["mimeType"] });
        }
        stage = "authorization";
        if (!await service.authorize(plan)) throw new ImageToolError("image_provider_revoked");
        const adapter = createImageGenerationAdapter({ connection: snapshot.connection, model,
          observationIdentity: { adapterKind: model.adapterKind, connectionId: snapshot.connectionId,
            providerFamily: snapshot.providerFamily, providerModelId: snapshot.providerModelId },
          ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}), secret: async () => {
            const credential = await prisma.providerCredentialVersion.findFirst({ where: {
              id: plan.authority.credentialVersionId, credentialId: plan.authority.credentialId, revokedAt: null
            }, select: { id: true, credentialId: true, secretEnvelope: true } });
            if (!credential?.secretEnvelope || !await service.authorize(plan)) throw new ImageToolError("image_provider_revoked");
            return decryptProviderCredentialSecret({ credentialId: credential.credentialId, valueId: credential.id,
              envelope: credential.secretEnvelope, key: (options.encryptionKey ?? getSecretEncryptionKey)() });
          } });
        signal?.throwIfAborted();
        claimed = true;
        stage = "dispatch_claim";
        await execution?.beforeDispatch?.();
        signal?.throwIfAborted();
        // Image usage rows are immutable once written. A receipt for this tool
        // call proves an earlier paid dispatch, so a lost upload is never
        // regenerated.
        if (await prisma.usageEvent.findUnique({ where: { imageToolCallId: toolCallId }, select: { id: true } })) throw new ImageToolError("image_dispatch_claimed");
        // Read before dispatch, so only the usage write follows the paid call.
        stage = "usage";
        const costBasis = await loadProviderModelCostBasis(prisma, plan.authority.providerModelId);
        // Provider-reported accounting is recorded before any storage work, so
        // publication failure, access loss or a stale claim cannot lose it.
        // Nothing is estimated from pixels: the reported cost, else the model's
        // token prices on the reported tokens. The tool call's unique link keeps
        // it to one row, also proving the paid dispatch to any retry. The row
        // keeps the completeness its reported tokens prove.
        const recordUsage = (usage: ImageGenerationUsage) => writeImageUsage(() => {
          const tokens = { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, totalTokens: usage.totalTokens };
          return prisma.usageEvent.create({ data: {
            imageGeneration: true, imageToolCallId: toolCallId, purpose: "image_generation",
            modelRunId: runId, userId, chatId: request.chatId, provider: snapshot.providerFamily,
            providerModelId: plan.authority.providerModelId, modelId: model.upstreamModelId,
            ...storedTokenUsage(tokens),
            estimatedCostMicros: providerModelUsageCostMicros({ basis: costBasis, reportedCostUsd: usage.costUsd ?? null,
              usage: tokens }) } });
        });
        let generated: Awaited<ReturnType<typeof adapter.generate>>;
        try {
          stage = "provider";
          generated = await adapter.generate({ prompt: args.prompt, images, parameters, signal });
        } catch (error) {
          // A completed response whose image was rejected was still paid for;
          // the provider failure stays the reported outcome, and a usage row
          // still unwritten after the retries is reported, not swallowed.
          if (error instanceof ImageGenerationError && error.usage) {
            await recordUsage(error.usage).catch((usageError: unknown) => logEvent("image_execution", {
              stage: "usage", code: "image_usage_unrecorded", duration_ms: performance.now() - startedAt,
              error: usageError, ...databaseFields(usageError) }));
          }
          throw error;
        }
        stage = "usage";
        await recordUsage(generated.usage);
        const attachmentId = randomUUID();
        const token = randomUUID();
        const storageKey = `generated-images/${attachmentId}`;
        const image: ThreadGeneratedImage = { attachmentId, byteSize: generated.bytes.byteLength,
          fileName: `image-${attachmentId.slice(0, 8)}.${generated.mimeType.split("/")[1]}`, mimeType: generated.mimeType,
          width: generated.width, height: generated.height, sourceAttachmentIds: ids };
        stage = "storage";
        await prisma.attachmentDeletionJob.create({ data: { storageKey, claimToken: token, claimedAt: new Date() } });
        try {
          // A bounded upload finishes before its cleanup lease expires. Late writes
          // retain the cleanup obligation rather than publishing an unowned object.
          const uploadSignal = AbortSignal.timeout(60_000);
          if (storage.putObjectStream) {
            await storage.putObjectStream({ storageKey, contentType: generated.mimeType, byteSize: image.byteSize,
              checksum: hash(generated.bytes), signal: uploadSignal, body: new ReadableStream({ start(controller) {
                controller.enqueue(generated.bytes); controller.close();
              } }) });
          } else await storage.putObject({ storageKey, contentType: generated.mimeType, body: Buffer.from(generated.bytes) });
          stage = "publication";
          await prisma.$transaction(async (tx) => {
            // Already received pixels retain the ordinary image publication rules
            // after Stop; usage is already settled. This grants no new execution.
            await execution?.beforeSettlement?.(tx);
            await tx.$queryRaw`SELECT "id" FROM "ModelRun" WHERE "id" = ${runId} FOR UPDATE`;
            const jobs = await tx.$queryRaw<Array<{ claimToken: string | null }>>`SELECT "claimToken" FROM "AttachmentDeletionJob" WHERE "storageKey" = ${storageKey} FOR UPDATE`;
            if (jobs[0]?.claimToken !== token) throw new ImageToolError("image_publication_stale");
            if (!await resolveChatAccess(tx, { chatId: request.chatId, userId })) throw new ImageToolError("image_access_revoked");
            await tx.attachment.create({ data: {
              id: attachmentId, imageToolCallId: toolCallId, producerModelRunId: runId, chatId: request.chatId,
              messageId, origin: "IMAGE_OUTPUT", status: "ready", kind: "image",
              fileName: image.fileName, mimeType: image.mimeType, byteSize: image.byteSize, storageKey, checksum: hash(generated.bytes),
              userId,
              metadata: { image, providerModelId: plan.authority.providerModelId, modelId: model.upstreamModelId, parameters } as Prisma.InputJsonValue
            } });
            await tx.attachmentDeletionJob.delete({ where: { storageKey } });
            await execution?.onResult?.(tx, result(call, image, false));
          });
        } catch (error) {
          await prisma.attachmentDeletionJob.updateMany({ where: { storageKey, claimToken: token }, data: { claimToken: null, claimedAt: null } }).catch(() => undefined);
          throw error;
        }
        return result(call, image, await viewImage(execution?.view, call, image, async () => generated.bytes, signal));
      } catch (error) {
        const code = observedFailureCode(error);
        // A refused input the model can correct, or a stop, warns; anything else is an image generation failure.
        const outcome = signal?.aborted === true ? "cancelled" : error instanceof ImageInputError ? "refused" : "failed";
        logEvent("image_execution", { stage, outcome, code: code === "unknown" ? "tool_call_failed" : code,
          duration_ms: performance.now() - startedAt, error, ...databaseFields(error),
          ...(error instanceof ImageGenerationError && error.finishReason ? { finish_reason: error.finishReason } : {}),
          ...(error instanceof ImageGenerationError && error.rejection ? { image_bound: error.rejection.bound, byte_size: error.rejection.byteSize,
            width: error.rejection.width, height: error.rejection.height,
            declared_mime: error.rejection.declaredMime, detected_mime: error.rejection.detectedMime } : {}) });
        // A failure before the claim has a known effect: nothing was sent, so the model may correct it or go on.
        throw claimed || signal?.aborted === true ? error : markImageFailureNotSent(error);
      }
    }
  };
  return service;
}

export type ImageGenerationService = ReturnType<typeof createPrismaImageGenerationService>;
