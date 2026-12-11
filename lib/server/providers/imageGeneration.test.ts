// @vitest-environment node
import { beforeAll, describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import { createImageGenerationAdapter, validateGeneratedImage } from "./imageGeneration";
import { normalizeProviderModelConfiguration, type ProviderConnectionConfiguration, type ProviderModelConfiguration } from "./providerConfiguration";
import { IMAGE_MAX_BYTES, normalizeImageGenerationParameters, type ImageProviderProfile } from "../../contracts/imageGeneration";
import { imageParametersFromCatalog } from "./imageModelDiscovery";
import { captureRunObservation } from "@/tests/support/runObservation";

let png: Buffer;
let jpeg: Buffer;
beforeAll(async () => {
  png = await sharp({ create: { width: 32, height: 32, channels: 3, background: "#ae32c7" } }).png().toBuffer();
  jpeg = await sharp(png).jpeg().toBuffer();
});
const connection: ProviderConnectionConfiguration = { apiRoot: "https://provider.example/v1", allowPrivateNetwork: false, authenticationMode: "bearer", responseTimeoutMs: 5000 };
function model(profile: ImageProviderProfile): ProviderModelConfiguration {
  return {
    adapterKind: profile === "gemini" ? "gemini_images_native" : profile === "openrouter" ? "openrouter_images" : profile === "openai" ? "openai_images_native" : "openai_images_compatible",
    modelClass: "image", image: { profile }, upstreamModelId: profile === "gemini" ? "gemini-3.1-flash-image" : "gpt-image-2",
    answerSelectable: false, capabilities: { nativePdfInput: false, nativeSearch: false, pdf: false, reasoning: false, vision: false },
    defaultParams: {}, ...(profile === "openrouter" ? { openRouterRouting: { mode: "only_selected", providers: ["fixture"] } as const } : {})
  };
}
function response() { return Response.json({ data: [{ b64_json: png.toString("base64") }], usage: { input_tokens: 12, output_tokens: 20, total_tokens: 32 } }); }

describe("image adapters", () => {
  it.each([undefined, { mime_type: "image/jpeg" }])("keeps valid Gemini output settings and PNG references distinct (%j)", async (parameters) => {
    const fetchFn = vi.fn<typeof fetch>(async () => Response.json({ status: "completed", steps: [
      { type: "model_output", content: [{ type: "image", data: jpeg.toString("base64"), mime_type: "image/jpeg" }] }
    ] }));
    const output = await createImageGenerationAdapter({ connection, model: model("gemini"), secret: "synthetic", fetchFn })
      .generate({ prompt: "Add a circle", ...(parameters ? { parameters, images: [{ bytes: png, mimeType: "image/png" as const }] } : {}) });
    const body = JSON.parse(String(fetchFn.mock.calls[0]![1]!.body));
    expect(body.response_format).toEqual({ type: "image", ...parameters });
    expect(body.input).toHaveLength(parameters ? 2 : 1);
    if (parameters) expect(body.input[1]).toEqual({ type: "image", mime_type: "image/png", data: png.toString("base64") });
    expect(output).toMatchObject({ mimeType: "image/jpeg", width: 32, height: 32 });
    expect(output.bytes).toEqual(jpeg);
    expect(fetchFn).toHaveBeenCalledOnce();
  });

  it("rejects unsupported Gemini output from arguments and model defaults before any dispatch", async () => {
    const fetchFn = vi.fn<typeof fetch>();
    await expect(createImageGenerationAdapter({ connection, model: model("gemini"), secret: "synthetic", fetchFn })
      .generate({ prompt: "A circle", parameters: { mime_type: "image/png" } })).rejects.toThrow("image_parameters_invalid");
    expect(() => createImageGenerationAdapter({ connection, model: { ...model("gemini"), defaultParams: { mime_type: "image/png" } },
      secret: "synthetic", fetchFn })).toThrow("provider_image_configuration_invalid");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it.each([
    ["google/gemini-3.1-flash-image", ["512", "1K", "2K", "4K"], []],
    ["google/gemini-3.1-flash-lite-image", ["1K"], []],
    ["google/gemini-3-pro-image", ["1K", "2K", "4K"], []],
    ["google/gemini-2.5-flash-image", [], []],
    ["openai/gpt-image-2.5-sunburst", [], ["auto", "low", "medium", "high", "xhigh", "max"]],
    ["openai/gpt-image-2.5-flare", [], ["auto", "low", "medium", "high", "xhigh", "max"]]
  ] as const)("uses the %s endpoint descriptors for generation and editing", async (upstreamModelId, resolution, quality) => {
    const definitions = imageParametersFromCatalog({ ...(resolution.length ? { resolution: { type: "enum", values: [...resolution] } } : {}),
      ...(quality.length ? { quality: { type: "enum", values: [...quality] } } : {}), n: { type: "range", min: 1, max: 10 } });
    const image = { profile: "openrouter" as const, parameters: definitions };
    expect(() => normalizeImageGenerationParameters({ image_size: "1K" }, image, upstreamModelId)).toThrow();
    if (!(resolution as readonly string[]).includes("2K")) expect(() => normalizeImageGenerationParameters({ resolution: "2K" }, image, upstreamModelId)).toThrow();
    if (quality.length) expect(normalizeImageGenerationParameters({ quality: "max" }, image, upstreamModelId)).toEqual({ quality: "max" });
    const parameters = { ...(resolution.length ? { resolution: "1K" } : {}), ...(quality.length ? { quality: "low" } : {}) };
    const fetchFn = vi.fn<typeof fetch>(async () => response());
    const adapter = createImageGenerationAdapter({ connection, model: { ...model("openrouter"), upstreamModelId, image,
      openRouterRouting: { mode: "automatic", providers: [] } }, secret: "synthetic", fetchFn });
    await adapter.generate({ prompt: "A blue circle", parameters });
    await adapter.generate({ prompt: "Add a blue circle", parameters, images: [{ bytes: png, mimeType: "image/png" }] });
    for (const [url, init] of fetchFn.mock.calls) {
      expect(url).toBe("https://provider.example/v1/images");
      expect(JSON.parse(String(init!.body))).toMatchObject({ ...parameters, n: 1, model: upstreamModelId,
        provider: { data_collection: "deny", allow_fallbacks: true } });
    }
    expect(JSON.parse(String(fetchFn.mock.calls[0]![1]!.body)).input_references).toBeUndefined();
    expect(JSON.parse(String(fetchFn.mock.calls[1]![1]!.body)).input_references).toHaveLength(1);
  });

  it("refuses an output size past 4K saved before discovery stopped offering it, before the paid call", async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => response());
    const image = { profile: "openrouter" as const, parameters: { resolution: { type: "enum" as const, values: ["1K", "2K", "4K", "8K"] } } };
    const saved = { ...model("openrouter"), upstreamModelId: "google/gemini-nano-banana-3", image, defaultParams: { resolution: "8K" } };
    // The saved configuration still reads as valid, so the administrator can open and change it.
    expect(normalizeProviderModelConfiguration(saved)).toMatchObject({ defaultParams: { resolution: "8K" } });
    const adapter = createImageGenerationAdapter({ connection, model: saved, secret: "synthetic", fetchFn });
    await expect(adapter.generate({ prompt: "A circle" })).rejects.toMatchObject({ message: "image_parameters_invalid" });
    await expect(adapter.generate({ prompt: "A circle", parameters: { resolution: "4K" } })).resolves.toMatchObject({ width: 32 });
    expect(fetchFn).toHaveBeenCalledOnce();
    expect(JSON.parse(String(fetchFn.mock.calls[0]![1]!.body))).toMatchObject({ resolution: "4K" });
  });

  it("bounds rejected bodies and preserves the HTTP status without replay", async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => new Response("private".repeat(5000), { status: 400 }));
    await expect(createImageGenerationAdapter({ connection, model: model("openrouter"), secret: "synthetic", fetchFn })
      .generate({ prompt: "A circle" })).rejects.toMatchObject({ message: "image_provider_http_error", httpStatus: 400,
        diagnostic: { category: "unknown" } });
    expect(fetchFn).toHaveBeenCalledOnce();
  });
  it.each([
    [{ status: "completed", steps: [{ type: "model_output", content: [{ type: "text", text: "PRIVATE refusal" }] }] }, "other"],
    [{ status: "failed", error: { code: "SAFETY", message: "PRIVATE refusal" } }, "safety"],
    [{ status: "incomplete", finish_reason: "PRIVATE_REASON" }, "other"],
    [{ status: "completed", steps: [{ type: "model_output", content: [{ type: "refusal", refusal: "PRIVATE refusal" }] }] }, "blocked"]
  ] as const)("distinguishes a Gemini answer without a completed image (%j)", async (body, finishReason) => {
    const fetchFn = vi.fn<typeof fetch>(async () => Response.json({ ...body, usage: { total_input_tokens: 3, total_output_tokens: 1, total_tokens: 4 } }));
    const error = await createImageGenerationAdapter({ connection, model: model("gemini"), secret: "synthetic", fetchFn })
      .generate({ prompt: "PRIVATE prompt" }).catch((error: unknown) => error);
    expect(error).toMatchObject({ code: "image_generation_refused", finishReason, usage: { inputTokens: 3, outputTokens: 1, totalTokens: 4 } });
    expect(JSON.stringify(error)).not.toContain("PRIVATE");
    expect(fetchFn).toHaveBeenCalledOnce();
  });
  it.each(["not base64!", "AAAA"])("keeps corrupt Gemini image data distinct from refusal (%s)", async (data) => {
    const fetchFn = vi.fn<typeof fetch>(async () => Response.json({ status: "completed", steps: [
      { type: "model_output", content: [{ type: "image", data, mime_type: "image/png" }] }
    ] }));
    await expect(createImageGenerationAdapter({ connection, model: model("gemini"), secret: "synthetic", fetchFn })
      .generate({ prompt: "A circle" })).rejects.toMatchObject({ code: "image_response_invalid", finishReason: undefined });
    expect(fetchFn).toHaveBeenCalledOnce();
  });
  it("keeps Gemini HTTP errors distinct from a no-image answer", async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => Response.json({ error: { message: "PRIVATE" } }, { status: 429 }));
    await expect(createImageGenerationAdapter({ connection, model: model("gemini"), secret: "synthetic", fetchFn })
      .generate({ prompt: "A circle" })).rejects.toMatchObject({ code: "image_provider_http_error", httpStatus: 429, usage: null });
    expect(fetchFn).toHaveBeenCalledOnce();
  });
  it("times out Gemini once at the unchanged 300-second default without usage or replay", async () => {
    vi.useFakeTimers();
    try {
      const fetchFn = vi.fn<typeof fetch>(async (_url, init) => new Promise((_resolve, reject) => {
        init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true });
      }));
      const pending = createImageGenerationAdapter({ connection: { ...connection, responseTimeoutMs: 300_000 }, model: model("gemini"), secret: "synthetic", fetchFn })
        .generate({ prompt: "A circle" }).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(299_999);
      expect(fetchFn).toHaveBeenCalledOnce();
      expect(fetchFn.mock.calls[0]![1]!.signal!.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toMatchObject({ code: "image_request_timed_out", usage: null });
      expect(fetchFn).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });
  it("refuses unsupported edit bytes as input before provider I/O", async () => {
    const fetchFn = vi.fn<typeof fetch>();
    const adapter = createImageGenerationAdapter({ connection, model: model("gemini"), secret: "synthetic", fetchFn });
    await expect(adapter.generate({ prompt: "Edit", images: [{ bytes: png, mimeType: "image/jpeg" }] }))
      .rejects.toMatchObject({ code: "image_reference_unsupported" });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("does not confer conversation capabilities on an image model", () => {
    expect(normalizeProviderModelConfiguration(model("openai")).modelClass).toBe("image");
    expect(() => normalizeProviderModelConfiguration({ ...model("openai"), answerSelectable: true })).toThrow();
    expect(() => normalizeProviderModelConfiguration({ ...model("openai"), modelClass: "answer" })).toThrow();
  });
  it("posts a fixed one-image request to the gateway's explicit /v1 route", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(response());
    const result = await createImageGenerationAdapter({ connection: { ...connection, apiRoot: "https://provider.example/backend-api/codex" }, model: model("codex_lb"), secret: "fixture-secret", fetchFn }).generate({ prompt: "A purple square", parameters: { size: "1024x1024", quality: "low" } });
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe("https://provider.example/v1/images/generations");
    expect(JSON.parse(String(init!.body))).toEqual({ model: "gpt-image-2", prompt: "A purple square", size: "1024x1024", quality: "low", n: 1 });
    expect(init!.headers).toMatchObject({ authorization: "Bearer fixture-secret" });
    expect(result).toMatchObject({ width: 32, height: 32, mimeType: "image/png", usage: { inputTokens: 12, costUsd: null } });
  });
  it("uses multipart edits containing real reference bytes without setting a wrong boundary", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(response());
    await createImageGenerationAdapter({ connection, model: model("openai"), secret: "fixture-secret", fetchFn }).generate({ prompt: "Make the square blue", images: [{ bytes: png, mimeType: "image/png" }] });
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe("https://provider.example/v1/images/edits");
    const form = init!.body as FormData;
    expect(form.get("prompt")).toBe("Make the square blue");
    expect(Buffer.from(await (form.get("image[]") as Blob).arrayBuffer())).toEqual(png);
    expect(init!.headers).not.toHaveProperty("content-type");
  });
  it.each(["gemini-nano-banana-3", "gemini-nano-banana-2.1", "gemini-3.1-flash-image", "gemini-3.1-flash-lite-image", "gemini-3-pro-image", "gemini-2.5-flash-image"])(
    "sends %s controls and omits thought images from the output", async (upstreamModelId) => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ status: "completed", steps: [
      { type: "thought", content: [{ type: "image", data: "private-draft" }] },
      { type: "model_output", content: [{ type: "image", data: png.toString("base64"), mime_type: "image/png" }] }
    ] }));
    const modern = upstreamModelId.startsWith("gemini-3") || upstreamModelId.startsWith("gemini-nano-banana-");
    const thinking = upstreamModelId.startsWith("gemini-3.1-") || upstreamModelId.startsWith("gemini-nano-banana-");
    const result = await createImageGenerationAdapter({ connection, model: { ...model("gemini"), upstreamModelId }, secret: "fixture-secret", fetchFn }).generate({ prompt: "Add a circle", images: [{ bytes: png, mimeType: "image/png" }], parameters: {
      ...(modern ? { image_size: "1K" } : {}), ...(thinking ? { thinking_level: "minimal" } : {})
    } });
    const body = JSON.parse(String(fetchFn.mock.calls[0]![1]!.body));
    expect(body).toMatchObject({ model: upstreamModelId, store: false, stream: false,
      response_format: { type: "image", ...(modern ? { image_size: "1K" } : {}) },
      ...(thinking ? { generation_config: { thinking_level: "minimal" } } : {}) });
    if (!modern) expect(body.response_format.image_size).toBeUndefined();
    if (!thinking) expect(body.generation_config).toBeUndefined();
    expect(body.input[1].data).toBe(png.toString("base64"));
    expect(fetchFn.mock.calls[0]![1]!.headers).toMatchObject({ "x-goog-api-key": "fixture-secret" });
    expect(fetchFn.mock.calls[0]![1]!.headers).not.toHaveProperty("authorization");
    expect(result.bytes).toEqual(png);
    expect(result.usage.inputTokens).toBeNull();
  });
  it("preserves OpenRouter routing and privacy for generation and references", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(response());
    await createImageGenerationAdapter({ connection, model: model("openrouter"), secret: "fixture-secret", fetchFn }).generate({ prompt: "Add a circle", images: [{ bytes: png, mimeType: "image/png" }] });
    const body = JSON.parse(String(fetchFn.mock.calls[0]![1]!.body));
    expect(body.provider).toEqual({ data_collection: "deny", allow_fallbacks: false, only: ["fixture"], order: ["fixture"] });
    expect(body.input_references[0].image_url.url).toBe(`data:image/png;base64,${png.toString("base64")}`);
  });
  it("reports OpenRouter's image cost, adding the upstream charge of a BYOK call", async () => {
    const generate = async (usage: Record<string, unknown>) => (await createImageGenerationAdapter({ connection,
      model: model("openrouter"), secret: "fixture-secret", fetchFn: vi.fn<typeof fetch>().mockResolvedValue(Response.json({
        data: [{ b64_json: png.toString("base64") }], usage: { input_tokens: 12, output_tokens: 20, total_tokens: 32, ...usage }
      })) }).generate({ prompt: "A square" })).usage.costUsd;
    await expect(generate({ cost: 0.04 })).resolves.toBe(0.04);
    await expect(generate({ cost: 0.002, is_byok: true, cost_details: { upstream_inference_cost: 0.04 } })).resolves.toBe(0.042);
    // A malformed or incomplete report keeps the image and leaves the cost unreported.
    await expect(generate({ cost: 0.002, is_byok: true })).resolves.toBeNull();
    await expect(generate({ cost: "0.04" })).resolves.toBeNull();
  });
  it("does not retry ambiguous paid requests or leak response text", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response("private upstream detail fixture-secret", { status: 503 }));
    await expect(createImageGenerationAdapter({ connection, model: model("openai"), secret: "fixture-secret", fetchFn }).generate({ prompt: "A square" })).rejects.toMatchObject({ message: "image_provider_http_error", httpStatus: 503 });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
  it("reports each paid request as one content-free image provider operation", async () => {
    const observation = await captureRunObservation();
    const identity = { adapterKind: "openai_images_native", connectionId: "connection-1", providerFamily: "openai", providerModelId: "model-1" };
    const fetchFn = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response())
      .mockResolvedValueOnce(new Response("PRIVATE upstream detail fixture-secret", { status: 401 }));
    const adapter = createImageGenerationAdapter({ connection, model: model("openai"), secret: "fixture-secret", fetchFn,
      observationIdentity: identity });
    await adapter.generate({ prompt: "PRIVATE prompt" });
    await expect(adapter.generate({ prompt: "PRIVATE prompt" })).rejects.toMatchObject({ httpStatus: 401 });

    const operations = observation.records().filter((record) => record.event === "provider_operation" && record.outcome !== "started");
    expect(operations).toEqual([
      expect.objectContaining({ ...identity, stage: "image", outcome: "completed", level: "info", duration_ms: expect.any(Number) }),
      expect.objectContaining({ ...identity, stage: "image", outcome: "failed", level: "error", httpStatus: 401,
        code: "image_provider_http_error", reason: "http", duration_ms: expect.any(Number) })
    ]);
    expect(observation.records()).toContainEqual(expect.objectContaining({ event: "provider_request", stage: "image", httpStatus: 401 }));
    expect(JSON.stringify(observation.records())).not.toMatch(/PRIVATE|fixture-secret|provider\.example/);
  });
  it("keeps a valid image when provider token counts cannot be stored", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      data: [{ b64_json: png.toString("base64") }],
      usage: { input_tokens: 2_147_483_648, output_tokens: -1, total_tokens: 3.5 }
    }));
    const result = await createImageGenerationAdapter({ connection, model: model("openai"), secret: "fixture-secret", fetchFn }).generate({ prompt: "A square" });
    expect(result.bytes).toEqual(png);
    expect(result.usage).toEqual({ inputTokens: null, outputTokens: null, totalTokens: null, costUsd: null });
  });
  it("carries the usage of a completed response whose image it rejects, never of a failed request", async () => {
    const generate = (body: Response) => createImageGenerationAdapter({ connection, model: model("openrouter"), secret: "fixture-secret",
      fetchFn: vi.fn<typeof fetch>().mockResolvedValue(body) }).generate({ prompt: "A square" }).catch((error: unknown) => error);
    expect(await generate(Response.json({ data: [], usage: { input_tokens: 12, output_tokens: 20, total_tokens: 32, cost: 0.04 } })))
      .toMatchObject({ code: "image_output_missing", usage: { inputTokens: 12, outputTokens: 20, totalTokens: 32, costUsd: 0.04 } });
    expect(await generate(Response.json({ data: [{ b64_json: "AAAA" }], usage: { cost: 0.04 } })))
      .toMatchObject({ code: "image_response_invalid", usage: { inputTokens: null, costUsd: 0.04 } });
    expect(await generate(Response.json({ data: [] }))).toMatchObject({ code: "image_output_missing", usage: null });
    expect(await generate(Response.json({ usage: { cost: 0.04 } }, { status: 500 })))
      .toMatchObject({ code: "image_provider_http_error", usage: null });
  });
  it("accepts the largest measured Gemini 4K frames and names the bound a larger image breaks", async () => {
    const flat = (width: number, height: number) => sharp({ create: { width, height, channels: 3, background: "#336699" } }).jpeg().toBuffer();
    for (const [width, height] of [[3584, 4800], [6336, 2688]] as const) {
      await expect(validateGeneratedImage(await flat(width, height), "image/jpeg")).resolves.toEqual({ mimeType: "image/jpeg", width, height });
    }
    const oversized = await flat(5120, 4097);
    expect(await validateGeneratedImage(oversized, "image/jpeg").catch((error: unknown) => error)).toMatchObject({ code: "image_response_too_large",
      rejection: { bound: "pixels", width: 5120, height: 4097, byteSize: oversized.byteLength, declaredMime: "image/jpeg", detectedMime: "image/jpeg" } });
    expect(await validateGeneratedImage(Buffer.alloc(IMAGE_MAX_BYTES + 1)).catch((error: unknown) => error))
      .toMatchObject({ code: "image_response_too_large", rejection: { bound: "bytes", byteSize: IMAGE_MAX_BYTES + 1, declaredMime: "none" } });
    expect(await validateGeneratedImage(png, "image/x-private").catch((error: unknown) => error))
      .toMatchObject({ code: "image_response_invalid", rejection: { declaredMime: "other", detectedMime: "image/png" } });
    const fetchFn = vi.fn<typeof fetch>(async () => Response.json({ status: "completed", steps: [
      { type: "model_output", content: [{ type: "image", data: oversized.toString("base64"), mime_type: "image/jpeg" }] }
    ], usage: { total_input_tokens: 3, total_output_tokens: 2600, total_tokens: 2603 } }));
    expect(await createImageGenerationAdapter({ connection, model: model("gemini"), secret: "synthetic", fetchFn })
      .generate({ prompt: "A circle" }).catch((error: unknown) => error))
      .toMatchObject({ code: "image_response_too_large", rejection: { bound: "pixels" }, usage: { outputTokens: 2600 } });
  });

  it("reads a Gemini body whose thought signature is as large as the image and bounds a larger one", async () => {
    const mebibyte = new TextEncoder().encode("A".repeat(1024 * 1024));
    const body = (signatureMiB: number) => {
      const parts = (function* () {
        yield new TextEncoder().encode('{"status":"completed","steps":[{"type":"thought","signature":"');
        for (let index = 0; index < signatureMiB; index++) yield mebibyte;
        yield new TextEncoder().encode(`"},{"type":"model_output","content":[{"type":"image","mime_type":"image/jpeg","data":"${jpeg.toString("base64")}"}]}]}`);
      })();
      return new Response(new ReadableStream<Uint8Array>({ pull(controller) {
        const next = parts.next();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      } }));
    };
    // Above the former 36 MiB cap: a 4K image's base64 beside a signature of about the same size.
    const output = await createImageGenerationAdapter({ connection, model: model("gemini"), secret: "synthetic",
      fetchFn: vi.fn<typeof fetch>(async () => body(40)) }).generate({ prompt: "A circle" });
    expect(output).toMatchObject({ mimeType: "image/jpeg", width: 32, height: 32 });
    expect(await createImageGenerationAdapter({ connection, model: model("gemini"), secret: "synthetic",
      fetchFn: vi.fn<typeof fetch>(async () => body(80)) }).generate({ prompt: "A circle" }).catch((error: unknown) => error))
      .toMatchObject({ code: "image_response_too_large", rejection: { bound: "response_bytes" } });
  });

  it("validates outputs and refuses remote URLs, forged MIME or a corrupt raster", async () => {
    await expect(validateGeneratedImage(png, "image/jpeg")).rejects.toThrow("image_response_invalid");
    await expect(validateGeneratedImage(png.subarray(0, 32))).rejects.toThrow("image_response_invalid");
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ data: [{ url: "https://private.example/output" }] }));
    await expect(createImageGenerationAdapter({ connection, model: model("openai"), secret: "fixture-secret", fetchFn }).generate({ prompt: "A square" })).rejects.toThrow("image_response_invalid");
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});
