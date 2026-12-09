// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { serializeEvent } from "../observability/runtime.cjs";
import { createFetchAnthropicMessagesClient } from "./anthropicMessages";
import { createFetchDeepSeekResponsesClient } from "./deepSeekResponsesTransport";
import { createFetchGeminiInteractionsClient } from "./geminiInteractionsTransport";
import { createFetchOpenAIChatCompletionClient } from "./openaiCompatibleChatTransport";
import { parseOpenAIResponsesSse } from "./openaiResponsesResponse";
import { createFetchOpenAIResponsesClient } from "./openaiResponsesTransport";
import {
  inheritProviderErrorCode, markProviderErrorCode, providerErrorCode, providerErrorCodeOf, providerErrorCodeOfBody, providerErrorParam,
  providerErrorParamOf
} from "./providerErrorCode";
import { createTelemetryAggregator } from "../telemetry/aggregator";
import { projectAdminHealthIncident } from "../admin/health/service";
import { observedFailure, observeProviderOperation, observeProviderRoundRetry } from "./providerObservability";
import { providerResponseFailure } from "./responseFailure";

const identity = { adapterKind: "openai_responses_compatible", providerFamily: "openai_compatible", connectionId: "connection-safe",
  providerModelId: "model-safe" };
const CANARY = "PRIVATE_PROVIDER_MESSAGE_CANARY";

function capture() {
  const writer = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  return () => writer.mock.calls.flatMap(([chunk]) => {
    try { return [JSON.parse(String(chunk)) as Record<string, unknown>]; } catch { return []; }
  });
}

function sseBody(events: readonly Record<string, unknown>[]): ReadableStream<Uint8Array> {
  const text = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
  return new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(text)); controller.close(); } });
}

describe("provider error identity", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("keeps a reviewed code, else type or Google status, and names any other identity `other`", () => {
    expect(providerErrorCodeOf({ code: "server_is_overloaded", type: "server_error", message: CANARY })).toBe("server_is_overloaded");
    expect(providerErrorCodeOf({ code: "brand_new_code", type: "server_error" })).toBe("server_error");
    expect(providerErrorCodeOf({ code: 429, status: "RESOURCE_EXHAUSTED", message: CANARY })).toBe("resource_exhausted");
    expect(providerErrorCodeOf({ type: "overloaded_error", message: CANARY })).toBe("overloaded_error");
    expect(providerErrorCodeOf({ code: "brand_new_code", message: CANARY })).toBe("other");
    expect(providerErrorCodeOf({ code: `${CANARY} with spaces` })).toBe("other");
    expect(providerErrorCodeOf({ code: "x".repeat(100) })).toBe("other");
    // A numeric status and a streamed event's own type name no failure.
    expect(providerErrorCodeOf({ code: "502", type: "error", message: CANARY })).toBeNull();
    expect(providerErrorCodeOf({ message: CANARY })).toBeNull();
    expect(providerErrorCodeOf(null)).toBeNull();
    expect(providerErrorCodeOfBody(JSON.stringify({ error: { code: "rate_limit_exceeded", message: CANARY } }))).toBe("rate_limit_exceeded");
    expect(providerErrorCodeOfBody(JSON.stringify({ type: "error", code: "stream_incomplete" }))).toBe("stream_incomplete");
    expect(providerErrorCodeOfBody(JSON.stringify([{ error: { code: 503, status: "UNAVAILABLE" } }]))).toBe("unavailable");
    expect(providerErrorCodeOfBody(`<html>${CANARY}</html>`)).toBeNull();
  });

  it("marks a failure without exposing the identity to spreads, JSON or Object.assign", () => {
    const error = markProviderErrorCode(new Error("provider_response_failed"), "server_error");
    expect(providerErrorCode(error)).toBe("server_error");
    expect(Object.keys(error)).toEqual([]);
    expect(JSON.stringify({ ...error })).toBe("{}");
    expect(providerErrorCode(Object.assign(new Error("copy"), error))).toBeNull();
    // The first identity wins; an unreviewed value never becomes one.
    expect(providerErrorCode(markProviderErrorCode(error, "rate_limit_exceeded"))).toBe("server_error");
    expect(providerErrorCode(markProviderErrorCode(new Error("x"), CANARY))).toBeNull();
    expect(providerErrorCode(inheritProviderErrorCode(new Error("wrapper"), error))).toBe("server_error");
    expect(markProviderErrorCode(Object.freeze(new Error("frozen")), "server_error")).toBeInstanceOf(Error);
    expect(observedFailure(error).provider_error_code).toBe("server_error");
    expect(providerErrorCode(providerResponseFailure("provider_response_failed", {
      error: { code: "context_length_exceeded", message: CANARY } }))).toBe("context_length_exceeded");
  });

  it("names the identity of an HTTP failure in every native transport's operation record, never the message", async () => {
    const body = (detail: Record<string, unknown>) => async () => Response.json({ error: { ...detail, message: CANARY } }, { status: 502 });
    const sends = [
      ["server_is_overloaded", () => createFetchOpenAIResponsesClient({ apiKey: "synthetic",
        fetchFn: body({ type: "server_error", code: "server_is_overloaded" }) }).create({})],
      ["rate_limit_exceeded", () => createFetchOpenAIChatCompletionClient({ bodyMissingError: "missing",
        endpoint: "https://compatible.test/v1/chat/completions", fetchFn: body({ code: "rate_limit_exceeded" }),
        headers: { authorization: "Bearer synthetic" }, invalidJsonError: "invalid", notObjectError: "not_object",
        providerName: "Compatible" }).createChatCompletion({})],
      ["overloaded_error", () => createFetchAnthropicMessagesClient({ apiKey: "synthetic",
        fetchFn: body({ type: "overloaded_error" }) }).createMessage({})],
      ["other", () => createFetchDeepSeekResponsesClient({ apiKey: "synthetic", fetchFn: body({ type: "brand_new_type" }) }).create({})],
      ["unavailable", () => createFetchGeminiInteractionsClient({ apiKey: "synthetic",
        fetchFn: body({ code: 502, status: "UNAVAILABLE" }) }).createInteraction({})]
    ] as const;
    for (const [code, send] of sends) {
      const records = capture();
      await observeProviderOperation(identity, "answer", send).catch(() => undefined);
      expect(records()).toContainEqual(expect.objectContaining({ event: "provider_operation", outcome: "failed", httpStatus: 502,
        provider_error_code: code }));
      expect(JSON.stringify(records())).not.toContain(CANARY);
      vi.restoreAllMocks();
    }
  });

  it("carries a streamed failure's identity through the dropped-round decision and its record", async () => {
    const error = await (async () => {
      for await (const event of parseOpenAIResponsesSse({ background: false, stream: true, responseBody: sseBody([
        { type: "response.created", response: { id: "resp_1", status: "in_progress" } },
        { type: "response.failed", response: { id: "resp_1", status: "failed", error: { code: "server_error", message: CANARY } } }
      ]) })) void event;
    })().catch((failure: unknown) => failure);
    expect(providerErrorCode(error)).toBe("server_error");
    const records = capture();
    observeProviderRoundRetry(identity, { action: "retry", attempt: 1, delayMs: 2_000, error });
    expect(records()).toEqual([expect.objectContaining({ event: "provider_retry", action: "retry", provider_error_code: "server_error" })]);
    expect(JSON.stringify(records())).not.toContain(CANARY);
  });

  it("validates the field at the logging leaf: an unreviewed value is `other`", () => {
    const line = (value: string) => JSON.parse(serializeEvent("run_execution", {
      run_id: "run-1", stage: "execution", outcome: "failed", code: "provider_server_error", provider_error_code: value
    })!) as Record<string, unknown>;
    expect(line("server_is_overloaded").provider_error_code).toBe("server_is_overloaded");
    expect(line(CANARY).provider_error_code).toBe("other");
  });
});

describe("the parameter a provider rejected", () => {
  afterEach(() => { vi.restoreAllMocks(); });
  const PATH = "input[3].content[1].image_url";

  it("keeps a field path, names any other value `other`, and is absent when the provider named none", () => {
    expect(providerErrorParamOf({ code: "invalid_value", param: PATH, message: CANARY })).toBe(PATH);
    expect(providerErrorParamOf({ param: "messages.2.content" })).toBe("messages.2.content");
    expect(providerErrorParamOf({ param: "x".repeat(128) })).toBe("x".repeat(128));
    for (const hostile of [CANARY + " with spaces", "x".repeat(129), "input/3", "input[3]\nSELECT", "ключ", "input-3", 42, { path: PATH }, [PATH]]) {
      expect(providerErrorParamOf({ code: "invalid_value", param: hostile })).toBe("other");
    }
    for (const absent of [{ code: "invalid_value" }, { param: null }, { param: "" }, null, "invalid_value"]) {
      expect(providerErrorParamOf(absent)).toBeNull();
    }
  });

  it("travels with the failure out of sight of spreads and JSON, through a re-wrap, into the observed failure", () => {
    const failure = providerResponseFailure("provider_response_failed", { error: { code: "invalid_value", param: PATH, message: CANARY } });
    expect(failure).toMatchObject({ code: "provider_request_rejected" });
    expect(providerErrorParam(failure)).toBe(PATH);
    expect(JSON.stringify({ ...failure })).not.toContain(PATH);
    expect(Object.keys(failure)).not.toContain("providerErrorParam");
    const wrapped = inheritProviderErrorCode(new Error("wrapper"), failure);
    expect(providerErrorParam(wrapped)).toBe(PATH);
    expect(observedFailure(wrapped)).toMatchObject({ provider_error_code: "invalid_value", provider_error_param: PATH });
    expect(observedFailure(providerResponseFailure("x", { error: { code: "invalid_value", param: `${CANARY} text` } })).provider_error_param)
      .toBe("other");
    expect(observedFailure(providerResponseFailure("x", { error: { code: "invalid_value", message: CANARY } }))).not.toHaveProperty("provider_error_param");
    // Only the decoder's own mark counts: a copied or parsed property of that name never does.
    expect(providerErrorParam(Object.assign(new Error("forged"), { providerErrorParam: "input.forged" }))).toBeNull();
  });

  it("names it in the operation record of a rejected request and of a failed response, never the message", async () => {
    const rejected = createFetchOpenAIResponsesClient({ apiKey: "synthetic", fetchFn: async () => Response.json({ error: {
      code: "invalid_value", message: CANARY, param: PATH, type: "invalid_request_error" } }, { status: 400 }) });
    const failedStream = async () => {
      for await (const event of parseOpenAIResponsesSse({ background: false, stream: true, responseBody: sseBody([
        { type: "response.created", response: { id: "resp_1", status: "in_progress" } },
        { type: "response.failed", response: { id: "resp_1", status: "failed", error: { code: "invalid_value", message: CANARY,
          param: `${CANARY} not a path` } } }
      ]) })) void event;
    };
    const sends: ReadonlyArray<readonly [string, () => Promise<unknown>]> = [[PATH, () => rejected.create({})], ["other", failedStream]];
    for (const [param, send] of sends) {
      const records = capture();
      await observeProviderOperation(identity, "answer", send).catch(() => undefined);
      expect(records()).toContainEqual(expect.objectContaining({ event: "provider_operation", outcome: "failed",
        code: "provider_request_rejected", provider_error_code: "invalid_value", provider_error_param: param }));
      expect(JSON.stringify(records())).not.toContain(CANARY);
      vi.restoreAllMocks();
    }
    const records = capture();
    await observeProviderOperation(identity, "answer", () => createFetchOpenAIResponsesClient({ apiKey: "synthetic",
      fetchFn: async () => Response.json({ error: { code: "invalid_value", message: CANARY } }, { status: 400 }) }).create({}))
      .catch(() => undefined);
    expect(records().find((record) => record.event === "provider_operation")).not.toHaveProperty("provider_error_param");
  });

  it("names it from the HTTP 400 body of every native transport whose errors carry a `param`, and of none other", async () => {
    const reject = (detail: Record<string, unknown>) => async () => Response.json({ error: { ...detail, message: CANARY } }, { status: 400 });
    const openAiShaped = { code: "invalid_value", param: PATH, type: "invalid_request_error" };
    const sends: ReadonlyArray<readonly [string | undefined, () => Promise<unknown>]> = [
      [PATH, () => createFetchOpenAIResponsesClient({ apiKey: "synthetic", fetchFn: reject(openAiShaped) }).create({})],
      [PATH, () => createFetchDeepSeekResponsesClient({ apiKey: "synthetic", fetchFn: reject(openAiShaped) }).create({})],
      [PATH, () => createFetchOpenAIChatCompletionClient({ bodyMissingError: "missing",
        endpoint: "https://compatible.test/v1/chat/completions", fetchFn: reject(openAiShaped),
        headers: { authorization: "Bearer synthetic" }, invalidJsonError: "invalid", notObjectError: "not_object",
        providerName: "Compatible" }).createChatCompletion({})],
      // Anthropic and Gemini error bodies name no parameter.
      [undefined, () => createFetchAnthropicMessagesClient({ apiKey: "synthetic",
        fetchFn: reject({ type: "invalid_request_error" }) }).createMessage({})],
      [undefined, () => createFetchGeminiInteractionsClient({ apiKey: "synthetic",
        fetchFn: reject({ code: 400, status: "INVALID_ARGUMENT" }) }).createInteraction({})]
    ];
    for (const [param, send] of sends) {
      const records = capture();
      const failure = await observeProviderOperation(identity, "answer", send).catch((error: unknown) => error);
      const operation = records().find((record) => record.event === "provider_operation" && record.outcome === "failed");
      expect(operation).toMatchObject({ httpStatus: 400 });
      expect(operation?.provider_error_param).toBe(param);
      // The run's own record reads the same failure (`failureCauseFields` in engine/execution.ts).
      expect(observedFailure(failure).provider_error_param).toBe(param);
      expect(JSON.stringify(records())).not.toContain(CANARY);
      vi.restoreAllMocks();
    }
  });

  it("validates the field at the logging leaf and keeps it in the incident's details", () => {
    const line = (event: "run_execution" | "provider_operation", value: unknown) => JSON.parse(serializeEvent(event, {
      run_id: "run-1", stage: event === "run_execution" ? "execution" : "answer", outcome: "failed", code: "provider_request_rejected",
      // A value of any type, as a caller might pass it: the leaf decides what is written.
      provider_error_code: "invalid_value", provider_error_param: value as string | undefined
    })!) as Record<string, unknown>;
    for (const event of ["run_execution", "provider_operation"] as const) {
      expect(line(event, PATH).provider_error_param).toBe(PATH);
      expect(line(event, CANARY + " text").provider_error_param).toBe("other");
      expect(line(event, 7).provider_error_param).toBe("other");
      expect(line(event, undefined)).not.toHaveProperty("provider_error_param");
    }
    const aggregator = createTelemetryAggregator();
    aggregator.observe(line("run_execution", PATH));
    const incidents = aggregator.drain().incidents;
    expect(incidents).toEqual([expect.objectContaining({ event: "run_execution",
      details: expect.objectContaining({ provider_error_code: "invalid_value", provider_error_param: PATH }) })]);
    // What an administrator sees of it in Admin › Health and in the agent report.
    const shown = projectAdminHealthIncident({ ...incidents[0]!, id: "incident-1" }, { connections: new Map(), models: new Map() });
    expect(shown.details).toEqual(expect.arrayContaining([{ key: "provider_error_code", value: "invalid_value" },
      { key: "provider_error_param", value: PATH }]));
  });
});
