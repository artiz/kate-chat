import { ApiProvider, MessageRole, ModelFeature, ModelType } from "../../../types/api";
import { CompleteChatRequest } from "../../../types/ai.types";

jest.mock("../tools/mcp.client", () => ({ MCPClient: { connect: jest.fn() } }));
jest.mock("../../../services/mcp.service", () => ({}));

import BedrockModelConfigs from "../../../config/data/bedrock-models-config.json";
import { BedrockApiProvider } from "../providers/bedrock.provider";

type ConfigRecord = {
  provider: string;
  modelId: string;
  modelIdOverride?: Record<string, string>;
  regions: string[];
  supportsTemperature?: boolean;
};
const configs = BedrockModelConfigs as ConfigRecord[];

const provider = (client: Record<string, unknown>, management: Record<string, unknown> = {}) => {
  const instance = new BedrockApiProvider({ awsBedrockProfile: undefined } as never);
  Object.assign(instance, {
    connection: { awsBedrockProfile: "test" },
    bedrockClient: client,
    bedrockManagementClient: management,
  });
  return instance;
};

const listModels = (region: string) => {
  const modelSummaries = configs.map(({ modelId }) => ({
    modelId,
    modelName: modelId,
    providerName: "vendor",
    inputModalities: ["TEXT"],
    outputModalities: [modelId.includes("embed") ? "EMBEDDING" : "TEXT"],
    responseStreamingSupported: true,
    modelLifecycle: { status: "ACTIVE" },
  }));
  return provider(
    { config: { region: async () => region } },
    { send: jest.fn().mockResolvedValue({ modelSummaries }) }
  ).getModels([ModelType.CHAT], "ENVIRONMENT" as never);
};

describe("Bedrock models config", () => {
  it("has unique models with regions, and geo profiles of the same model", () => {
    expect(new Set(configs.map(c => c.modelId)).size).toBe(configs.length);
    for (const { modelId, provider: vendor, regions, modelIdOverride } of configs) {
      expect(modelId.split(".")[0]).toBe(vendor);
      expect(regions.length).toBeGreaterThan(0);
      expect(new Set(regions).size).toBe(regions.length);
      for (const [geo, id] of Object.entries(modelIdOverride || {})) {
        expect(id).toBe(`${geo === "ap" ? "apac" : geo}.${modelId}`);
        expect(regions.some(region => region.startsWith(`${geo}-`))).toBe(true);
      }
    }
  });

  it("offers fresh Claude models with reasoning and without temperature", async () => {
    const models = await listModels("us-east-1");
    for (const id of ["opus-5-6", "opus-5-5", "opus-5", "sonnet-5-6", "sonnet-5-5", "fable-5-2", "haiku-5-5"]) {
      const features = models[`us.anthropic.claude-${id}`]?.features;
      expect(features).toContain(ModelFeature.REASONING);
      expect(features).not.toContain(ModelFeature.TEMPERATURE);
    }
    expect(models["us.openai.gpt-6.3-astra"]).toBeDefined();
  });

  it("only offers models that stay in the region's geography", async () => {
    const eu = Object.keys(await listModels("eu-central-1"));
    expect(eu).toContain("eu.anthropic.claude-opus-5-5");
    expect(eu.filter(id => /^(us|apac|global)\./.test(id))).toEqual([]);
    expect(eu.some(id => id.includes("claude-opus-5-6"))).toBe(false); // US and global profiles only

    expect(Object.keys(await listModels("ap-northeast-1"))).toContain("apac.amazon.nova-pro-v1:0");
  });
});

describe("Claude 5 on Bedrock", () => {
  const run = async (firstTurn: unknown[]) => {
    // the provider extends the same messages array between turns, so snapshot each input
    const inputs: any[] = [];
    const turns = [
      firstTurn,
      [{ contentBlockDelta: { delta: { text: "done" } } }, { messageStop: { stopReason: "end_turn" } }],
    ];
    const send = jest.fn().mockImplementation(async (command: any) => {
      inputs.push(JSON.parse(JSON.stringify(command.input)));
      const events = turns[inputs.length - 1];
      return {
        stream: (async function* () {
          yield* events;
        })(),
      };
    });
    const request: CompleteChatRequest = {
      apiProvider: ApiProvider.AWS_BEDROCK,
      modelId: "eu.anthropic.claude-opus-5-5",
      modelType: ModelType.CHAT,
      settings: { maxTokens: 2048, temperature: 0.5, topP: 0.9, thinking: true, thinkingBudget: 2048 },
      skills: { skills: [{ id: "pptx", name: "PowerPoint" }], load: async () => "Instructions" },
    };
    const onComplete = jest.fn();
    const onError = jest.fn();
    await provider({ send }).streamChatCompletion(
      request,
      [{ id: "m1", role: MessageRole.USER, body: "hi" }] as never,
      { onStart: jest.fn(), onProgress: jest.fn(), onComplete, onError } as never
    );
    expect(onError).not.toHaveBeenCalled();
    return { inputs, onComplete };
  };

  const toolUse = [
    { contentBlockStart: { start: { toolUse: { toolUseId: "t1", name: "use_skill" } } } },
    { contentBlockDelta: { delta: { toolUse: { input: '{"skill":"pptx"}' } } } },
    { contentBlockStop: {} },
    { messageStop: { stopReason: "tool_use" } },
  ];

  it("gets adaptive thinking and no sampling parameters", async () => {
    const { inputs } = await run(toolUse);
    expect(inputs[0].additionalModelRequestFields).toEqual({
      thinking: { type: "adaptive" },
      output_config: { effort: "low" },
    });
    expect(inputs[0].inferenceConfig).not.toHaveProperty("temperature");
    expect(inputs[0].inferenceConfig).not.toHaveProperty("topP");
  });

  it("replays a signed thinking block whose text the model omitted", async () => {
    const { inputs, onComplete } = await run([
      { contentBlockDelta: { delta: { reasoningContent: { signature: "sig" } } } },
      ...toolUse,
    ]);
    expect(inputs[1].messages[1].content[0]).toEqual({
      reasoningContent: { reasoningText: { text: "", signature: "sig" } },
    });
    expect(onComplete.mock.calls[0][0].metadata.reasoning).toBeUndefined(); // nothing to show
  });

  it("still replays and records thinking that has text", async () => {
    const { inputs, onComplete } = await run([
      { contentBlockDelta: { delta: { reasoningContent: { text: "hmm" } } } },
      { contentBlockDelta: { delta: { reasoningContent: { signature: "sig" } } } },
      ...toolUse,
    ]);
    expect(inputs[1].messages[1].content[0]).toEqual({
      reasoningContent: { reasoningText: { text: "hmm", signature: "sig" } },
    });
    expect(onComplete.mock.calls[0][0].metadata.reasoning).toMatchObject([{ text: "hmm" }]);
  });
});

describe("Converse request", () => {
  const request: CompleteChatRequest = {
    apiProvider: ApiProvider.AWS_BEDROCK,
    modelId: "minimax.minimax-m2.5",
    modelType: ModelType.CHAT,
    settings: { maxTokens: 2048, temperature: 0.5, topP: 0.9 },
  };
  const messages = [{ id: "m1", role: MessageRole.USER, body: "2+2=" }] as never;
  const inferenceConfig = { maxTokens: 2048, temperature: 0.5, topP: 0.9 };

  // MiniMax M2.5 rejects the field even when the list is empty
  it("has no stopSequences when completing", async () => {
    const send = jest.fn().mockResolvedValue({
      output: { message: { role: "assistant", content: [{ text: "4" }] } },
      stopReason: "end_turn",
    });
    const { content } = await provider({ send }).completeChat(request, messages);
    expect(content).toBe("4");
    expect(send.mock.calls[0][0].input.inferenceConfig).toStrictEqual(inferenceConfig);
  });

  it("has no stopSequences when streaming", async () => {
    const send = jest.fn().mockResolvedValue({
      stream: (async function* () {
        yield { contentBlockDelta: { delta: { text: "4" } } };
        yield { messageStop: { stopReason: "end_turn" } };
      })(),
    });
    const onError = jest.fn();
    await provider({ send }).streamChatCompletion(request, messages, {
      onStart: jest.fn(),
      onProgress: jest.fn(),
      onComplete: jest.fn(),
      onError,
    } as never);
    expect(onError).not.toHaveBeenCalled();
    expect(send.mock.calls[0][0].input.inferenceConfig).toStrictEqual(inferenceConfig);
  });

  it("explains how to enable a model that needs data retention, and leaves other errors alone", async () => {
    const complete = (message: string) =>
      provider({ send: jest.fn().mockRejectedValue(new Error(message)) }).completeChat(request, messages);
    const stream = async (message: string) => {
      const onError = jest.fn();
      await provider({ send: jest.fn().mockRejectedValue(new Error(message)) }).streamChatCompletion(
        request,
        messages,
        { onStart: jest.fn(), onProgress: jest.fn(), onComplete: jest.fn(), onError } as never
      );
      expect(onError).toHaveBeenCalledTimes(1);
      throw onError.mock.calls[0][0];
    };
    const retention = "data retention mode 'default' is not available for this model";
    for (const call of [complete, stream]) {
      await expect(call(retention)).rejects.toThrow(
        /not available for this model\. .*aws_review.*data-retention\.html/
      );
      await expect(call("Access denied")).rejects.toThrow(/^Access denied$/);
    }
  });
});
