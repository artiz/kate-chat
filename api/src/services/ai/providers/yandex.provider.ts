import {
  CompleteChatRequest,
  ModelResponse,
  ProviderInfo,
  StreamCallbacks,
  AIModelInfo,
  UsageCostInfo,
  EmbeddingsResponse,
  GetEmbeddingsRequest,
  ModelMessage,
  ChatResponseStatus,
} from "@/types/ai.types";
import { YANDEX_MODELS, YandexModel } from "@/config/ai/yandex";
import { fetch } from "undici";
import { BaseApiProvider } from "./base.provider";
import { ConnectionParams } from "@/middleware/auth.middleware";
import { type OpenAiParamsProcessor, type OpenAIProtocolBase } from "../protocols/openai.protocol";
import { OpenAICompletionsProtocol } from "../protocols/openai.completions.protocol";
import { OpenAIResponsesProtocol } from "../protocols/openai.responses.protocol";
import { YandexWebSearch } from "../tools/yandex.web_search";
import { globalConfig } from "@/global-config";
import { FileContentLoader } from "@/services/data/s3.service";
import { notEmpty } from "@/utils/assert";
import { getErrorMessage } from "@/utils/errors";
import { ApiProvider, CredentialSourceType, MessageRole, ModelType, ResponseStatus, ToolType } from "@/types/api";
import { ModelProtocolErrorProcessor } from "../protocols/common";
import OpenAI from "openai";

class YandexProtocolErrorProcessor implements ModelProtocolErrorProcessor {
  isInputTooLargeError(error: unknown): boolean {
    return error instanceof Error && error.message.includes("number of input tokens must be no more than");
  }
  isRateLimitError(error: unknown): boolean {
    return false;
  }
}

class YandexAiParamsProcessor implements OpenAiParamsProcessor {
  completionRequest(
    inputRequest: CompleteChatRequest,
    params: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming
  ): OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming {
    return params; // No special processing needed for chat completions
  }

  responsesRequest(
    inputRequest: CompleteChatRequest,
    params: OpenAI.Responses.ResponseCreateParamsNonStreaming
  ): OpenAI.Responses.ResponseCreateParamsNonStreaming {
    const { modelId, settings = {} } = inputRequest;
    const { thinking } = settings;
    if (modelId.includes("deepseek")) {
      if (!thinking) {
        params.reasoning = {
          effort: "none",
        } as unknown as OpenAI.Responses.ResponseCreateParamsNonStreaming["reasoning"];
      }
    }

    return params;
  }
}

const YANDEX_MODELS_MAP = YANDEX_MODELS.reduce(
  (map, model) => {
    map[model.uri] = model;
    return map;
  },
  {} as Record<string, YandexModel>
);

// Alice AI ART accepts prompts of at most 500 characters (AI Studio models reference)
export const YANDEX_IMAGE_PROMPT_MAX_CHARS = 500;

export class YandexApiProvider extends BaseApiProvider {
  private apiKey: string;
  private folderId: string;
  private protocol: OpenAIProtocolBase;

  constructor(connection: ConnectionParams, fileLoader?: FileContentLoader, modelId?: string) {
    super(connection, fileLoader);
    this.apiKey = connection.yandexFmApiKey || "";
    this.folderId = connection.yandexFmApiFolder || "";

    if (this.apiKey) {
      const model = modelId ? YANDEX_MODELS_MAP[modelId] : undefined;
      const apiType = model?.apiType || "completions";
      const protocolOptions = {
        baseURL: globalConfig.yandex.openApiUrl,
        apiKey: this.apiKey,
        connection,
        fileLoader,
        errorProcessor: new YandexProtocolErrorProcessor(),
        paramsProcessor: new YandexAiParamsProcessor(),
      };
      this.protocol =
        apiType === "responses"
          ? new OpenAIResponsesProtocol(protocolOptions)
          : new OpenAICompletionsProtocol(protocolOptions);
    }
  }

  // Invoke Yandex model for text generation
  async completeChat(request: CompleteChatRequest, messages: ModelMessage[] = []): Promise<ModelResponse> {
    if (!this.apiKey) {
      throw new Error("Yandex API key is not set. Set YANDEX_FM_API_KEY/YANDEX_FM_API_FOLDER in connection settings.");
    }

    const { modelId, modelType } = request;

    if (modelType === ModelType.IMAGE_GENERATION) {
      return this.generateImage(request, messages);
    }

    const openAiRequest = {
      ...request,
      modelId: modelId.replace("{folder}", this.folderId ?? "default"),
    };

    return this.protocol.completeChat(openAiRequest, messages);
  }

  async streamChatCompletion(
    request: CompleteChatRequest,
    messages: ModelMessage[],
    callbacks: StreamCallbacks
  ): Promise<void> {
    if (!this.apiKey || !this.folderId) {
      return void callbacks.onError(
        new Error("Yandex API key is not set. Set YANDEX_FM_API_KEY/YANDEX_FM_API_FOLDER in environment variables.")
      );
    }
    const { modelId, modelType } = request;

    if (modelType === ModelType.IMAGE_GENERATION) {
      callbacks.onStart({ status: ResponseStatus.CONTENT_GENERATION });
      try {
        const response = await this.generateImage(request, messages, callbacks.onProgress);
        callbacks.onComplete(response);
      } catch (error) {
        callbacks.onError(error instanceof Error ? error : new Error(String(error)));
      }
      return;
    }

    const openAiRequest = {
      ...request,
      modelId: modelId.replace("{folder}", this.folderId ?? "default"),
    };

    return this.protocol.streamChatCompletion(openAiRequest, messages, callbacks);
  }

  private getAuthHeader(): string {
    return this.apiKey.startsWith("t1") ? `Bearer ${this.apiKey}` : `Api-Key ${this.apiKey}`;
  }

  /**
   * Alice AI ART (art://<folder>/aliceai-image-art-3.0) is served only by the OpenAI-compatible
   * Images API: a synchronous call that returns the picture as Base64 (`data[0].b64_json`).
   * The legacy YandexART operations API (foundationModels/v1/imageGenerationAsync +
   * `yandex-art/latest`) answers every request with 403 "Access to model denied" since the
   * model was retired, so no polling / requestId round-trip is left for Yandex images.
   */
  private async generateImage(
    inputRequest: CompleteChatRequest,
    messages: ModelMessage[] = [],
    onProgress?: (token: string, status?: ChatResponseStatus, force?: boolean) => Promise<boolean | undefined>
  ): Promise<ModelResponse> {
    if (!this.apiKey || !this.folderId) {
      throw new Error("Yandex API key or Folder ID is not set.");
    }

    const { modelId } = inputRequest;
    const modelUri = modelId.replace("{folder}", this.folderId);

    // the Images API takes one prompt, not the weighted message list of the old YandexART API:
    // the latest user message is the prompt, earlier turns are not sent
    const lastUserMessage = [...messages].reverse().find(msg => msg.role === MessageRole.USER);
    if (!lastUserMessage) {
      throw new Error("No user prompt provided for image generation");
    }
    const prompt = (
      Array.isArray(lastUserMessage.body)
        ? lastUserMessage.body.map(part => (part.contentType === "text" ? part.content : "")).join("\n")
        : lastUserMessage.body
    ).trim();
    if (!prompt) {
      throw new Error("No user prompt provided for image generation");
    }
    if (prompt.length > YANDEX_IMAGE_PROMPT_MAX_CHARS) {
      throw new Error(
        `Image prompt is too long for ${modelUri}: ${prompt.length} characters, the limit is ${YANDEX_IMAGE_PROMPT_MAX_CHARS}.`
      );
    }

    // Send placeholder image immediately for new requests
    if (onProgress) {
      await onProgress("", { status: ResponseStatus.CONTENT_GENERATION }, true);
    }

    let response: OpenAI.Images.ImagesResponse;
    try {
      response = await this.protocol.api.images.generate(
        {
          model: modelUri,
          prompt,
          // the only size the Images API documents for Alice AI ART
          size: "1024x1024",
        },
        // the Images API reads the folder from the OpenAI-Project header (the `project` client option)
        { headers: { "OpenAI-Project": this.folderId } }
      );
    } catch (error) {
      throw new Error(`Yandex Images API error: ${getErrorMessage(error)}`);
    }

    const images = (response.data || []).map(img => img.b64_json).filter(notEmpty);
    if (!images.length) {
      throw new Error("Yandex Images API returned no image data");
    }

    return { images };
  }

  async getInfo(checkConnection = false): Promise<ProviderInfo> {
    let isConnected = Boolean(this.apiKey && this.folderId);

    const details: Record<string, string | number | boolean | undefined> = {
      folderId: this.folderId || "N/A",
    };

    if (checkConnection && isConnected) {
      try {
        const searchAvailable = await YandexWebSearch.isAvailable(this.connection);
        if (!searchAvailable) {
          details.status = "Yandex Web Search tool is not available with the provided credentials.";
        } else {
          details.status = "OK";
        }
      } catch (error) {
        details.status = `Connection check failed: ${getErrorMessage(error)}`;
        isConnected = false;
      }
    }

    return {
      id: ApiProvider.YANDEX_AI,
      name: BaseApiProvider.getApiProviderName(ApiProvider.YANDEX_AI),
      isConnected,
      costsInfoAvailable: false, // Yandex doesn't support cost retrieval via API
      details,
    };
  }

  // Get available Yandex models
  async getModels(allowedTypes: ModelType[], credSource: CredentialSourceType): Promise<Record<string, AIModelInfo>> {
    if (!this.apiKey) {
      return {};
    }

    const searchAvailable = await YandexWebSearch.isAvailable(this.connection);
    return YANDEX_MODELS.reduce(
      (map, model) => {
        if (
          credSource === "ENVIRONMENT" &&
          globalConfig.yandex.ignoredModels.some(ignoredModel => model.uri.includes(ignoredModel))
        ) {
          return map; // Skip ignored models
        }
        const type = model.type || ModelType.CHAT;
        if (!allowedTypes.includes(type)) {
          return map; // Skip models that are not in the allowed types
        }

        map[model.uri] = {
          apiProvider: ApiProvider.YANDEX_AI,
          provider: BaseApiProvider.getApiProviderName(ApiProvider.YANDEX_AI),
          name: model.name,
          description: model.description || "",
          streaming: true,
          maxInputTokens: model.maxInputTokens,
          tools: [searchAvailable ? ToolType.WEB_SEARCH : null, ToolType.MCP].filter(notEmpty),
          imageInput: model.imageInput || false,
          features: model.features,
          type,
        };

        return map;
      },
      {} as Record<string, AIModelInfo>
    );
  }

  // Costs are not available from Yandex API
  async getCosts(startTime: number, endTime?: number): Promise<UsageCostInfo> {
    return {
      start: new Date(startTime * 1000),
      end: endTime ? new Date(endTime * 1000) : undefined,
      error: "Cost information is not available from Yandex API",
      costs: [],
    };
  }

  async getEmbeddings(request: GetEmbeddingsRequest): Promise<EmbeddingsResponse> {
    if (!this.apiKey || !this.folderId) {
      throw new Error("Yandex API key or Folder ID is not set.");
    }

    const { modelId, input } = request;
    const modelUri = modelId.replace("{folder}", this.folderId);

    const url = `${globalConfig.yandex.fmApiUrl}/foundationModels/v1/textEmbedding`;
    const authHeader = this.apiKey.startsWith("t1") ? `Bearer ${this.apiKey}` : `Api-Key ${this.apiKey}`;

    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: authHeader,
        "x-folder-id": this.folderId,
      },
      body: JSON.stringify({
        modelUri,
        text: input,
        // dim: request.dimensions || EMBEDDINGS_DIMENSIONS,
      }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Yandex Embeddings API error: ${response.status} ${response.statusText} - ${errorText}`);
    }

    const data = (await response.json()) as { embedding: number[]; numTokens: string; modelVersion: string };

    return {
      embedding: data.embedding,
      metadata: {
        usage: {
          inputTokens: parseInt(data.numTokens, 10),
          outputTokens: 0,
        },
      },
    };
  }

  async stopRequest(requestId: string, modelId: string): Promise<void> {
    if (!this.protocol) {
      throw new Error("OpenAI protocol is not initialized");
    }

    const apiType = this.protocol.type;
    if (apiType !== "responses") {
      throw new Error(
        `Request cancellation is only supported for models using the Responses API (current apiType: ${apiType})`
      );
    }

    await this.protocol.stopRequest(requestId);
  }
}
