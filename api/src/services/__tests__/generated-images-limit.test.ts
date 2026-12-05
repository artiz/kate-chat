/**
 * Demo mode caps the images a user may generate (globalConfig.limits.maxImages). The cap applies to
 * image generation models and to chat models with the image generation tool switched on in the chat,
 * counts only the images of assistant messages (uploads are the user's own), and spares admins.
 */
const repository = () => ({
  find: jest.fn(async () => []),
  findOne: jest.fn(async () => null),
  save: jest.fn(async (entity: unknown) => entity),
  count: jest.fn(async () => 0),
});

jest.mock("@/config/database", () => ({ getRepository: jest.fn(() => repository()) }));
jest.mock("../ai/ai.service", () => ({
  AIService: jest.fn().mockImplementation(() => ({ streamChatCompletion: jest.fn(), stopRequest: jest.fn() })),
}));
jest.mock("../ai/embeddings.service", () => ({ EmbeddingsService: jest.fn() }));
jest.mock("../mcp.service", () => ({ McpServersService: jest.fn() }));
jest.mock("../common/queue-lock.service", () => ({
  QueueLockService: jest.fn().mockImplementation(() => ({ putLock: jest.fn(async () => undefined) })),
}));
jest.mock("../data", () => ({ S3Service: jest.fn() }));

import { MessagesService } from "../messages.service";
import { globalConfig } from "@/global-config";
import { ChatFileType } from "@/entities/ChatFile";
import { MessageRole, ModelType, ToolType } from "@/types/api";

function setup(generatedImages: number) {
  const service = new MessagesService(
    { on: jest.fn() } as never,
    { subscribe: jest.fn(), isConfigured: () => false } as never
  );
  const count = jest.fn(async () => generatedImages);
  (service as any).chatFileRepository.count = count;
  const check = (model: unknown, chat: unknown, user: unknown) =>
    (service as any).checkGeneratedImagesLimit(model, chat, user);
  return { check, count };
}

const user = (admin = false) => ({ id: "u1", isAdmin: () => admin });
const imageModel = { type: ModelType.IMAGE_GENERATION };
const chatModel = { type: ModelType.CHAT };
const plainChat = { id: "chat-1", tools: [] };
const chatWithImageTool = { id: "chat-1", tools: [{ type: ToolType.IMAGE_GENERATION }] };

describe("generated images limit", () => {
  const originalLimit = globalConfig.limits.maxImages;
  beforeEach(() => {
    globalConfig.limits.maxImages = 5;
  });
  afterAll(() => {
    globalConfig.limits.maxImages = originalLimit;
  });

  it("stops an image generation model once the user has generated the limit", async () => {
    const { check, count } = setup(5);

    await expect(check(imageModel, plainChat, user())).rejects.toThrow("Generated images limit of 5 reached");
    expect(count).toHaveBeenCalledWith({
      where: { type: ChatFileType.IMAGE, chat: { userId: "u1" }, message: { role: MessageRole.ASSISTANT } },
    });
  });

  it("lets the user generate while under the limit", async () => {
    const { check } = setup(4);

    await expect(check(imageModel, plainChat, user())).resolves.toBeUndefined();
  });

  it("counts the image generation tool of a chat model as well", async () => {
    const { check } = setup(5);

    await expect(check(chatModel, chatWithImageTool, user())).rejects.toThrow("Generated images limit of 5 reached");
  });

  it("does not touch a chat model without the image tool", async () => {
    const { check, count } = setup(5);

    await expect(check(chatModel, plainChat, user())).resolves.toBeUndefined();
    expect(count).not.toHaveBeenCalled();
  });

  it("spares admins", async () => {
    const { check, count } = setup(50);

    await expect(check(imageModel, plainChat, user(true))).resolves.toBeUndefined();
    expect(count).not.toHaveBeenCalled();
  });

  it("is off when the limit is -1 (outside demo mode)", async () => {
    globalConfig.limits.maxImages = -1;
    const { check, count } = setup(50);

    await expect(check(imageModel, plainChat, user())).resolves.toBeUndefined();
    expect(count).not.toHaveBeenCalled();
  });
});
