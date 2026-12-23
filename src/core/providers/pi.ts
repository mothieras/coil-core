import { throwIfAborted, ExecutionStoppedError } from "../loop/cancellation.js";
import type {
  Api,
  AssistantMessage,
  Context,
  FetchFunction,
  Model,
  ProviderResponse,
  ProviderStreamOptions,
} from "@earendil-works/pi-ai";
import { getFallbackModel, getModel } from "../config/index.js";
import { getModelsCollection } from "./catalog.js";
import { ProviderRequestError, headerGetter, httpStatusFromMessage } from "./errors.js";
import { resolveModel } from "./model.js";
import type { Provider, ProviderCallOptions, ProviderRequest } from "./types.js";

export type PiAiComplete = (
  model: Model<Api>,
  context: Context,
  options?: ProviderStreamOptions,
) => Promise<AssistantMessage>;

export type PiAiProviderDeps = {
  /** Explicit model selection, independent of the environment's model and fallback. */
  model?: Model<Api> | undefined;
  complete?: PiAiComplete | undefined;
  resolveModel?: ((modelId: string) => Model<Api>) | undefined;
  fetch?: FetchFunction | undefined;
};

function supportsFetchCapture(api: Api): boolean {
  return api === "anthropic-messages" || api.startsWith("openai");
}

/**
 * pi-ai backed provider. pi-ai reports request failures inside the assistant
 * message, so `generate` rethrows them as ProviderRequestError carrying the
 * HTTP status/headers; the loop's recovery classifiers depend on that shape.
 * `onResponse` is not called for non-2xx responses, hence the fetch wrapper.
 */
export function createPiAiProvider(deps: PiAiProviderDeps = {}): Provider {
  const resolve = deps.resolveModel ?? resolveModel;
  const model = deps.model ?? resolve(getModel());
  const fallbackId = deps.model === undefined ? getFallbackModel() : undefined;
  const baseFetch = deps.fetch ?? globalThis.fetch;

  return {
    model,
    ...(fallbackId !== undefined ? { fallbackModel: resolve(fallbackId) } : {}),
    async generate(
      activeModel: Model<Api>,
      request: ProviderRequest,
      options?: ProviderCallOptions,
    ): Promise<AssistantMessage> {
      throwIfAborted(options?.signal);
      const context: Context = {
        messages: request.messages,
        tools: request.tools,
        ...(request.system !== undefined ? { systemPrompt: request.system } : {}),
      };
      let captured: ProviderResponse | undefined;
      const captureFetch: FetchFunction = async (input, init) => {
        const response = await baseFetch(input, init);
        captured = {
          status: response.status,
          headers: Object.fromEntries(response.headers.entries()),
        };
        return response;
      };
      const callOptions: ProviderStreamOptions = {
        maxRetries: 0,
        ...(options?.signal !== undefined ? { signal: options.signal } : {}),
        ...(options?.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
        ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(supportsFetchCapture(activeModel.api) ? { fetch: captureFetch } : {}),
        onResponse: (response: ProviderResponse) => {
          captured = response;
        },
      };

      const failure = (message: string, cause?: unknown) => {
        const thrown = cause as
          { status?: unknown; headers?: Record<string, string> | Headers } | undefined;
        const http = captured && captured.status >= 400 ? captured : undefined;
        const status =
          typeof thrown?.status === "number" && thrown.status >= 400
            ? thrown.status
            : (http?.status ?? httpStatusFromMessage(message));
        const headers = thrown?.headers;
        const direct =
          headers && typeof headers.get === "function"
            ? (headers as Headers)
            : headerGetter(headers as Record<string, string> | undefined);
        const response = headerGetter(http?.headers);
        return new ProviderRequestError(message, {
          cause,
          status,
          headers:
            direct && response
              ? { get: (name) => direct.get(name) ?? response.get(name) }
              : (direct ?? response),
        });
      };
      let message: AssistantMessage;
      try {
        message =
          deps.complete !== undefined
            ? await deps.complete(activeModel, context, callOptions)
            : await getModelsCollection().complete(activeModel, context, callOptions);
      } catch (error) {
        throwIfAborted(options?.signal);
        if (error instanceof ExecutionStoppedError) throw error;
        const message = (error as { message?: unknown } | null)?.message;
        throw failure(typeof message === "string" ? message : String(error), error);
      }
      throwIfAborted(options?.signal);

      if (message.stopReason === "error" || message.stopReason === "aborted") {
        throw failure(message.errorMessage ?? "Provider request ended with " + message.stopReason);
      }
      return message;
    },
  };
}

export function createDefaultProvider(): Provider {
  return createPiAiProvider();
}
