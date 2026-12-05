import { ApiProvider, MessageRole, ModelType, CredentialSourceType, ResponseStatus } from "../../../types/api";
import { CompleteChatRequest, ModelMessage } from "../../../types/ai.types";

jest.mock("../tools/mcp.client", () => ({
  MCPClient: {
    connect: jest.fn(),
  },
}));

jest.mock("../../../services/mcp.service", () => ({}));

jest.mock("openai", () => {
  const mockCreate = jest.fn();
  const mockCancel = jest.fn();
  const mockImagesGenerate = jest.fn();

  return {
    __esModule: true,
    default: jest.fn().mockImplementation(() => ({
      chat: {
        completions: {
          create: mockCreate,
        },
      },
      responses: {
        create: mockCreate,
        cancel: mockCancel,
        retrieve: jest.fn(),
      },
      embeddings: {
        create: jest.fn(),
      },
      images: {
        generate: mockImagesGenerate,
      },
      baseURL: "https://llm.api.cloud.yandex.net/v1",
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

jest.mock("undici", () => ({
  fetch: jest.fn(),
  Agent: jest.fn().mockImplementation(() => ({})),
}));

jest.mock("../../../global-config", () => ({
  globalConfig: {
    yandex: {
      openApiUrl: "https://llm.api.cloud.yandex.net/v1",
      fmApiUrl: "https://llm.api.cloud.yandex.net",
      ignoredModels: [],
    },
    ai: {
      charactersPerToken: 3.5,
      reasoningMaxTokenBudget: 10000,
      reasoningMinTokenBudget: 1000,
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

jest.mock("../tools/yandex.web_search", () => ({
  YandexWebSearch: {
    isAvailable: jest.fn().mockResolvedValue(false),
  },
}));

import { YandexApiProvider } from "../providers/yandex.provider";

const baseConnection = {
  yandexFmApiKey: "test-yandex-key",
  yandexFmApiFolder: "test-folder-id",
};

describe("YandexApiProvider", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe("constructor", () => {
    it("creates completions protocol by default", () => {
      const provider = new YandexApiProvider(baseConnection as any);
      expect((provider as any).protocol.type).toBe("completions");
    });

    it("does not create protocol when API key is missing", () => {
      const provider = new YandexApiProvider({ yandexFmApiKey: "", yandexFmApiFolder: "folder" } as any);
      expect((provider as any).protocol).toBeUndefined();
    });
  });

  describe("completeChat", () => {
    it("throws when API key is not set", async () => {
      const provider = new YandexApiProvider({ yandexFmApiKey: "", yandexFmApiFolder: "" } as any);
      await expect(
        provider.completeChat(
          { apiProvider: ApiProvider.YANDEX_AI, modelId: "m", modelType: ModelType.CHAT } as any,
          []
        )
      ).rejects.toThrow("Yandex API key is not set");
    });

    it("replaces {folder} placeholder in modelId before passing to protocol", async () => {
      const provider = new YandexApiProvider(baseConnection as any);
      const mockProtocol = {
        completeChat: jest.fn().mockResolvedValue({ content: "OK" }),
        type: "completions",
      };
      (provider as any).protocol = mockProtocol;

      const request: CompleteChatRequest = {
        apiProvider: ApiProvider.YANDEX_AI,
        modelId: "gpt://{folder}/yandexgpt/latest",
        modelType: ModelType.CHAT,
        settings: {},
      };

      await provider.completeChat(request, []);

      expect(mockProtocol.completeChat).toHaveBeenCalledWith(
        expect.objectContaining({ modelId: "gpt://test-folder-id/yandexgpt/latest" }),
        []
      );
    });

    it("routes image generation to generateImage method", async () => {
      const provider = new YandexApiProvider(baseConnection as any);
      const generateImageSpy = jest.spyOn(provider as any, "generateImage").mockResolvedValue({ images: ["img-data"] });

      const request: CompleteChatRequest = {
        apiProvider: ApiProvider.YANDEX_AI,
        modelId: "art://{folder}/aliceai-image-art-3.0",
        modelType: ModelType.IMAGE_GENERATION,
        settings: {},
      };

      const result = await provider.completeChat(request, []);
      expect(generateImageSpy).toHaveBeenCalled();
      expect(result.images).toEqual(["img-data"]);
    });
  });

  describe("getInfo", () => {
    it("returns connected=true when apiKey and folderId are set", async () => {
      const provider = new YandexApiProvider(baseConnection as any);
      const info = await provider.getInfo();
      expect(info.id).toBe(ApiProvider.YANDEX_AI);
      expect(info.isConnected).toBe(true);
    });

    it("returns connected=false when credentials are missing", async () => {
      const provider = new YandexApiProvider({ yandexFmApiKey: "", yandexFmApiFolder: "" } as any);
      const info = await provider.getInfo();
      expect(info.isConnected).toBe(false);
    });
  });

  describe("getModels", () => {
    it("returns empty object when API key is missing", async () => {
      const provider = new YandexApiProvider({ yandexFmApiKey: "", yandexFmApiFolder: "" } as any);
      const models = await provider.getModels([ModelType.CHAT], "ENVIRONMENT" as CredentialSourceType);
      expect(models).toEqual({});
    });

    it("returns models filtered by allowed types", async () => {
      const provider = new YandexApiProvider(baseConnection as any);
      const models = await provider.getModels([ModelType.CHAT], "ENVIRONMENT" as CredentialSourceType);

      const modelIds = Object.keys(models);
      expect(modelIds.length).toBeGreaterThan(0);

      for (const id of modelIds) {
        expect(models[id].apiProvider).toBe(ApiProvider.YANDEX_AI);
        expect(models[id].type).toBe(ModelType.CHAT);
      }
    });

    it("excludes IMAGE_GENERATION models when only CHAT type allowed", async () => {
      const provider = new YandexApiProvider(baseConnection as any);
      const models = await provider.getModels([ModelType.CHAT], "ENVIRONMENT" as CredentialSourceType);

      for (const id of Object.keys(models)) {
        expect(models[id].type).not.toBe(ModelType.IMAGE_GENERATION);
      }
    });
  });

  describe("getCosts", () => {
    it("returns error message indicating costs unavailable", async () => {
      const provider = new YandexApiProvider(baseConnection as any);
      const result = await provider.getCosts(Date.now() / 1000);
      expect(result.error).toBeDefined();
      expect(result.costs).toEqual([]);
    });
  });

  describe("stopRequest", () => {
    it("throws when protocol is not initialized", async () => {
      const provider = new YandexApiProvider({ yandexFmApiKey: "", yandexFmApiFolder: "" } as any);
      await expect(provider.stopRequest("req-1", "model-id")).rejects.toThrow("OpenAI protocol is not initialized");
    });

    it("throws when protocol is not responses type", async () => {
      const provider = new YandexApiProvider(baseConnection as any);
      // completions protocol by default
      await expect(provider.stopRequest("req-1", "model-id")).rejects.toThrow("Responses API");
    });
  });

  describe("generateImage (Alice AI ART over the OpenAI-compatible Images API)", () => {
    const imageRequest: CompleteChatRequest = {
      apiProvider: ApiProvider.YANDEX_AI,
      modelId: "art://{folder}/aliceai-image-art-3.0",
      modelType: ModelType.IMAGE_GENERATION,
      settings: {},
    };
    const userMessages: ModelMessage[] = [
      { role: MessageRole.USER, body: "a red car" } as ModelMessage,
      { role: MessageRole.ASSISTANT, body: "img" } as ModelMessage,
      { role: MessageRole.USER, body: "  a ginger cat in anime style  " } as ModelMessage,
    ];

    const imagesGenerate = () => {
      const provider = new YandexApiProvider(baseConnection as any, undefined, imageRequest.modelId);
      const generate = (provider as any).protocol.api.images.generate as jest.Mock;
      return { provider, generate };
    };

    it("calls images.generate with the folder-resolved URI, the latest user prompt and the folder header", async () => {
      const { provider, generate } = imagesGenerate();
      generate.mockResolvedValue({ data: [{ b64_json: "base64image" }] });

      const result = await provider.completeChat(imageRequest, userMessages);

      expect(generate).toHaveBeenCalledWith(
        {
          model: "art://test-folder-id/aliceai-image-art-3.0",
          prompt: "a ginger cat in anime style",
          size: "1024x1024",
        },
        { headers: { "OpenAI-Project": "test-folder-id" } }
      );
      expect(result.images).toEqual(["base64image"]);
    });

    it("never calls the retired imageGenerationAsync operations API", async () => {
      const { fetch } = require("undici");
      const { provider, generate } = imagesGenerate();
      generate.mockResolvedValue({ data: [{ b64_json: "base64image" }] });

      await provider.completeChat(imageRequest, userMessages);

      expect(fetch).not.toHaveBeenCalled();
    });

    it("uses the text parts of a multipart user message as the prompt", async () => {
      const { provider, generate } = imagesGenerate();
      generate.mockResolvedValue({ data: [{ b64_json: "base64image" }] });

      await provider.completeChat(imageRequest, [
        {
          role: MessageRole.USER,
          body: [
            { contentType: "text", content: "a flower" },
            { contentType: "image", content: "data:image/png;base64,xxx" },
          ],
        } as unknown as ModelMessage,
      ]);

      expect(generate.mock.calls[0][0].prompt).toBe("a flower");
    });

    it("reports progress with the content generation status before calling the API", async () => {
      const { provider, generate } = imagesGenerate();
      generate.mockResolvedValue({ data: [{ b64_json: "base64image" }] });
      const callbacks = {
        onStart: jest.fn(),
        onProgress: jest.fn().mockResolvedValue(false),
        onComplete: jest.fn(),
        onError: jest.fn(),
      };

      await provider.streamChatCompletion(imageRequest, userMessages, callbacks as any);

      expect(callbacks.onStart).toHaveBeenCalledWith({ status: ResponseStatus.CONTENT_GENERATION });
      expect(callbacks.onProgress).toHaveBeenCalledWith("", { status: ResponseStatus.CONTENT_GENERATION }, true);
      expect(callbacks.onComplete).toHaveBeenCalledWith({ images: ["base64image"] });
      expect(callbacks.onError).not.toHaveBeenCalled();
    });

    it("rejects prompts over the 500-character limit without calling the API", async () => {
      const { provider, generate } = imagesGenerate();

      await expect(
        provider.completeChat(imageRequest, [{ role: MessageRole.USER, body: "x".repeat(501) } as ModelMessage])
      ).rejects.toThrow("Image prompt is too long");
      expect(generate).not.toHaveBeenCalled();
    });

    it("throws when there is no user prompt", async () => {
      const { provider, generate } = imagesGenerate();

      await expect(
        provider.completeChat(imageRequest, [{ role: MessageRole.ASSISTANT, body: "hi" } as ModelMessage])
      ).rejects.toThrow("No user prompt provided");
      expect(generate).not.toHaveBeenCalled();
    });

    it("wraps Images API errors", async () => {
      const { provider, generate } = imagesGenerate();
      generate.mockRejectedValue(new Error("403 Access to model denied"));

      await expect(provider.completeChat(imageRequest, userMessages)).rejects.toThrow(
        "Yandex Images API error: 403 Access to model denied"
      );
    });

    it("throws when the API returns no image data", async () => {
      const { provider, generate } = imagesGenerate();
      generate.mockResolvedValue({ data: [{ url: "https://example.com/img.png" }] });

      await expect(provider.completeChat(imageRequest, userMessages)).rejects.toThrow("returned no image data");
    });
  });
});
