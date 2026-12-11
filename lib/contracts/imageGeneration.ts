/** Image output settings are independent of the conversation model's controls. */
export type ImageProviderProfile = "openai" | "openai_compatible" | "codex_lb" | "gemini" | "openrouter";

export const IMAGE_PARAMETER_NAMES = [
  "size", "quality", "background", "output_format", "output_compression", "input_fidelity",
  "aspect_ratio", "image_size", "mime_type", "thinking_level", "resolution", "seed"
] as const;
export type ImageParameterName = (typeof IMAGE_PARAMETER_NAMES)[number];
export const IMAGE_FAILURE_CATEGORIES = ["invalid_parameter", "safety", "quota", "rate_limit", "authorization", "upstream_unavailable", "unknown"] as const;
export const IMAGE_FAILURE_PARAMETERS = [...IMAGE_PARAMETER_NAMES, "model", "prompt", "n", "input_references", "provider"] as const;
export type ImageFailureDiagnostic = {
  category: (typeof IMAGE_FAILURE_CATEGORIES)[number];
  parameter?: (typeof IMAGE_FAILURE_PARAMETERS)[number];
};

export function decodeImageFailureDiagnostic(value: unknown): ImageFailureDiagnostic | null {
  if (!record(value) || Object.keys(value).some((key) => key !== "category" && key !== "parameter") ||
    !(IMAGE_FAILURE_CATEGORIES as readonly unknown[]).includes(value.category) ||
    value.parameter !== undefined && !(IMAGE_FAILURE_PARAMETERS as readonly unknown[]).includes(value.parameter)) return null;
  return { category: value.category as ImageFailureDiagnostic["category"],
    ...(value.parameter !== undefined ? { parameter: value.parameter as ImageFailureDiagnostic["parameter"] } : {}) };
}
export type ImageParameterDefinition =
  | { type: "enum"; values: string[] }
  | { type: "range"; min: number; max: number }
  | { type: "dimensions" };
export type ImageParameterDefinitions = Partial<Record<ImageParameterName, ImageParameterDefinition>>;
export type ImageGenerationParameters = Partial<Record<ImageParameterName, string | number>>;
export type ImageModelConfiguration = {
  profile: ImageProviderProfile;
  /** Bounded catalog hints for routed models, rechecked by Test & Save. */
  parameters?: ImageParameterDefinitions;
};

export const IMAGE_MAX_INPUTS = 8;
export const IMAGE_MAX_PROMPT_CHARACTERS = 16_000;
export const IMAGE_MAX_BYTES = 24 * 1024 * 1024;
export const IMAGE_MAX_INPUT_BYTES = 64 * 1024 * 1024;
// Gemini's largest 4K frame for the offered aspect ratios is 3584x4800 (17.2 MP); 5120x4096 leaves about 20% margin.
export const IMAGE_MAX_PIXELS = 5120 * 4096;
export const IMAGE_MIME_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
export type GeneratedImageMimeType = (typeof IMAGE_MIME_TYPES)[number];

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const enumeration = (...values: string[]): ImageParameterDefinition => ({ type: "enum", values });

export function normalizeImageModelConfiguration(value: unknown): ImageModelConfiguration {
  if (!record(value) || !["openai", "openai_compatible", "codex_lb", "gemini", "openrouter"].includes(String(value.profile)) ||
    Object.keys(value).some((key) => key !== "profile" && key !== "parameters")) {
    throw new Error("image_configuration_invalid");
  }
  const profile = value.profile as ImageProviderProfile;
  if (value.parameters === undefined) return { profile };
  if (profile !== "openrouter" || !record(value.parameters) ||
    Object.keys(value.parameters).length > IMAGE_PARAMETER_NAMES.length) throw new Error("image_configuration_invalid");
  const parameters: ImageParameterDefinitions = {};
  for (const [name, definition] of Object.entries(value.parameters)) {
    if (!IMAGE_PARAMETER_NAMES.includes(name as ImageParameterName) || !record(definition)) throw new Error("image_configuration_invalid");
    if (definition.type === "enum" && Array.isArray(definition.values) && definition.values.length > 0 &&
      definition.values.length <= 64 && definition.values.every((v) => typeof v === "string" && v.length > 0 && v.length <= 80 && !/[\u0000-\u001f\u007f]/u.test(v))) {
      parameters[name as ImageParameterName] = enumeration(...new Set(definition.values as string[]));
    } else if (definition.type === "range" && Number.isSafeInteger(definition.min) && Number.isSafeInteger(definition.max) &&
      Number(definition.min) >= 0 && Number(definition.max) <= 2_147_483_647 && Number(definition.min) <= Number(definition.max)) {
      parameters[name as ImageParameterName] = { type: "range", min: Number(definition.min), max: Number(definition.max) };
    } else {
      throw new Error("image_configuration_invalid");
    }
  }
  return { profile, parameters };
}

// Output sizes past 4K exceed IMAGE_MAX_PIXELS (Nano Banana 3's 8K is 8192x8192 at 1:1, checked 2026-12-11), so each
// such image would be paid for and then refused as too large. Discovery and the model's tool never offer them, and a
// request naming one is refused before the paid call. Saved configurations that hold one still read as valid, so an
// administrator can open and change them.
const OVERSIZED_IMAGE_SIZE = /^(?:[5-9]|[1-9]\d+)K$/iu;
const IMAGE_SIZE_PARAMETERS = ["resolution", "image_size"] as const;

/** The definitions without output sizes the product would refuse to store; a size control left empty is dropped. */
export function storableImageParameterDefinitions(parameters: ImageParameterDefinitions): ImageParameterDefinitions {
  const storable = { ...parameters };
  for (const name of IMAGE_SIZE_PARAMETERS) {
    const definition = storable[name];
    if (definition?.type !== "enum") continue;
    const values = definition.values.filter((value) => !OVERSIZED_IMAGE_SIZE.test(value));
    if (values.length) storable[name] = { type: "enum", values };
    else delete storable[name];
  }
  return storable;
}

/** True when the parameters ask for an output size past 4K, which the product would refuse to store. */
export function requestsOversizedImage(parameters: ImageGenerationParameters): boolean {
  return IMAGE_SIZE_PARAMETERS.some((name) => typeof parameters[name] === "string" && OVERSIZED_IMAGE_SIZE.test(parameters[name]));
}

export function imageParameterDefinitions(image: ImageModelConfiguration, modelId: string): ImageParameterDefinitions {
  if (image.profile === "openrouter") return image.parameters ?? {};
  if (image.profile === "gemini") {
    // https://ai.google.dev/gemini-api/docs/image-generation (Nano Banana 2.1 checked 2026-11-13, 3 on
    // 2026-12-11). Nano Banana 3 also renders 8K, which is not offered: its frames (8192x8192 at 1:1)
    // exceed IMAGE_MAX_PIXELS, so every such answer would be refused as too large. Its 1:4, 4:1, 1:8 and
    // 8:1 frames stay within the bound up to 4K (2048x8192 and 1408x11264 at most).
    const nanoBanana3 = modelId.startsWith("gemini-nano-banana-3");
    const nanoBanana = modelId.startsWith("gemini-nano-banana-2.1") || nanoBanana3;
    const modern = modelId.startsWith("gemini-3") || nanoBanana;
    const flashLite = modelId.startsWith("gemini-3.1-flash-lite-image");
    return {
      aspect_ratio: enumeration("1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9",
        ...(nanoBanana3 ? ["1:4", "4:1", "1:8", "8:1"] : [])),
      ...(modern ? { image_size: flashLite ? enumeration("1K") : enumeration("1K", "2K", "4K") } : {}),
      mime_type: enumeration("image/jpeg"),
      ...(nanoBanana ? { thinking_level: enumeration("minimal", "medium", "high") }
        : flashLite || modelId.includes("3.1-flash-image") ? { thinking_level: enumeration("minimal", "high") } : {})
    };
  }
  const secondGeneration = modelId.startsWith("gpt-image-2");
  // Sunburst and Flare of GPT Image 2.5 and 2.6 add xhigh/max quality and transparent backgrounds
  // (https://developers.openai.com/api/docs/guides/image-generation, 2.6 checked 2026-11-25).
  const sunburst = modelId.startsWith("gpt-image-2.5") || modelId.startsWith("gpt-image-2.6");
  const gateway = image.profile === "codex_lb";
  return {
    size: secondGeneration ? { type: "dimensions" } : enumeration("auto", "1024x1024", "1536x1024", "1024x1536"),
    quality: sunburst && !gateway ? enumeration("auto", "low", "medium", "high", "xhigh", "max") : enumeration("auto", "low", "medium", "high"),
    output_format: enumeration("png", "jpeg", "webp"),
    output_compression: { type: "range", min: 0, max: 100 },
    background: secondGeneration && (!sunburst || gateway) ? enumeration("auto", "opaque") : enumeration("auto", "opaque", "transparent"),
    ...(!secondGeneration && modelId !== "gpt-image-1-mini" ? { input_fidelity: enumeration("low", "high") } : {})
  };
}

function validDimensions(value: unknown): boolean {
  if (value === "auto") return true;
  if (typeof value !== "string" || !/^\d{3,4}x\d{3,4}$/u.test(value)) return false;
  const [w, h] = value.split("x").map(Number) as [number, number];
  return w % 16 === 0 && h % 16 === 0 && w <= 3840 && h <= 3840 &&
    Math.max(w, h) / Math.min(w, h) <= 3 && w * h >= 655_360 && w * h <= 8_294_400;
}

export function normalizeImageGenerationParameters(
  value: unknown, image: ImageModelConfiguration, modelId: string
): ImageGenerationParameters {
  if (!record(value)) throw new Error("image_parameters_invalid");
  const definitions = imageParameterDefinitions(image, modelId);
  const normalized: ImageGenerationParameters = {};
  for (const [name, entry] of Object.entries(value)) {
    const definition = definitions[name as ImageParameterName];
    if (!definition || (definition.type === "enum" && (typeof entry !== "string" || !definition.values.includes(entry))) ||
      (definition.type === "range" && (!Number.isSafeInteger(entry) || Number(entry) < definition.min || Number(entry) > definition.max)) ||
      (definition.type === "dimensions" && !validDimensions(entry))) throw new Error("image_parameters_invalid");
    normalized[name as ImageParameterName] = entry as string | number;
  }
  if (normalized.background === "transparent" && normalized.output_format === "jpeg") throw new Error("image_parameters_invalid");
  return normalized;
}

/** Opaque attachment handles are the only references accepted from an LLM. */
export type ConversationImageReference = {
  attachmentId: string;
  messageId: string;
  fileName: string;
  origin: "upload" | "generated";
};

export type ThreadGeneratedImage = {
  attachmentId: string;
  fileName: string;
  mimeType: GeneratedImageMimeType;
  byteSize: number;
  width: number;
  height: number;
  sourceAttachmentIds: string[];
};

export function decodeThreadGeneratedImage(value: unknown): ThreadGeneratedImage | null {
  if (!record(value) || typeof value.attachmentId !== "string" || !value.attachmentId || value.attachmentId.length > 128 ||
    typeof value.fileName !== "string" || !value.fileName || value.fileName.length > 256 ||
    !IMAGE_MIME_TYPES.includes(value.mimeType as GeneratedImageMimeType) || !Number.isSafeInteger(value.byteSize) ||
    Number(value.byteSize) < 1 || Number(value.byteSize) > IMAGE_MAX_BYTES || !Number.isSafeInteger(value.width) || !Number.isSafeInteger(value.height) ||
    Number(value.width) < 1 || Number(value.height) < 1 || Number(value.width) * Number(value.height) > IMAGE_MAX_PIXELS ||
    !Array.isArray(value.sourceAttachmentIds) || value.sourceAttachmentIds.length > IMAGE_MAX_INPUTS ||
    !value.sourceAttachmentIds.every((id) => typeof id === "string" && id.length > 0 && id.length <= 128)) return null;
  return { attachmentId: value.attachmentId, fileName: value.fileName, mimeType: value.mimeType as GeneratedImageMimeType,
    byteSize: Number(value.byteSize), width: Number(value.width), height: Number(value.height), sourceAttachmentIds: value.sourceAttachmentIds as string[] };
}
