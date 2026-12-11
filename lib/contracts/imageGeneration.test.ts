import { describe, expect, it } from "vitest";
import {
  imageParameterDefinitions, normalizeImageGenerationParameters, normalizeImageModelConfiguration, requestsOversizedImage, storableImageParameterDefinitions
} from "./imageGeneration";

describe("image model controls", () => {
  it("keeps Gemini output JPEG-only without narrowing routed model formats", () => {
    expect(normalizeImageGenerationParameters({}, { profile: "gemini" }, "gemini-3-pro-image")).toEqual({});
    expect(normalizeImageGenerationParameters({ mime_type: "image/jpeg" }, { profile: "gemini" }, "gemini-3-pro-image"))
      .toEqual({ mime_type: "image/jpeg" });
    expect(() => normalizeImageGenerationParameters({ mime_type: "image/png" }, { profile: "gemini" }, "gemini-3-pro-image"))
      .toThrow("image_parameters_invalid");
    expect(normalizeImageGenerationParameters({ mime_type: "image/png" }, { profile: "openrouter", parameters: {
      mime_type: { type: "enum", values: ["image/png"] }
    } }, "vendor/image-model")).toEqual({ mime_type: "image/png" });
  });

  it("limits Flash Lite image to 1K while retaining each Gemini model's controls", () => {
    const image = { profile: "gemini" as const };
    expect(normalizeImageGenerationParameters({ image_size: "1K", thinking_level: "minimal" }, image, "gemini-3.1-flash-lite-image"))
      .toEqual({ image_size: "1K", thinking_level: "minimal" });
    for (const image_size of ["2K", "4K"]) {
      expect(() => normalizeImageGenerationParameters({ image_size }, image, "gemini-3.1-flash-lite-image")).toThrow("image_parameters_invalid");
      for (const id of ["gemini-3.1-flash-image", "gemini-3-pro-image"]) {
        expect(normalizeImageGenerationParameters({ image_size }, image, id)).toEqual({ image_size });
      }
    }
    expect(normalizeImageGenerationParameters({ image_size: "4K", thinking_level: "medium" }, image, "gemini-nano-banana-2.1"))
      .toEqual({ image_size: "4K", thinking_level: "medium" });
    // Nano Banana 3 takes 2.1's controls and the four extreme aspect ratios; its 8K frames exceed the stored-image
    // pixel bound, so 8K is not offered.
    const { aspect_ratio: ratios3, ...controls3 } = imageParameterDefinitions(image, "gemini-nano-banana-3");
    const { aspect_ratio: ratios21, ...controls21 } = imageParameterDefinitions(image, "gemini-nano-banana-2.1");
    expect(controls3).toEqual(controls21);
    expect(ratios3).toEqual({ type: "enum", values: [...(ratios21 as { values: string[] }).values, "1:4", "4:1", "1:8", "8:1"] });
    expect(normalizeImageGenerationParameters({ aspect_ratio: "1:8", image_size: "4K" }, image, "gemini-nano-banana-3"))
      .toEqual({ aspect_ratio: "1:8", image_size: "4K" });
    expect(() => normalizeImageGenerationParameters({ aspect_ratio: "1:8" }, image, "gemini-nano-banana-2.1")).toThrow("image_parameters_invalid");
    expect(normalizeImageGenerationParameters({ aspect_ratio: "21:9", image_size: "4K", thinking_level: "high" }, image, "gemini-nano-banana-3"))
      .toEqual({ aspect_ratio: "21:9", image_size: "4K", thinking_level: "high" });
    expect(() => normalizeImageGenerationParameters({ image_size: "8K" }, image, "gemini-nano-banana-3")).toThrow("image_parameters_invalid");
    expect(() => normalizeImageGenerationParameters({ thinking_level: "low" }, image, "gemini-nano-banana-3")).toThrow("image_parameters_invalid");
    expect(() => normalizeImageGenerationParameters({ thinking_level: "medium" }, image, "gemini-3.1-flash-image"))
      .toThrow("image_parameters_invalid");
    expect(imageParameterDefinitions(image, "gemini-2.5-flash-image")).not.toHaveProperty("image_size");
    expect(imageParameterDefinitions(image, "gemini-2.5-flash-image")).not.toHaveProperty("thinking_level");
  });

  it("tells output sizes past 4K, which the stored-image pixel bound would refuse after payment, from storable ones", () => {
    // OpenRouter lists 1K..8K for Nano Banana 3 (2026-12-11); its 8K frames are 8192x8192 at 1:1.
    const parameters = {
      resolution: { type: "enum" as const, values: ["1K", "2K", "4K", "8K"] },
      aspect_ratio: { type: "enum" as const, values: ["1:1", "16:9"] }
    };
    expect(storableImageParameterDefinitions(parameters)).toEqual({
      resolution: { type: "enum", values: ["1K", "2K", "4K"] }, aspect_ratio: { type: "enum", values: ["1:1", "16:9"] }
    });
    // A size control left with nothing storable is dropped rather than offered empty.
    expect(storableImageParameterDefinitions({ image_size: { type: "enum", values: ["8K", "16K"] } })).toEqual({});
    // A configuration saved with 8K before this release still reads as valid, so an administrator can open and change it.
    const image = { profile: "openrouter" as const, parameters };
    expect(normalizeImageGenerationParameters({ resolution: "8K" }, image, "google/gemini-nano-banana-3")).toEqual({ resolution: "8K" });
    expect(requestsOversizedImage({ resolution: "8K", aspect_ratio: "1:1" })).toBe(true);
    expect(requestsOversizedImage({ image_size: "16K" })).toBe(true);
    for (const size of ["1K", "2K", "4K"]) expect(requestsOversizedImage({ resolution: size, image_size: size })).toBe(false);
    expect(requestsOversizedImage({})).toBe(false);
  });

  it("keeps gateway restrictions and native model capabilities distinct", () => {
    expect(imageParameterDefinitions({ profile: "codex_lb" }, "gpt-image-2")).not.toHaveProperty("thinking_level");
    expect(() => normalizeImageGenerationParameters({ background: "transparent" }, { profile: "codex_lb" }, "gpt-image-2")).toThrow();
    expect(normalizeImageGenerationParameters({ background: "transparent" }, { profile: "openai" }, "gpt-image-2.5-sunburst")).toEqual({ background: "transparent" });
    for (const id of ["gpt-image-2.6-sunburst", "gpt-image-2.6-flare", "gpt-image-2.5-flare"]) {
      expect(normalizeImageGenerationParameters({ background: "transparent", quality: "max", size: "1536x864" }, { profile: "openai" }, id))
        .toEqual({ background: "transparent", quality: "max", size: "1536x864" });
      expect(() => normalizeImageGenerationParameters({ input_fidelity: "high" }, { profile: "openai" }, id)).toThrow();
      expect(() => normalizeImageGenerationParameters({ quality: "xhigh" }, { profile: "codex_lb" }, id)).toThrow();
      expect(() => normalizeImageGenerationParameters({ background: "transparent" }, { profile: "codex_lb" }, id)).toThrow();
    }
    expect(() => normalizeImageGenerationParameters({ input_fidelity: "high" }, { profile: "openai" }, "gpt-image-2")).toThrow();
    expect(() => normalizeImageGenerationParameters({ quality: "high" }, { profile: "gemini" }, "gemini-3.1-flash-image")).toThrow();
  });
  it("rejects arbitrary destination and generation overrides", () => {
    for (const value of [{ model: "other" }, { n: 100 }, { provider: {} }, { stream: true }, { size: "4096x4096" }, { size: "2049x1024" }]) {
      expect(() => normalizeImageGenerationParameters(value, { profile: "openai" }, "gpt-image-2")).toThrow("image_parameters_invalid");
    }
    expect(normalizeImageGenerationParameters({ size: "1536x1024", output_format: "webp", output_compression: 75 }, { profile: "openai" }, "gpt-image-2")).toHaveProperty("size", "1536x1024");
    expect(() => normalizeImageGenerationParameters({ output_format: "jpeg", background: "transparent" }, { profile: "openai" }, "gpt-image-1")).toThrow();
  });
  it("bounds routed metadata and exposes only advertised parameters", () => {
    const image = normalizeImageModelConfiguration({ profile: "openrouter", parameters: { resolution: { type: "enum", values: ["1K", "2K"] } } });
    expect(normalizeImageGenerationParameters({ resolution: "2K" }, image, "vendor/model")).toEqual({ resolution: "2K" });
    expect(() => normalizeImageGenerationParameters({ resolution: "4K" }, image, "vendor/model")).toThrow();
    expect(() => normalizeImageModelConfiguration({ profile: "openrouter", parameters: { provider: { type: "enum", values: ["other"] } } })).toThrow();
    expect(() => normalizeImageModelConfiguration({ profile: "openai", parameters: {} })).toThrow();
  });
});
