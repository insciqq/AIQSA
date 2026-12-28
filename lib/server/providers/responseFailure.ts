import { markProviderErrorDetail, providerErrorCode } from "./providerErrorCode";

const RESPONSE_FAILURE = Symbol.for("aiqsa.provider-response-failure");

/** Identifies a decoder failure without changing the transport's retry code. */
export function isProviderResponseFailure(error: unknown): boolean {
  try {
    return typeof error === "object" && error !== null &&
      (Object.getOwnPropertyDescriptor(error, RESPONSE_FAILURE)?.value === true || providerErrorCode(error) !== null);
  } catch { return false; }
}

function responseError(message: string): Error {
  return Object.defineProperty(new Error(message), RESPONSE_FAILURE, { value: true });
}

const unsupportedCodes = new Set([
  "unsupported_parameter", "unsupported_value", "unsupported_feature", "unsupported_content_type",
  "unsupported_image", "unsupported_file", "unsupported_file_type"
]);
const blockedCodes = new Set([
  "invalid_api_key", "authentication_error", "permission_denied", "insufficient_quota",
  "credit_balance_exhausted", "organization_spend_limit_exceeded", "project_spend_limit_exceeded",
  "organization_usage_limit_exceeded", "content_filter", "invalid_model", "model_not_found",
  "unsupported_model", "model_not_supported", "model_not_available", "unsupported", "not_supported"
]);
// Reviewed account quota/balance identities among the blocked codes. Only the
// body code qualifies, never message text.
const quotaCodes = new Set([
  "insufficient_quota", "credit_balance_exhausted", "organization_spend_limit_exceeded",
  "project_spend_limit_exceeded", "organization_usage_limit_exceeded"
]);

/** Whether a JSON error body (`{ "error": { "code" } }`) names one of those identities. */
export function providerQuotaExhaustedBody(text: string): boolean {
  try {
    const body = JSON.parse(text) as { error?: { code?: unknown; type?: unknown } | null } | null;
    const error = body?.error;
    return typeof error === "object" && error !== null &&
      [error.code, error.type].some((identity) => typeof identity === "string" && quotaCodes.has(identity));
  } catch { return false; }
}

// The provider rejected a value in the request, as with an image over its size limit. Sending it again cannot change
// that, and the rejection arrives as a failed response on an HTTP 200, so no status says it either.
const rejectedRequestCodes = new Set(["invalid_value"]);

// The gateway's upstream connection outlived its limit, not the request: Codex LB keeps one upstream Responses
// WebSocket per routing key, the upstream ends it after 60 minutes, and the gateway answers the next request on that key
// with this code, as an HTTP 400 or a failed response. A new connection takes the same request, and the attempt sent
// again carries a new routing key (production 2026-11-14: an hourly task failed about once a day on the HTTP 400).
const connectionExpiredCodes = new Set(["websocket_connection_limit_reached"]);

/** The gateway closed its upstream connection, not the request (`connectionExpired`): sent again like a dropped stream. */
export function isProviderConnectionExpired(error: unknown): boolean {
  try {
    return typeof error === "object" && error !== null &&
      Object.getOwnPropertyDescriptor(error, "connectionExpired")?.value === true;
  } catch { return false; }
}

const unsupportedMessage = /\b(?:does not support|do not support|not supported|unsupported)\b/iu;
const capabilityMessage = /\b(?:inputs?|output formats?|response formats?|images?|vision|pdfs?|documents?|files?|json|schemas?|structured outputs?|tools?|function calling|response_format|input_image|input_file)\b|\b(?:this|the|requested) (?:request|feature|input|capability)\b/iu;
// Bare "input" may refer to an unrelated input parameter such as reasoning.
// Require an input modality/file marker before claiming PDF incompatibility.
const inputMessage = /\b(?:images?|vision|pdfs?|documents?|files?|input_image|input_file)\b/iu;
const unsupportedInputCodes = new Set(["unsupported_content_type", "unsupported_image", "unsupported_file", "unsupported_file_type"]);
const blockedMessage = /\b(?:api[ -]?key|authentication|permission|access denied|unauthorized|forbidden|quota|credits?|billing|balance|spend limit|usage limit|policy|safety|moderation|country|region|account|organization|project)\b|\b(?:unknown|invalid|unsupported) model\b|\bmodel(?:\s+\S+){0,3}\s+(?:not found|does not exist|is not available|is not supported)\b/iu;

const accessFailureMessage = /\b(?:invalid|incorrect|expired|revoked) (?:api[ -]?key|credentials?)\b|\b(?:unauthorized|forbidden|permission denied|access denied|insufficient quota|quota exceeded|quota exhausted|insufficient credits|insufficient balance|unknown model|invalid model)\b/iu;

const openRouterRoutingMessages = {
  openrouter_required_parameters_unavailable:
    "OpenRouter has no endpoint that supports the required request parameters. Ask an administrator to review the selected model's routing and tool support before retrying.",
  openrouter_routing_unavailable:
    "OpenRouter has no endpoint matching the request's routing requirements. Ask an administrator to review the selected model's routing settings before retrying."
} as const;

export const PROVIDER_CONTEXT_LENGTH_EXCEEDED = "provider_context_length_exceeded";

/** Token counts a provider stated in a context-length rejection, carried as
 * own error properties beside the stable code. */
export type ProviderContextLengthCounts = Readonly<{
  reportedMaximumTokens?: number;
  reportedPromptTokens?: number;
}>;

/** A positive token count no larger than any real context window. */
export function reportedContextTokens(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 100_000_000 ? value : undefined;
}

function contextLengthCounts(prompt: unknown, maximum: unknown): ProviderContextLengthCounts {
  const reportedPromptTokens = reportedContextTokens(typeof prompt === "string" ? Number(prompt) : prompt);
  const reportedMaximumTokens = reportedContextTokens(typeof maximum === "string" ? Number(maximum) : maximum);
  return {
    ...(reportedMaximumTokens !== undefined ? { reportedMaximumTokens } : {}),
    ...(reportedPromptTokens !== undefined ? { reportedPromptTokens } : {})
  };
}

/** Reviewed rejection sentences; the prompt and maximum counts are taken
 * only where the sentence states them. */
function contextLengthMessage(message: string): ProviderContextLengthCounts | null {
  // Anthropic Messages: "prompt is too long: P tokens > M maximum"; older
  // models: "input length and `max_tokens` exceed context limit: P + O > M".
  if (/^prompt is too long\b/iu.test(message)) {
    const counts = /^prompt is too long: (\d{1,9}) tokens > (\d{1,9}) maximum/iu.exec(message);
    return contextLengthCounts(counts?.[1], counts?.[2]);
  }
  let match = /^input length and `?max_tokens`? exceed context limit: (\d{1,9}) \+ \d{1,9} > (\d{1,9})/iu.exec(message);
  if (match) return contextLengthCounts(match[1], match[2]);
  // Gemini: "The input token count (P) exceeds the maximum number of tokens
  // allowed (M)"; Vertex: "... the input token count is P but model only
  // supports up to M". Kept for other Google endpoints and wordings: the
  // Gemini Interactions API answers an oversized input with its generic
  // `invalid_request` envelope instead (see geminiInteractionsTransport.ts).
  if (/\binput token count\b[^.]{0,120}?\b(?:exceeds the maximum number of tokens|only supports up to)\b/iu.test(message)) {
    return contextLengthCounts(/\binput token count\s*(?:is\s*)?\(?(\d{1,9})\)?/iu.exec(message)?.[1],
      /\b(?:tokens allowed|supports up to)\s*\(?(\d{1,9})\)?/iu.exec(message)?.[1]);
  }
  // OpenAI-style (Chat Completions, DeepSeek, OpenRouter): "maximum context
  // length is M tokens. However, you requested T tokens (P in the messages,
  // O in the completion)", "your messages resulted in P tokens" or
  // "requested about T tokens (P of text input, ...)".
  match = /\bmaximum context length is (\d{1,9}) tokens\b/iu.exec(message);
  if (match) {
    const prompt = /\((\d{1,9}) (?:in the messages|of text input)\b/iu.exec(message) ??
      /\b(?:resulted in|requested(?: about)?) (\d{1,9}) tokens\b/iu.exec(message);
    return contextLengthCounts(prompt?.[1], match[1]);
  }
  // OpenAI: "Input tokens exceed the configured limit of M tokens. Your messages resulted in P tokens."
  match = /\binput tokens exceed the configured limit of (\d{1,9}) tokens\b/iu.exec(message);
  return match ? contextLengthCounts(/\bresulted in (\d{1,9}) tokens\b/iu.exec(message)?.[1], match[1]) : null;
}

/**
 * Classifies a provider error detail as a context-length rejection, in memory:
 * the explicit OpenAI `context_length_exceeded` code or a reviewed message
 * shape. Only the bounded counts leave; the message and body never do.
 */
export function providerContextLengthRejection(
  detail: Readonly<Record<string, unknown>> | null | undefined
): ProviderContextLengthCounts | null {
  if (!detail) return null;
  const counts = contextLengthMessage(typeof detail.message === "string" ? detail.message.slice(0, 2_048) : "");
  return counts ?? (detail.code === "context_length_exceeded" ? {} : null);
}

/** The reviewed context-length facts of a classified failure, for a transport
 * error that re-wraps it. */
export function providerContextLengthFacts(failure: unknown): Readonly<{ code: typeof PROVIDER_CONTEXT_LENGTH_EXCEEDED } & ProviderContextLengthCounts> | null {
  if (typeof failure !== "object" || failure === null || !("code" in failure) ||
    failure.code !== PROVIDER_CONTEXT_LENGTH_EXCEEDED) return null;
  const value = failure as ProviderContextLengthCounts;
  return { code: PROVIDER_CONTEXT_LENGTH_EXCEEDED, ...contextLengthCounts(value.reportedPromptTokens, value.reportedMaximumTokens) };
}

export function openRouterRoutingFailureCode(value: unknown): keyof typeof openRouterRoutingMessages | null {
  const code = typeof value === "object" && value !== null && "code" in value ? value.code : null;
  return typeof code === "string" && Object.hasOwn(openRouterRoutingMessages, code)
    ? code as keyof typeof openRouterRoutingMessages : null;
}

export function openRouterRoutingFailureMessage(code: keyof typeof openRouterRoutingMessages): string {
  return openRouterRoutingMessages[code];
}

/** Retains only a reviewed failure category and the provider's reviewed error
 * identity (`providerErrorCode.ts`), never the upstream message or body. */
export function providerResponseFailure(
  message: string,
  response: Readonly<Record<string, unknown>>,
  context?: Readonly<{ httpStatus: number; providerName: string }>
): Error {
  const detail = typeof response.error === "object" && response.error !== null
    ? response.error as Record<string, unknown> : null;
  const incomplete = typeof response.incomplete_details === "object" && response.incomplete_details !== null
    ? response.incomplete_details as Record<string, unknown> : null;
  const messageText = typeof detail?.message === "string" ? detail.message.slice(0, 2_048) : "";
  // OpenRouter's routing 404 is distinct from a missing model. Only known
  // no-eligible-endpoint messages and a closed routing-step vocabulary qualify;
  // raw messages, funnels and private metadata never leave this decoder.
  if (context?.providerName === "OpenRouter" && context.httpStatus === 404 &&
    !(typeof detail?.code === "string" && blockedCodes.has(detail.code)) &&
    !accessFailureMessage.test(messageText) &&
    /^No endpoints found that (?:support |match (?:your|the requested) (?:data policy|privacy|routing))/iu.test(messageText)) {
    const metadata = typeof detail?.metadata === "object" && detail.metadata !== null
      ? detail.metadata as Record<string, unknown> : null;
    const step = metadata?.failed_routing_step;
    const parameters = /^No endpoints found that support (?:the provided|(?:all )?(?:the )?requested) parameters\b/iu.test(messageText) ||
      step === "parameters" || step === "required_parameters";
    const code = parameters ? "openrouter_required_parameters_unavailable" : "openrouter_routing_unavailable";
    return markProviderErrorDetail(Object.assign(responseError(openRouterRoutingFailureMessage(code)), { code }), detail);
  }
  // A streamed `error` event carries its code and message at the top level.
  const contextLength = providerContextLengthRejection(detail ?? (response.type === "error" ? response : null));
  const hasUnsupportedMessage = unsupportedMessage.test(messageText);
  const explicitlyBlocked = typeof detail?.code === "string" && blockedCodes.has(detail.code) ||
    incomplete?.reason === "content_filter" || accessFailureMessage.test(messageText) ||
    hasUnsupportedMessage && blockedMessage.test(messageText);
  const explicitlyUnsupported = typeof detail?.code === "string" && unsupportedCodes.has(detail.code) ||
    hasUnsupportedMessage && capabilityMessage.test(messageText);
  const code = response.status === "cancelled" ? "provider_response_cancelled"
    : contextLength ? PROVIDER_CONTEXT_LENGTH_EXCEEDED
    : explicitlyBlocked ? "provider_response_not_retryable"
      : explicitlyUnsupported ? "provider_capability_unsupported"
        : hasUnsupportedMessage ? "provider_response_not_retryable"
          : typeof detail?.code === "string" && rejectedRequestCodes.has(detail.code) ? "provider_request_rejected" : undefined;
  const unsupportedInput = code === "provider_capability_unsupported" &&
    (typeof detail?.code === "string" && unsupportedInputCodes.has(detail.code) ||
      hasUnsupportedMessage && inputMessage.test(messageText));
  const choice = Array.isArray(response.choices) ? response.choices[0] : null;
  const choiceRecord = choice && typeof choice === "object" ? choice as Record<string, unknown> : null;
  const choiceMessage = choiceRecord?.message && typeof choiceRecord.message === "object" ? choiceRecord.message as Record<string, unknown> : null;
  const refusal = incomplete?.reason === "content_filter" || detail?.code === "content_filter" ||
    choiceRecord?.finish_reason === "content_filter" || typeof choiceMessage?.refusal === "string" && choiceMessage.refusal.length > 0;
  const capabilityFailureReason = refusal ? "refusal" : incomplete?.reason === "max_output_tokens" || choiceRecord?.finish_reason === "length" ? "budget_exhausted" : undefined;
  const quotaExhausted = code === "provider_response_not_retryable" && typeof detail?.code === "string" && quotaCodes.has(detail.code);
  const connectionExpired = code === undefined && typeof detail?.code === "string" && connectionExpiredCodes.has(detail.code);
  return markProviderErrorDetail(Object.assign(responseError(message), code ? { code } : {}, contextLength ?? {},
    unsupportedInput ? { unsupportedInput: true } : {}, capabilityFailureReason ? { capabilityFailureReason } : {},
    quotaExhausted ? { quotaExhausted: true } : {}, connectionExpired ? { connectionExpired: true } : {}),
    detail ?? (response.type === "error" ? response : null));
}
