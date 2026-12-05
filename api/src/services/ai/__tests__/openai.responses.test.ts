import { MessageRole, ModelType, ApiProvider, ModelFeature } from "../../../types/api";
import { CompleteChatRequest, MessageMetadata, ModelMessage, StreamCallbacks } from "../../../types/ai.types";

jest.mock("../tools/mcp.client", () => ({
  MCPClient: {
    connect: jest.fn(),
  },
}));

jest.mock("../../../services/mcp.service", () => ({}));

jest.mock("openai", () => {
  const mockCreate = jest.fn();
  const mockCancel = jest.fn();

  return {
    __esModule: true,
    default: jest.fn().mockImplementation(() => ({
      responses: {
        create: mockCreate,
        cancel: mockCancel,
      },
      baseURL: "https://api.openai.com/v1",
    })),
    APIError: class APIError extends Error {
      code: string;
      constructor(message: string, code = "") {
        super(message);
        this.code = code;
      }
    },
  };
});

jest.mock("../../../global-config", () => ({
  globalConfig: {
    openai: {
      apiUrl: "https://api.openai.com/v1",
      ignoredModels: [],
    },
    ai: {
      charactersPerToken: 3.5,
      reasoningMaxTokenBudget: 16_000,
      reasoningMinTokenBudget: 1024,
    },
  },
}));

jest.mock("../../../utils/logger", () => ({
  createLogger: () => ({
    trace: jest.fn(),
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    isLevelEnabled: jest.fn().mockReturnValue(false),
  }),
}));

import { OpenAIResponsesProtocol } from "../protocols/openai.responses.protocol";

const getMockCreate = (protocol: OpenAIResponsesProtocol): jest.Mock =>
  (protocol as any).openai.responses.create as jest.Mock;

const messages: ModelMessage[] = [{ role: MessageRole.USER, body: "Write my LinkedIn about" }];

const baseRequest: CompleteChatRequest = {
  apiProvider: ApiProvider.OPEN_AI,
  modelId: "gpt-5",
  modelType: ModelType.CHAT,
  modelFeatures: [ModelFeature.REASONING],
  settings: { maxTokens: 2048 },
};

// Minimal `Response` shape consumed by parseResponsesOutput
const emptyResponse = {
  id: "resp_1",
  output: [],
  usage: { input_tokens: 10, output_tokens: 0, total_tokens: 10 },
};

const streamOf = (events: unknown[]) => ({
  controller: { abort: jest.fn() },
  [Symbol.asyncIterator]: async function* () {
    for (const event of events) {
      yield event;
    }
  },
});

const collectStream = async (
  protocol: OpenAIResponsesProtocol,
  request: CompleteChatRequest = baseRequest
): Promise<{ content?: string; metadata?: MessageMetadata; error?: Error }> => {
  let content: string | undefined;
  let metadata: MessageMetadata | undefined;
  let error: Error | undefined;

  const callbacks: StreamCallbacks = {
    onStart: jest.fn(),
    onProgress: jest.fn().mockResolvedValue(false),
    onComplete: jest.fn().mockImplementation(async response => {
      content = response.content;
      metadata = response.metadata;
    }),
    onError: jest.fn().mockImplementation(async (err: Error) => {
      error = err;
      return false;
    }),
  } as unknown as StreamCallbacks;

  await protocol.streamChatCompletion(request, messages, callbacks);

  return { content, metadata, error };
};

describe("OpenAIResponsesProtocol", () => {
  let protocol: OpenAIResponsesProtocol;

  beforeEach(() => {
    protocol = new OpenAIResponsesProtocol({ baseURL: "https://api.openai.com/v1", apiKey: "test-key" });
    getMockCreate(protocol).mockReset();
  });

  describe("max_output_tokens", () => {
    it("reserves reasoning headroom on top of the answer budget for reasoning models", async () => {
      getMockCreate(protocol).mockResolvedValue(emptyResponse);

      await protocol.completeChat(baseRequest, messages);

      // no explicit effort → the API default ("medium") reserve of 0.75 * 16_000
      const [params] = getMockCreate(protocol).mock.calls[0];
      expect(params.max_output_tokens).toBe(2048 + 12_000);
    });

    it("scales the reserve with the requested thinking effort", async () => {
      getMockCreate(protocol).mockResolvedValue(emptyResponse);

      await protocol.completeChat(
        { ...baseRequest, settings: { maxTokens: 2048, thinking: true, thinkingBudget: 16_000 } },
        messages
      );

      const [params] = getMockCreate(protocol).mock.calls[0];
      expect(params.reasoning?.effort).toBe("high");
      expect(params.max_output_tokens).toBe(2048 + 16_000);
    });

    it("leaves the budget untouched for models without reasoning", async () => {
      getMockCreate(protocol).mockResolvedValue(emptyResponse);

      await protocol.completeChat({ ...baseRequest, modelId: "gpt-4o", modelFeatures: [] }, messages);

      const [params] = getMockCreate(protocol).mock.calls[0];
      expect(params.max_output_tokens).toBe(2048);
    });
  });

  describe("reasoning.effort", () => {
    const nonThinking = (modelId: string): CompleteChatRequest => ({
      ...baseRequest,
      modelId,
      modelFeatures: [ModelFeature.REASONING, ModelFeature.REASONING_CANCELLATION],
      settings: { maxTokens: 2048, thinking: false },
    });

    it.each(["gpt-6.2-astra", "gpt-6.2-astra-healthcare", "gpt-6.2-sol", "gpt-6.1-sol", "gpt-6.1-sol-healthcare"])(
      "asks %s for low effort instead of none when thinking is off, since the API rejects none",
      async modelId => {
        getMockCreate(protocol).mockResolvedValue(emptyResponse);

        await protocol.completeChat(nonThinking(modelId), messages);

        const [params] = getMockCreate(protocol).mock.calls[0];
        expect(params.reasoning).toEqual({ effort: "low" });
      }
    );

    it.each(["gpt-6.1-terra", "gpt-6-luna", "gpt-5.2"])("turns reasoning off with none on %s", async modelId => {
      getMockCreate(protocol).mockResolvedValue(emptyResponse);

      await protocol.completeChat(nonThinking(modelId), messages);

      const [params] = getMockCreate(protocol).mock.calls[0];
      expect(params.reasoning).toEqual({ effort: "none" });
    });

    it("keeps minimal for gpt-5 and gpt-5-mini when thinking is off", async () => {
      getMockCreate(protocol).mockResolvedValue(emptyResponse);

      await protocol.completeChat(nonThinking("gpt-5-mini"), messages);

      const [params] = getMockCreate(protocol).mock.calls[0];
      expect(params.reasoning).toEqual({ effort: "minimal" });
    });

    it("maps the smallest thinking budget to low on GPT-6, whose scale has no minimal", async () => {
      getMockCreate(protocol).mockResolvedValue(emptyResponse);

      // 1024 < 0.1 * 16_000 → "minimal" on GPT-5, the lowest GPT-6 level is "low"
      await protocol.completeChat(
        {
          ...baseRequest,
          modelId: "gpt-6.1-terra",
          settings: { maxTokens: 2048, thinking: true, thinkingBudget: 1024 },
        },
        messages
      );
      await protocol.completeChat(
        { ...baseRequest, modelId: "gpt-5.2", settings: { maxTokens: 2048, thinking: true, thinkingBudget: 1024 } },
        messages
      );

      const [[gpt6Params], [gpt5Params]] = getMockCreate(protocol).mock.calls;
      expect(gpt6Params.reasoning).toEqual({ effort: "low", summary: "auto" });
      expect(gpt5Params.reasoning).toEqual({ effort: "minimal", summary: "auto" });
    });
  });

  describe("temperature", () => {
    const withTemperature = (modelId: string, modelFeatures: ModelFeature[] = []): CompleteChatRequest => ({
      ...baseRequest,
      modelId,
      modelFeatures,
      settings: { maxTokens: 2048, temperature: 0.7 },
    });

    // the API answers 400 "Unsupported parameter: 'temperature' is not supported with this model"
    it.each(["o3", "o3-pro", "o1", "o4-mini", "gpt-5", "gpt-5.4", "gpt-6.2-astra", "gpt-6.1-terra"])(
      "never sends a temperature to the reasoning model %s",
      async modelId => {
        getMockCreate(protocol).mockResolvedValue(emptyResponse);

        await protocol.completeChat(withTemperature(modelId, [ModelFeature.REASONING]), messages);

        const [params] = getMockCreate(protocol).mock.calls[0];
        expect(params).not.toHaveProperty("temperature");
      }
    );

    it("keeps the chat temperature for a regular model", async () => {
      getMockCreate(protocol).mockResolvedValue(emptyResponse);

      await protocol.completeChat(withTemperature("gpt-4.1"), messages);

      const [params] = getMockCreate(protocol).mock.calls[0];
      expect(params.temperature).toBe(0.7);
    });
  });

  describe("streaming without content", () => {
    it("explains an answer cut off by the output budget", async () => {
      getMockCreate(protocol).mockResolvedValue(
        streamOf([
          { type: "response.created", sequence_number: 1, response: { id: "resp_1" } },
          {
            type: "response.incomplete",
            sequence_number: 2,
            response: {
              ...emptyResponse,
              status: "incomplete",
              max_output_tokens: 2048,
              incomplete_details: { reason: "max_output_tokens" },
              output: [{ type: "reasoning", summary: [] }],
              usage: { input_tokens: 14_804, output_tokens: 2514, total_tokens: 17_318 },
            },
          },
        ])
      );

      const { content, metadata, error } = await collectStream(protocol);

      expect(error).toBeUndefined();
      expect(content).toContain("Raise Max tokens");
      expect(metadata?.stopReason).toBe("max_tokens");
    });

    it("reports a failed response as an error", async () => {
      getMockCreate(protocol).mockResolvedValue(
        streamOf([
          { type: "response.created", sequence_number: 1, response: { id: "resp_1" } },
          {
            type: "response.failed",
            sequence_number: 2,
            response: { ...emptyResponse, error: { code: "server_error", message: "upstream exploded" } },
          },
        ])
      );

      const { error } = await collectStream(protocol);

      expect(error?.message).toContain("upstream exploded");
    });

    it("still falls back to a plain no-response marker without a reason", async () => {
      getMockCreate(protocol).mockResolvedValue(
        streamOf([
          { type: "response.created", sequence_number: 1, response: { id: "resp_1" } },
          { type: "response.completed", sequence_number: 2, response: emptyResponse },
        ])
      );

      const { content } = await collectStream(protocol);

      expect(content).toBe("_No response_");
    });

    it("sends a note instead of the image when the model cannot read one", async () => {
      // a text-only model answered such a request with an empty output, which reached the user
      // as "No response"; the note keeps the request valid and the answer honest
      getMockCreate(protocol).mockResolvedValue(
        streamOf([
          { type: "response.created", sequence_number: 1, response: { id: "resp_1" } },
          { type: "response.output_text.delta", sequence_number: 2, delta: "Я не вижу картинок" },
          {
            type: "response.completed",
            sequence_number: 3,
            response: {
              ...emptyResponse,
              status: "completed",
              output: [{ type: "message", content: [{ type: "output_text", text: "Я не вижу картинок" }] }],
            },
          },
        ])
      );

      const withImage: ModelMessage[] = [
        {
          role: MessageRole.USER,
          body: [
            { contentType: "text", content: "что на картинке?" },
            { contentType: "image", fileName: "chats/c1/mountains.png", mimeType: "image/png" },
          ],
        },
      ];

      const callbacks = {
        onStart: jest.fn(),
        onProgress: jest.fn().mockResolvedValue(false),
        onComplete: jest.fn(),
        onError: jest.fn(),
      } as unknown as StreamCallbacks;

      await protocol.streamChatCompletion({ ...baseRequest, imageInput: false }, withImage, callbacks);

      const { input } = getMockCreate(protocol).mock.calls[0][0];
      const content = input[0].content as Array<{ type: string; text?: string }>;

      expect(content.map(part => part.type)).toEqual(["input_text", "input_text"]);
      expect(content[1].text).toContain("mountains.png");
      expect(content[1].text).toContain("cannot read images");
    });

    it("keeps the streamed text when the model does answer", async () => {
      getMockCreate(protocol).mockResolvedValue(
        streamOf([
          { type: "response.created", sequence_number: 1, response: { id: "resp_1" } },
          { type: "response.output_text.delta", sequence_number: 2, delta: "Product-minded engineer" },
          {
            type: "response.completed",
            sequence_number: 3,
            response: {
              ...emptyResponse,
              status: "completed",
              output: [
                {
                  type: "message",
                  content: [{ type: "output_text", text: "Product-minded engineer" }],
                },
              ],
            },
          },
        ])
      );

      const { content, metadata } = await collectStream(protocol);

      expect(content).toBe("Product-minded engineer");
      expect(metadata?.stopReason).toBe("end_turn");
    });
  });
});
