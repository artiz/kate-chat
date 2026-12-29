import {
  BedrockRuntimeClient,
  ContentBlock,
  ConverseCommand,
  InvokeModelCommand,
  ConverseCommandInput,
  ConverseCommandOutput,
  ConverseStreamCommand,
  DocumentFormat,
  ImageFormat,
  VideoFormat,
  Message as ConverseMessage,
  Tool,
  ToolUseBlock,
  ConverseStreamCommandOutput,
  ValidationException,
  InferenceConfiguration,
  CachePointType,
  CacheTTL,
  SystemContentBlock,
} from "@aws-sdk/client-bedrock-runtime";
import { DocumentType } from "@smithy/types";
import { BedrockClient, ListFoundationModelsCommand, ModelModality } from "@aws-sdk/client-bedrock";
import { CostExplorerClient, GetCostAndUsageCommand } from "@aws-sdk/client-cost-explorer";
import { pick } from "lodash";

import {
  AIModelInfo,
  ModelResponse,
  StreamCallbacks,
  UsageCostInfo,
  ServiceCostInfo,
  CompleteChatRequest,
  MessageMetadata,
  toStopReason,
  GetEmbeddingsRequest,
  EmbeddingsResponse,
  ModelMessageContent,
  ModelMessage,
  ProviderInfo,
  ChatToolCallResult,
  MCPAuthToken,
  ChatToolCall,
} from "@/types/ai.types";
import {
  ApiProvider,
  ToolType,
  ModelType,
  MessageRole,
  ResponseStatus,
  CredentialSourceType,
  ModelFeature,
} from "@/types/api";
import BedrockModelConfigs from "@/config/data/bedrock-models-config.json";
import { createLogger } from "@/utils/logger";
import { getErrorMessage } from "@/utils/errors";
import { BaseApiProvider } from "./base.provider";
import { ConnectionParams } from "@/middleware/auth.middleware";
import { YandexWebSearch } from "../tools/yandex.web_search";
import {
  WEB_SEARCH_TOOL_NAME,
  parseToolUse,
  callBedrockTool,
  formatBedrockRequestTools,
  BedrockToolCallable,
} from "./bedrock.tools";

import { FileContentLoader } from "@/services/data";
import { globalConfig } from "@/global-config";
import {
  AWS_BEDROCK_MAX_THINKING_BUDGET,
  AWS_BEDROCK_THINKING_MAX_TOKENS,
  BEDROCK_DATA_RETENTION_DOCS_URL,
  AWS_BEDROCK_UNLIMITED_OUTPUT_TOKENS,
  outputLimitFromError,
  AWS_BEDROCK_MIN_THINKING_BUDGET,
  AWS_BEDROCK_MODELS_SUPPORT_REASONING,
  AWS_BEDROCK_MODELS_SUPPORT_CACHE_RETENTION,
  AWS_BEDROCK_MODELS_ADAPTIVE_THINKING_ONLY,
  AWS_BEDROCK_MODELS_SUPPORT_DOCUMENTS,
} from "@/config/ai/bedrock";
import { notEmpty, ok } from "@/utils/assert";
import { sanitizeSurrogates, simpleHash } from "@/utils/format";
import { converseDocumentFormat, sanitizeDocumentName } from "@/utils/file";

const TRIM_CONTEXT_TRIES_LIMIT = 20;
const logger = createLogger(__filename);

export type InvokeModelParams = {
  modelId: string;
  body: string;
};

export interface BedrockModelServiceProvider<T = unknown> {
  getInvokeModelParams(request: CompleteChatRequest): Promise<InvokeModelParams>;
  parseModelResponse(responseBody: T, request?: CompleteChatRequest): ModelResponse;
}

interface BedrockModelConfigRecord {
  provider: string;
  modelId: string;
  modelIdOverride?: Record<string, string>;
  name: string;
  regions: string[];
  maxInputTokens?: number;
  // Defaults to true. Set to false for models that reject the `temperature`/`top_p`
  // sampling params (Claude Opus 4.7 and later, Claude 5.x) or do not document accepting them.
  supportsTemperature?: boolean;
}

// Base model ids explicitly configured to reject the `temperature`/`top_p` sampling params.
// Enforced at request time in formatConverseParams (matched against the invocation model id,
// which carries a geo prefix like `eu.`/`us.`), independent of DB-synced model features.
const BEDROCK_NO_TEMPERATURE_MODEL_IDS = (BedrockModelConfigs as BedrockModelConfigRecord[])
  .filter(record => record.supportsTemperature === false)
  .map(record => record.modelId);

export class BedrockApiProvider extends BaseApiProvider {
  protected bedrockClient: BedrockRuntimeClient;
  protected bedrockManagementClient: BedrockClient;
  protected modelOverride?: string;

  constructor(connection: ConnectionParams, fileLoader?: FileContentLoader, modelOverride?: string) {
    super(connection, fileLoader);
    this.modelOverride = modelOverride;

    if (!connection.awsBedrockProfile && !connection.awsBedrockAccessKeyId) {
      logger.debug("AWS_BEDROCK_PROFILE/AWS_BEDROCK_ACCESS_KEY_ID is not set. Skipping AWS Bedrock initialization.");
      return;
    }

    const config = connection.awsBedrockProfile
      ? {
          region: connection.awsBedrockRegion,
          profile: connection.awsBedrockProfile,
        } // Use AWS profile if set
      : {
          region: connection.awsBedrockRegion,
          credentials: {
            accessKeyId: connection.awsBedrockAccessKeyId || "",
            secretAccessKey: connection.awsBedrockSecretAccessKey || "",
          },
        };

    // AWS Bedrock client configuration
    this.bedrockClient = new BedrockRuntimeClient({
      ...config,
      retryMode: "standard", // https://docs.aws.amazon.com/sdkref/latest/guide/feature-retry-behavior.html
      maxAttempts: 10, // Set max attempts for retries
    });

    // AWS Bedrock management client for non-runtime operations (listing models, etc.)
    this.bedrockManagementClient = new BedrockClient(config);
  }

  public async completeChat(request: CompleteChatRequest, messages: ModelMessage[] = []): Promise<ModelResponse> {
    if (!this.bedrockClient) {
      throw new Error("AWS Bedrock client is not initialized. Please check your AWS credentials and region.");
    }

    const conversationMessages: ConverseMessage[] = [];
    let requestCompleted = false;
    let finalResponse: ModelResponse | undefined;

    // Format tools from request
    const requestTools = formatBedrockRequestTools(request.tools, request.mcpServers, request);

    do {
      // Get provider service and parameters
      const input = await this.formatConverseParams(request, messages, requestTools, conversationMessages);
      const command = new ConverseCommand(input);
      let response: ConverseCommandOutput;
      try {
        response = await this.bedrockClient.send(command);
      } catch (error: unknown) {
        if (this.learnOutputLimit(request, input, error)) continue;
        throw this.explainError(error);
      }
      const { modelResponse, stopReason, toolUse = [] } = this.parseConverseResponse(response, request);

      // Check if model wants to use a tool
      if (stopReason === "tool_use" && toolUse.length > 0) {
        logger.debug({ toolUse }, "Tool use requested");

        // Add assistant message with tool use to conversation
        if (response.output?.message) {
          conversationMessages.push(response.output.message);
        }

        // Execute tools and collect results
        const toolResultContent: ContentBlock[] = [];
        for (const call of toolUse) {
          const toolCall = parseToolUse(call, requestTools);
          if (toolCall.error) {
            toolResultContent.push({
              toolResult: {
                toolUseId: toolCall.toolUseId,
                content: [{ text: toolCall.error }],
                status: "error",
              },
            });
          } else {
            const result = await callBedrockTool(toolCall, this.connection, requestTools, request.mcpTokens);
            toolResultContent.push({
              toolResult: result,
            });
          }
        }

        // Add tool results as user message
        conversationMessages.push({
          role: "user",
          content: toolResultContent,
        });

        requestCompleted = false;
      } else {
        modelResponse.metadata = {
          ...modelResponse.metadata,
          contextMessages: messages.map(m => m.id).filter(notEmpty),
        };
        finalResponse = modelResponse;
        requestCompleted = true;
      }
    } while (!requestCompleted);

    return finalResponse || { content: "" };
  }

  async streamChatCompletion(
    request: CompleteChatRequest,
    messages: ModelMessage[],
    callbacks: StreamCallbacks
  ): Promise<void> {
    if (!this.bedrockClient) {
      const err = new Error("AWS Bedrock client is not initialized. Please check your AWS credentials and region.");
      await callbacks.onError(err);
      return;
    }

    await callbacks.onStart();

    let conversationMessages: ConverseMessage[] = [];
    let requestCompleted = false;
    let metadata: MessageMetadata = {
      contextMessages: messages.map(m => m.id).filter(notEmpty),
    };

    // Format tools from request
    const requestTools = formatBedrockRequestTools(request.tools, request.mcpServers, request);
    const modelId = this.getModelId(request.modelId);
    let contextMessages = messages || [];
    let tooLongErrorRetries = 0;
    let input: ConverseCommandInput | undefined = undefined;

    do {
      try {
        input = await this.formatConverseParams(request, contextMessages, requestTools, conversationMessages);
        const command = new ConverseStreamCommand(input);
        let streamResponse: ConverseStreamCommandOutput | undefined = undefined;

        try {
          streamResponse = await this.bedrockClient.send(command);
        } catch (error: unknown) {
          if (this.learnOutputLimit(request, input, error)) continue;
          if (
            error instanceof Error &&
            this.isInputTooLargeError(error) &&
            tooLongErrorRetries < TRIM_CONTEXT_TRIES_LIMIT
          ) {
            logger.warn(
              { modelId, messagesLength: JSON.stringify(input.messages).length },
              "Model input exceeded token limit, truncating conversation history and retrying"
            );
            // Keep only the most recent half of the conversation
            await callbacks.onProgress("", {
              status: ResponseStatus.IN_PROGRESS,
              detail: "Compacting conversation history",
            });

            tooLongErrorRetries++;
            if (contextMessages.length > 1) {
              contextMessages = contextMessages.slice(-Math.floor(contextMessages.length / 2));
              metadata.contextMessages = contextMessages.map(m => m.id).filter(notEmpty);
              continue;
            } else if (conversationMessages.length) {
              conversationMessages = conversationMessages.map(msg => ({
                role: msg.role,
                content: this.trimConverseContent(msg.content),
              }));
              continue;
            }
          }
          logger.error(
            { input: pick(input, ["toolConfig", "modelId", "system", "inferenceConfig", "toolConfig"]) },
            `Error calling ConverseStreamCommand: ${getErrorMessage(error)}`
          );
          if ("$response" in (error as any)) {
            logger.error({ response: (error as any).$response }, "Detailed error response from AWS Bedrock");
          }

          await callbacks.onError(this.explainError(error));
          break;
        }

        let fullResponse = "";
        let reasoningContent = "";
        let streamedToolUse: ToolUseBlock[] = [];
        let currentToolUse: ToolUseBlock | null = null;
        let thinkingBlocks: ContentBlock[] = [];

        // Process the stream
        if (!streamResponse?.stream) {
          await callbacks.onComplete({ content: "_No response_" });
          requestCompleted = true;
          break;
        }

        for await (const chunk of streamResponse.stream) {
          if (chunk.contentBlockDelta?.delta) {
            const delta = chunk.contentBlockDelta.delta;
            if (delta.text) {
              fullResponse += delta.text;
              if (await callbacks.onProgress(delta.text)) {
                // the caller stopped the answer (cancelled, or restarting it with skill
                // instructions): stop generating instead of streaming to the end
                requestCompleted = true;
                break;
              }
            } else if (delta.reasoningContent) {
              reasoningContent += delta.reasoningContent.text || "";
              await callbacks.onProgress("", { status: ResponseStatus.REASONING, detail: reasoningContent });

              if (delta.reasoningContent.signature) {
                // Capture thinking block with signature for conversation history replay. Claude 5
                // omits the thinking text by default, but a signed block must still be replayed.
                thinkingBlocks.push({
                  reasoningContent: {
                    reasoningText: {
                      text: reasoningContent,
                      signature: delta.reasoningContent.signature,
                    },
                  },
                } as ContentBlock);

                if (reasoningContent) {
                  if (!metadata) metadata = {};
                  if (!metadata.reasoning) metadata.reasoning = [];
                  metadata.reasoning.push({
                    text: reasoningContent,
                    timestamp: new Date(),
                  });
                }

                reasoningContent = "";
              }
            } else if (delta.toolUse && currentToolUse) {
              currentToolUse.input += delta.toolUse.input || "";
              const status =
                currentToolUse.name === WEB_SEARCH_TOOL_NAME ? ResponseStatus.WEB_SEARCH : ResponseStatus.TOOL_CALL;
              await callbacks.onProgress("", { status, detail: currentToolUse.input as string }, true);
            }
          } else if (chunk.contentBlockStart?.start?.toolUse) {
            currentToolUse = {
              toolUseId: chunk.contentBlockStart.start.toolUse.toolUseId,
              name: chunk.contentBlockStart.start.toolUse.name,
              input: "",
            };
          } else if (chunk.contentBlockStop) {
            if (currentToolUse) {
              currentToolUse.input =
                typeof currentToolUse.input === "string"
                  ? JSON.parse(currentToolUse.input.trim())
                  : currentToolUse.input;
              streamedToolUse.push(currentToolUse);
              currentToolUse = null;
            }
          } else if (chunk.metadata?.usage) {
            const { usage, metrics } = chunk.metadata;

            metadata = {
              ...metadata,
              usage: {
                inputTokens: usage.inputTokens,
                outputTokens: usage.outputTokens,
                totalTokens: usage.totalTokens,
                cacheReadInputTokens: usage.cacheReadInputTokens,
                cacheWriteInputTokens: usage.cacheWriteInputTokens,
                invocationLatency: metrics?.latencyMs,
              },
            };
          } else if (chunk.messageStop?.stopReason === "tool_use" && streamedToolUse.length > 0) {
            // Tool use detected - notify callback
            const inlineThinking = await this.processConverseToolUse(
              streamedToolUse,
              callbacks,
              fullResponse,
              conversationMessages,
              requestTools,
              request.mcpTokens,
              thinkingBlocks
            );
            if (inlineThinking.length) {
              if (!metadata) metadata = {};
              if (!metadata.reasoning) metadata.reasoning = [];
              inlineThinking.forEach(text => metadata!.reasoning!.push({ text, timestamp: new Date() }));
            }

            // Reset for next iteration
            fullResponse = "";
            streamedToolUse = [];
            thinkingBlocks = [];
            requestCompleted = false;
            break; // Break to restart streaming with tool results
          } else if (chunk.internalServerException) {
            await callbacks.onError(chunk.internalServerException);
          } else if (chunk.modelStreamErrorException) {
            await callbacks.onError(chunk.modelStreamErrorException);
          } else if (chunk.validationException) {
            await callbacks.onError(chunk.validationException);
          } else if (chunk.throttlingException) {
            await callbacks.onError(chunk.throttlingException);
          } else if (chunk.serviceUnavailableException) {
            await callbacks.onError(chunk.serviceUnavailableException);
          }

          if (chunk.messageStop?.stopReason && chunk.messageStop.stopReason !== "tool_use") {
            requestCompleted = true;
            metadata = { ...metadata, stopReason: toStopReason(chunk.messageStop.stopReason) };
          }
        }

        // Save any reasoning content accumulated without a signature (e.g. on stream interruption)
        if (reasoningContent) {
          if (!metadata) metadata = {};
          if (!metadata.reasoning) metadata.reasoning = [];
          metadata.reasoning.push({ text: reasoningContent, timestamp: new Date() });
          reasoningContent = "";
        }

        if (requestCompleted) {
          await callbacks.onComplete({
            content: fullResponse,
            metadata,
          });
        }
      } catch (error: unknown) {
        logger.error(error, "ConverseCommand streaming failed");
        if (input) {
          logger.error({ input }, "Command input");
        }

        if ("$response" in (error as any)) {
          logger.error({ response: (error as any).$response }, "Detailed error response from AWS Bedrock");
        }

        await callbacks.onError(error instanceof Error ? error : new Error(getErrorMessage(error)));
        requestCompleted = true;
      }
    } while (!requestCompleted);
  }

  // output limits of models that rejected AWS_BEDROCK_UNLIMITED_OUTPUT_TOKENS, by model id
  private static outputLimits = new Map<string, number>();

  /**
   * When an answer asked for an unlimited output and the model rejected the limit, learns the
   * model's own from the error and returns true to retry; once per model, since it is remembered.
   */
  private learnOutputLimit(request: CompleteChatRequest, input: ConverseCommandInput, error: unknown): boolean {
    const requested = input.inferenceConfig?.maxTokens;
    if (!request.outputUnlimited || !requested || request.settings?.maxTokens) return false;
    const limit = outputLimitFromError(error, requested);
    if (!limit || !input.modelId) return false;
    logger.info({ modelId: input.modelId, limit }, "Learned the model's output limit");
    BedrockApiProvider.outputLimits.set(input.modelId, limit);
    return true;
  }

  /**
   * Some models (Claude Fable 5, Opus 5.6) only run once the AWS account allows data retention
   * for review. No request parameter sets that, and it is the account owner's choice: say how.
   */
  private explainError(error: unknown): Error {
    const message = getErrorMessage(error);
    if (/data retention mode '\w+' is not available/.test(message)) {
      return new Error(
        `${message}. This model needs the AWS account to allow data retention for review (mode "aws_review") ` +
          `in the region in use: ${BEDROCK_DATA_RETENTION_DOCS_URL}`,
        { cause: error }
      );
    }
    return error instanceof Error ? error : new Error(message);
  }

  isInputTooLargeError(error: Error): boolean {
    const RETRYABLE_CONVERSE_ERRORS = ["prompt is too long", "Input is too long for requested model"];
    return error instanceof ValidationException && RETRYABLE_CONVERSE_ERRORS.some(msg => error.message.includes(msg));
  }

  private trimConverseContent(content: ContentBlock[] | undefined, ratio = 0.5): any {
    if (!content) return content;
    return content.map(block => {
      if (block.text) {
        return {
          text: block.text.substring(block.text.length * (1 - ratio)),
        };
      } else if (block.toolResult) {
        return {
          toolResult: {
            ...block.toolResult,
            content: block.toolResult.content?.map(contentBlock => {
              if (contentBlock.text) {
                return {
                  text: contentBlock.text.substring(contentBlock.text.length * (1 - ratio)),
                };
              }
              return contentBlock;
            }),
          },
        };
      } else {
        return block;
      }
    });
  }

  private async processConverseToolUse(
    streamedToolUse: ToolUseBlock[],
    callbacks: StreamCallbacks,
    fullResponse: string,
    conversationMessages: ConverseMessage[],
    requestTools: BedrockToolCallable[],
    mcpTokens?: MCPAuthToken[],
    thinkingBlocks: ContentBlock[] = []
  ): Promise<string[]> {
    const toolCalls: ChatToolCall[] = streamedToolUse.map(tu => {
      const args = typeof tu.input === "string" ? tu.input : JSON.stringify(tu.input || {});
      return {
        name: tu.name || "unknown",
        callId: tu.toolUseId || simpleHash(args),
        args,
      };
    });

    logger.debug({ toolCalls }, "Processing tool use from model response");

    const status =
      streamedToolUse.length === 1 && streamedToolUse[0].name === WEB_SEARCH_TOOL_NAME
        ? ResponseStatus.WEB_SEARCH
        : ResponseStatus.TOOL_CALL;

    const detail =
      streamedToolUse.length === 1
        ? JSON.stringify(streamedToolUse[0].input || {})
        : `Call tools: ${streamedToolUse.map(t => t.name).join(", ")}`;

    await callbacks.onProgress("", { status, detail, toolCalls });

    // Build assistant message with tool use for conversation history
    // When thinking is enabled, thinking blocks must precede tool_use blocks
    // Strip Nova's inline <thinking>...</thinking> from the text response
    const assistantContent: ContentBlock[] = [...thinkingBlocks];
    const { cleanedText: cleanedResponse, thinkingBlocks: inlineThinking } =
      BedrockApiProvider.stripThinkingTags(fullResponse);
    if (cleanedResponse) {
      assistantContent.push({ text: cleanedResponse });
    }
    streamedToolUse.forEach((tu, ndx) => {
      assistantContent.push({
        toolUse: {
          toolUseId: tu.toolUseId,
          name: tu.name,
          input: tu.input,
        },
      });
    });

    conversationMessages.push({
      role: "assistant",
      content: assistantContent,
    });

    // Execute tools
    const toolResultContent: ContentBlock[] = [];
    const toolResults: ChatToolCallResult[] = [];

    for (let ndx = 0; ndx < streamedToolUse.length; ndx++) {
      const toolUse = streamedToolUse[ndx];
      const toolCall = parseToolUse(toolUse, requestTools, toolCalls[ndx]);

      if (toolCall.error) {
        toolResultContent.push({
          toolResult: {
            toolUseId: toolCall.toolUseId,
            content: [{ text: toolCall.error }],
            status: "error",
          },
        });

        toolResults.push({
          name: toolCall.name,
          content: toolCall.error,
          callId: toolCall.toolUseId,
        });
      } else {
        const result = await callBedrockTool(toolCall, this.connection, requestTools, mcpTokens);
        toolResultContent.push({
          toolResult: result,
        });

        const content = result.content?.[0] && "text" in result.content[0] ? result.content[0].text || "" : "";

        toolResults.push({
          name: toolCall.name,
          content,
          callId: toolCall.toolUseId,
        });
      }
    }

    // Add tool results as user message
    conversationMessages.push({
      role: "user",
      content: toolResultContent,
    });

    await callbacks.onProgress("", { status: ResponseStatus.TOOL_CALL_COMPLETED, detail, tools: toolResults });
    return inlineThinking;
  }

  public async getInfo(checkConnection = false): Promise<ProviderInfo> {
    let isConnected = !!this.bedrockClient;
    const region = this.connection.awsBedrockRegion;
    const profile = this.connection.awsBedrockProfile;
    const accessKey = this.connection.awsBedrockAccessKeyId;

    const details: Record<string, string | number | boolean | undefined> = {};

    if (region) details.region = region;
    if (profile) details.profile = profile;
    if (accessKey) details.accessKey = `${accessKey.substring(0, 6)}...`;

    if (isConnected && checkConnection && this.bedrockManagementClient) {
      try {
        // Test credentials by attempting to make a simple API call
        const creds = await this.bedrockManagementClient.config.credentials();
        details.status = "OK";
        if (creds.accountId) details.accountId = creds.accountId;
        if (creds.expiration) details.expiration = creds.expiration?.toISOString();
      } catch (error) {
        logger.error(error, "Error validating AWS credentials");
        details.status = `Connection check failed: ${getErrorMessage(error)}`;
        isConnected = false;
      }
    }

    return {
      id: ApiProvider.AWS_BEDROCK,
      name: BaseApiProvider.getApiProviderName(ApiProvider.AWS_BEDROCK),
      costsInfoAvailable: isConnected,
      isConnected,
      details,
    };
  }

  // Helper method to get all supported models with their metadata
  public async getModels(
    allowedTypes: ModelType[],
    credSource: CredentialSourceType
  ): Promise<Record<string, AIModelInfo>> {
    // no AWS connection
    if (!this.connection.awsBedrockAccessKeyId && !this.connection.awsBedrockProfile) {
      logger.debug("AWS credentials are not set. Skipping AWS Bedrock model retrieval.");
      return {};
    }

    const modelsRegions = (BedrockModelConfigs as BedrockModelConfigRecord[]).reduce(
      (acc: Record<string, string[]>, region) => {
        const { modelId, regions } = region;
        acc[modelId] = regions;
        return acc;
      },
      {}
    );

    const modelsInputTokens = (BedrockModelConfigs as BedrockModelConfigRecord[]).reduce(
      (acc: Record<string, number | undefined>, region) => {
        const { modelId, maxInputTokens } = region;
        acc[modelId] = maxInputTokens;
        return acc;
      },
      {}
    );

    const modelIdOverrides = (BedrockModelConfigs as BedrockModelConfigRecord[]).reduce(
      (acc: Record<string, Record<string, string>>, region) => {
        const { modelId, modelIdOverride } = region;
        if (modelIdOverride) {
          acc[modelId] = modelIdOverride;
        }
        return acc;
      },
      {}
    );

    // Temperature support defaults to true; only explicitly disabled models opt out.
    const modelsSupportsTemperature = (BedrockModelConfigs as BedrockModelConfigRecord[]).reduce(
      (acc: Record<string, boolean>, region) => {
        acc[region.modelId] = region.supportsTemperature !== false;
        return acc;
      },
      {}
    );

    const command = new ListFoundationModelsCommand({});
    const response = await this.bedrockManagementClient.send(command);

    const models: Record<string, AIModelInfo> = {};

    if (!response.modelSummaries || !response.modelSummaries.length) {
      return models;
    }

    const searchAvailable = await YandexWebSearch.isAvailable(this.connection);
    const bedrockRegion = await this.bedrockClient.config.region();
    for (const model of response.modelSummaries) {
      if (globalConfig.bedrock.ignoredModels.some(ignoredModel => model.modelId?.startsWith(ignoredModel))) {
        continue; // Skip ignored models
      }

      if (model.modelLifecycle?.status !== "ACTIVE") {
        logger.debug({ modelId: model.modelId, status: model.modelLifecycle?.status }, "Skipping inactive model");
        continue; // Skip inactive models
      }

      const regions = modelsRegions[model.modelId || ""];
      if (!regions || !regions.includes(bedrockRegion)) {
        continue;
      }

      if (!model.modelId || !model.providerName) {
        continue;
      }

      let modelId = model.modelId;
      const providerName = model.providerName;

      if (modelIdOverrides[model.modelId]) {
        const map = modelIdOverrides[model.modelId];
        // Use the override if available
        const region = bedrockRegion.split("-")[0]; // Get the region prefix (e.g., "us")
        modelId = map[region] || map[modelId] || modelId;
      }

      const type = model.outputModalities?.includes(ModelModality.IMAGE)
        ? ModelType.IMAGE_GENERATION
        : model.outputModalities?.includes(ModelModality.EMBEDDING)
          ? ModelType.EMBEDDING
          : ModelType.CHAT;

      // Enable tools for chat models (web search if available, and MCP)
      const tools: ToolType[] = [];
      if (type === ModelType.CHAT) {
        if (searchAvailable) {
          tools.push(ToolType.WEB_SEARCH);
        }
        tools.push(ToolType.MCP);
      }

      const features: ModelFeature[] = [];
      if (AWS_BEDROCK_MODELS_SUPPORT_REASONING.some(supportedModel => modelId.includes(supportedModel))) {
        features.push(ModelFeature.REASONING);
      }
      if (AWS_BEDROCK_MODELS_SUPPORT_CACHE_RETENTION.some(supportedModel => modelId.includes(supportedModel))) {
        features.push(ModelFeature.CACHE_RETENTION);
      }
      // Enabled by default; disabled only for models configured with supportsTemperature: false.
      if (modelsSupportsTemperature[model.modelId] !== false) {
        features.push(ModelFeature.TEMPERATURE);
      }
      if (
        type === ModelType.CHAT &&
        AWS_BEDROCK_MODELS_SUPPORT_DOCUMENTS.some(supportedModel => modelId.includes(supportedModel))
      ) {
        features.push(ModelFeature.FILES_INPUT);
      }

      models[modelId] = {
        apiProvider: ApiProvider.AWS_BEDROCK,
        provider: providerName,
        name: model.modelName || modelId.split(".").pop() || modelId,
        description: `${model.modelName || modelId} by ${providerName}`,
        type,
        streaming: model.responseStreamingSupported || false,
        imageInput: model.inputModalities?.includes(ModelModality.IMAGE) || false,
        maxInputTokens: modelsInputTokens[model.modelId],
        tools: tools.length > 0 ? tools : undefined,
        features,
      };
    }

    return models;
  }

  public async getCosts(startTime: number, endTime?: number): Promise<UsageCostInfo> {
    const result: UsageCostInfo = {
      start: new Date(startTime * 1000),
      end: endTime ? new Date(endTime * 1000) : undefined,
      costs: [],
    };

    if (!this.connection.awsBedrockAccessKeyId && !this.connection.awsBedrockProfile) {
      result.error =
        "AWS credentials are not set. Set AWS_BEDROCK_ACCESS_KEY_ID and AWS_BEDROCK_SECRET_ACCESS_KEY or AWS_BEDROCK_PROFILE in config.";
      return result;
    }

    try {
      // Create Cost Explorer client using the same region/credentials as Bedrock
      const costExplorerClient = new CostExplorerClient({
        region: this.connection.awsBedrockRegion,
        credentials: await this.bedrockClient.config.credentials(),
      });

      // Format start and end dates in YYYY-MM-DD format required by Cost Explorer
      const startDate = new Date(startTime * 1000);
      const endDate = endTime ? new Date(endTime * 1000) : new Date();

      const formattedStartDate = startDate.toISOString().split("T")[0];
      const formattedEndDate = endDate.toISOString().split("T")[0];

      // Create command to get cost and usage data
      const command = new GetCostAndUsageCommand({
        TimePeriod: {
          Start: formattedStartDate,
          End: formattedEndDate,
        },
        Granularity: "DAILY",
        Metrics: ["BlendedCost", "UsageQuantity"],
        GroupBy: [
          {
            Type: "DIMENSION",
            Key: "SERVICE",
          },
        ],
      });

      logger.trace({ command }, "Fetching AWS Bedrock costs");

      // Get cost and usage data from AWS Cost Explorer
      const costData = await costExplorerClient.send(command);

      // Process the results into our required format
      const serviceCosts: ServiceCostInfo[] = [];

      // Overall AWS Bedrock cost
      let totalCost = 0;

      // Parse the results
      if (costData.ResultsByTime && costData.ResultsByTime.length > 0) {
        // If we have results, create service cost entries for each group
        for (const result of costData.ResultsByTime) {
          if (result.Groups && result.Groups.length > 0) {
            for (const group of result.Groups) {
              if (group.Metrics && group.Metrics.BlendedCost) {
                const cost = parseFloat(group.Metrics.BlendedCost.Amount || "0");
                totalCost += cost;

                // Extract service name
                const serviceName = group.Keys && group.Keys.length > 0 ? group.Keys[0] : "Amazon Bedrock";

                // Find or create the service cost entry
                let serviceCost = serviceCosts.find(sc => sc.name === serviceName);
                if (!serviceCost) {
                  serviceCost = {
                    name: serviceName,
                    type: "service",
                    amounts: [],
                  };
                  serviceCosts.push(serviceCost);
                }

                // Update or add the amount
                const currency = group.Metrics.BlendedCost.Unit || "USD";
                const existingAmount = serviceCost.amounts.find(a => a.currency === currency);
                if (existingAmount) {
                  existingAmount.amount += cost;
                } else {
                  serviceCost.amounts.push({ amount: cost, currency });
                }
              }
            }
          }
        }
      }

      // Get model specific costs using a more detailed query
      // This is a separate command to get costs grouped by model
      const modelCommand = new GetCostAndUsageCommand({
        TimePeriod: {
          Start: formattedStartDate,
          End: formattedEndDate,
        },
        Granularity: "DAILY",
        Metrics: ["BlendedCost", "UsageQuantity"],
        GroupBy: [
          {
            Type: "DIMENSION",
            Key: "USAGE_TYPE",
          },
        ],
        Filter: {
          Dimensions: {
            Key: "SERVICE",
            Values: ["Amazon Bedrock"],
          },
        },
      });

      const modelCostData = await costExplorerClient.send(modelCommand);

      // Process model-specific costs
      if (modelCostData.ResultsByTime && modelCostData.ResultsByTime.length > 0) {
        for (const result of modelCostData.ResultsByTime) {
          if (result.Groups && result.Groups.length > 0) {
            for (const group of result.Groups) {
              if (group.Metrics && group.Metrics.BlendedCost && group.Keys && group.Keys.length > 0) {
                // Parse usage type to determine model family
                const usageType = group.Keys[0];
                const cost = parseFloat(group.Metrics.BlendedCost.Amount || "0");
                const currency = group.Metrics.BlendedCost.Unit || "USD";

                // Extract model family from usage type
                let modelFamily = "Other Models";

                // Map usage types to model families
                if (usageType.includes("Claude")) {
                  modelFamily = "Anthropic Claude Models";
                } else if (usageType.includes("Titan")) {
                  modelFamily = "Amazon Titan Models";
                } else if (usageType.includes("Jurassic")) {
                  modelFamily = "AI21 Jurassic Models";
                } else if (usageType.includes("Command")) {
                  modelFamily = "Cohere Command Models";
                } else if (usageType.includes("Llama")) {
                  modelFamily = "Meta Llama Models";
                } else if (usageType.includes("Mistral")) {
                  modelFamily = "Mistral AI Models";
                }

                // Find or create the model family cost entry
                let modelCost = serviceCosts.find(sc => sc.name === modelFamily && sc.type === "model_family");
                if (!modelCost) {
                  modelCost = {
                    name: modelFamily,
                    type: "model_family",
                    amounts: [],
                  };
                  serviceCosts.push(modelCost);
                }

                // Update or add the amount
                const existingAmount = modelCost.amounts.find(a => a.currency === currency);
                if (existingAmount) {
                  existingAmount.amount += cost;
                } else {
                  modelCost.amounts.push({ amount: cost, currency });
                }
              }
            }
          }
        }
      }

      // If no detailed model costs were found, but we have total costs,
      // add a generic Amazon Bedrock service entry
      if (serviceCosts.length === 0 && totalCost > 0) {
        serviceCosts.push({
          name: "Amazon Bedrock",
          type: "service",
          amounts: [{ amount: totalCost, currency: "USD" }],
        });
      }

      result.costs = serviceCosts.sort((a, b) => a?.name?.localeCompare(b.name || "") || 0);
      return result;
    } catch (error) {
      logger.error(error, "Error fetching AWS Bedrock usage information");
      result.error = getErrorMessage(error);
      return result;
    }
  }

  public async getEmbeddings(request: GetEmbeddingsRequest): Promise<EmbeddingsResponse> {
    ok(this.bedrockClient, "AWS Bedrock client is not initialized. Please check your AWS credentials and region.");

    let body = "";
    const modelId = this.getModelId(request.modelId);
    const isV2 = modelId.includes("embed-text-v2");

    if (modelId == "cohere.embed-multilingual-v3") {
      body = JSON.stringify({
        texts: [request.input],
        input_type: "search_query",
        truncate: "END",
        dimensions: request.dimensions,
      });
    } else {
      body = JSON.stringify({
        inputText: request.input,
        dimensions: isV2 ? request.dimensions : undefined,
      });
    }

    const params = {
      modelId,
      body,
    };

    // Send command using Bedrock client
    const command = new InvokeModelCommand(params);
    const response = await this.bedrockClient.send(command);

    // Parse the response body
    const responseBody = JSON.parse(new TextDecoder().decode(response.body));

    return {
      embedding: responseBody.embedding || responseBody.embeddings?.[0] || [],
      metadata: {
        usage: {
          inputTokens: responseBody.inputTextTokenCount || 0,
        },
      },
    };
  }

  async stopRequest(requestId: string, modelId: string): Promise<void> {
    // Bedrock does not support request cancellation
    throw new Error("Request cancellation is not supported by AWS Bedrock");
  }

  private async formatConverseParams(
    request: CompleteChatRequest,
    messages: ModelMessage[] = [],
    requestTools: BedrockToolCallable[] = [],
    conversationMessages: ConverseMessage[] = []
  ): Promise<ConverseCommandInput> {
    const { systemPrompt, temperature, maxTokens, topP, disableTopP, thinking, thinkingBudget, cacheRetention } =
      request.settings || {};
    const modelId = this.getModelId(request.modelId);

    // Newer Anthropic models (Opus 4.7/4.8, Sonnet 5, Fable 5) reject `temperature`/`top_p`
    // and return "`temperature` is deprecated for this model". Omit the sampling params for them.
    const supportsTemperature = !BEDROCK_NO_TEMPERATURE_MODEL_IDS.some(id => modelId.includes(id));

    const requestMessages: ConverseMessage[] = await this.formatConverseMessages(messages);
    const inferenceConfig: InferenceConfiguration = {
      maxTokens:
        maxTokens ||
        (request.outputUnlimited
          ? BedrockApiProvider.outputLimits.get(modelId) || AWS_BEDROCK_UNLIMITED_OUTPUT_TOKENS
          : undefined),
    };
    if (supportsTemperature) {
      inferenceConfig.temperature = temperature;
      if (!disableTopP) {
        inferenceConfig.topP = topP;
      }
    }

    let additionalModelRequestFields: DocumentType | undefined;

    if (thinking) {
      if (AWS_BEDROCK_MODELS_ADAPTIVE_THINKING_ONLY.some(id => modelId.includes(id))) {
        // Opus 4.7/4.8, Sonnet 5, Fable 5 reject `budget_tokens` extended thinking and only
        // accept adaptive thinking; depth is controlled via output_config.effort.
        additionalModelRequestFields = {
          thinking: { type: "adaptive" },
          output_config: { effort: this.thinkingBudgetToEffort(thinkingBudget) },
        };
      } else if (thinkingBudget) {
        let budget = Math.min(
          Math.max(thinkingBudget, AWS_BEDROCK_MIN_THINKING_BUDGET),
          AWS_BEDROCK_MAX_THINKING_BUDGET
        );
        if (supportsTemperature) {
          inferenceConfig.temperature = 1;
        }
        if (inferenceConfig.maxTokens) {
          budget = Math.min(budget, 0.8 * inferenceConfig.maxTokens) | 0;
        } else {
          inferenceConfig.maxTokens = Math.max(Math.ceil(budget * 1.2) | 0, AWS_BEDROCK_THINKING_MAX_TOKENS);
        }
        additionalModelRequestFields = {
          thinking: {
            type: "enabled",
            budget_tokens: budget,
          },
        };
      }
    }

    const command: ConverseCommandInput = {
      modelId,
      // Append tool result messages from previous iterations
      messages: requestMessages.concat(conversationMessages),
      inferenceConfig,
      additionalModelRequestFields,
    };

    if (systemPrompt && !modelId.includes("amazon.titan")) {
      const systemBlocks: SystemContentBlock[] = [{ text: systemPrompt }];
      if (cacheRetention && cacheRetention !== "none") {
        systemBlocks.push({
          cachePoint: {
            type: CachePointType.DEFAULT,
            ...(cacheRetention === "long" ? { ttl: CacheTTL.ONE_HOUR } : {}),
          },
        });
      }
      command.system = systemBlocks;
    }

    // Add cache point to the last user message for prompt caching
    if (cacheRetention && cacheRetention !== "none" && command.messages?.length) {
      const allMessages = command.messages;
      const lastMessage = allMessages[allMessages.length - 1];
      if (lastMessage.role === "user" && lastMessage.content) {
        lastMessage.content.push({
          cachePoint: {
            type: CachePointType.DEFAULT,
            ...(cacheRetention === "long" ? { ttl: CacheTTL.ONE_HOUR } : {}),
          },
        });
      }
    }

    // Add tool configuration if tools are provided
    if (requestTools.length > 0) {
      command.toolConfig = {
        toolChoice: { auto: {} },
        tools: requestTools.map(t => ({ toolSpec: t.toolSpec })) as Tool[],
      };
    }

    logger.trace(command, "Call Bedrock Converse API");
    return command;
  }

  private static stripThinkingTags(text: string): { cleanedText: string; thinkingBlocks: string[] } {
    const thinkingBlocks: string[] = [];
    const cleanedText = text
      .replace(/<thinking>([\s\S]*?)<\/thinking>\n?/g, (_, content) => {
        thinkingBlocks.push(content.trim());
        return "";
      })
      .trim();
    return { cleanedText, thinkingBlocks };
  }

  private async formatConverseMessages(messages: ModelMessage[]): Promise<ConverseMessage[]> {
    const requestMessages: ConverseMessage[] = [];

    for (const msg of messages) {
      let isAssistant = msg.role === MessageRole.ASSISTANT;

      if (typeof msg.body === "string") {
        const text = isAssistant ? BedrockApiProvider.stripThinkingTags(msg.body).cleanedText : msg.body;
        if (!text) continue;
        requestMessages.push({
          role: isAssistant ? "assistant" : "user",
          content: [{ text }],
        });
        continue;
      }

      const content: ContentBlock[] = [];
      for (const part of msg.body) {
        if (part.contentType === "image" || part.contentType === "video") {
          // input format "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAABv..."
          if (!this.fileLoader) {
            logger.warn(`File loader is not connected, cannot load media content: ${part.fileName}`);
            continue;
          }

          isAssistant = false; // Treat all images as user content for better compatibility with Bedrock's content parsing

          try {
            const bytes = await this.fileLoader.getFileContent(part.fileName);
            let mediaType = part.mimeType?.split("/")[1];
            let format = part.mimeType?.split("/")[0]; // "image" or "video"

            if (format === "image") {
              const image: ContentBlock = {
                image: {
                  format: mediaType as ImageFormat,
                  source: {
                    bytes,
                  },
                },
              };
              content.push(image);
            } else {
              const video: ContentBlock = {
                video: {
                  format: mediaType as VideoFormat,
                  source: {
                    bytes,
                  },
                },
              };
              content.push(video);
            }
          } catch (error: unknown) {
            logger.error(error, `Error loading media content for ${part.fileName}`);
          }
        } else if (part.contentType === "file") {
          if (!this.fileLoader) {
            logger.warn(`File loader is not connected, cannot load file content: ${part.fileName}`);
            continue;
          }

          isAssistant = false; // files are user-provided context

          try {
            const bytes = await this.fileLoader.getFileContent(part.fileName);
            content.push({
              document: {
                format: converseDocumentFormat(part.mimeType) as DocumentFormat,
                name: sanitizeDocumentName(part.uploadFileName || part.fileName.split("/").pop()),
                source: { bytes },
              },
            });
          } catch (error: unknown) {
            logger.error(error, `Error loading file content for ${part.fileName}`);
          }
        } else if (part.contentType === "text") {
          let text = sanitizeSurrogates(part.content);
          if (isAssistant) text = BedrockApiProvider.stripThinkingTags(text).cleanedText;
          if (text) content.push({ text });
        }
      }

      if (!content.length) continue;
      requestMessages.push({
        role: isAssistant ? "assistant" : "user",
        content,
      });
    }

    return requestMessages;
  }

  private parseConverseResponse(
    response: ConverseCommandOutput,
    request: CompleteChatRequest
  ): {
    modelResponse: ModelResponse;
    toolUse?: ToolUseBlock[]; // Tool use blocks from the model (Bedrock specific)
    stopReason?: string; // Stop reason from the model response
  } {
    logger.trace({ responseBody: response }, "Bedrock Converse response");

    if (!response.output?.message?.content) {
      return {
        modelResponse: {
          content: "",
        },
      };
    }

    const { content, images, toolUse } = response.output?.message?.content?.reduce(
      (res, item) => {
        if ("text" in item) {
          res.content += (res.content ? "\n\n" : "") + (item.text || "");
        } else if ("image" in item && item.image) {
          if (item.image.source?.bytes) {
            const imageData =
              `data:image/${item.image.format || "png"};base64,` +
              Buffer.from(item.image.source.bytes).toString("base64");
            res.images.push(imageData);
          } else if (item.image.source?.s3Location) {
            res.content += `|Image ${item.image.format}: ${item.image.source?.s3Location}|\n\n`;
          }
        } else if ("toolUse" in item && item.toolUse) {
          res.toolUse.push(item.toolUse);
        }
        return res;
      },
      { content: "", images: [] as string[], toolUse: [] as ToolUseBlock[] }
    );

    const metadata: MessageMetadata = {
      stopReason: toStopReason(response.stopReason),
    };
    if (response.usage || response.metrics) {
      metadata.usage = {
        inputTokens: response.usage?.inputTokens,
        outputTokens: response.usage?.outputTokens,
        cacheReadInputTokens: response.usage?.cacheReadInputTokens,
        cacheWriteInputTokens: response.usage?.cacheWriteInputTokens,
        invocationLatency: response.metrics?.latencyMs,
      };
    }

    return {
      modelResponse: {
        content,
        images,
        metadata,
      },
      toolUse: toolUse.length > 0 ? toolUse : undefined,
      stopReason: response.stopReason,
    };
  }

  private getModelId(inputModelId: string): string {
    return this.modelOverride || inputModelId;
  }

  // Map the legacy thinking token budget onto an adaptive-thinking effort level for models
  // that only accept adaptive thinking. Unset budget falls back to the model default depth.
  private thinkingBudgetToEffort(thinkingBudget?: number): string {
    if (!thinkingBudget) return "high";
    if (thinkingBudget <= 2048) return "low";
    if (thinkingBudget <= 8192) return "medium";
    return "high";
  }
}
