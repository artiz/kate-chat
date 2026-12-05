/**
 * A chat is created pristine (hidden from the chat list, reused as the next "new chat") and leaves that
 * state with its first answer. A non-chat model (image generation) cannot name the chat, so the user's
 * default chat model is asked instead; when the user has none, the chat still has to leave the pristine
 * state, otherwise an image chat with its images in the database never shows in the list.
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
import { ModelType } from "@/types/api";

function setup() {
  const service = new MessagesService(
    { on: jest.fn() } as never,
    { subscribe: jest.fn(), isConfigured: () => false } as never
  );
  const save = (service as any).chatRepository.save as jest.Mock;
  const suggest = jest.fn(async () => "Red car render");
  (service as any).suggestChatTitle = suggest;
  const ensure = (chat: unknown, titleModel: unknown) =>
    (service as any).ensureChatTitle(chat, titleModel, {}, "red car on a sunset road, photorealistic", "");
  return { ensure, save, suggest };
}

const chatModel = { modelId: "gpt-6.2-sol", type: ModelType.CHAT };

describe("chat leaves the pristine state with its first answer", () => {
  it("names a pristine chat with the title model and clears isPristine", async () => {
    const { ensure, save, suggest } = setup();
    const chat = { id: "c1", title: "", isPristine: true };

    await ensure(chat, chatModel);

    expect(suggest).toHaveBeenCalled();
    expect(chat).toMatchObject({ title: "Red car render", isPristine: false });
    expect(save).toHaveBeenCalledWith(chat);
  });

  it("clears isPristine without a title model (image model, no default chat model) and keeps the title", async () => {
    const { ensure, save, suggest } = setup();
    const chat = { id: "c1", title: "Chat with Alice AI ART", isPristine: true };

    await ensure(chat, undefined);

    expect(suggest).not.toHaveBeenCalled();
    expect(chat).toMatchObject({ title: "Chat with Alice AI ART", isPristine: false });
    expect(save).toHaveBeenCalledWith(chat);
  });

  it("takes the question as the title when there is neither a title nor a title model", async () => {
    const { ensure, save } = setup();
    const chat = { id: "c1", title: "", isPristine: true };

    await ensure(chat, undefined);

    expect(chat).toMatchObject({ title: "red car on a sunset road,...", isPristine: false });
    expect(save).toHaveBeenCalledWith(chat);
  });

  it("leaves a named, non-pristine chat alone", async () => {
    const { ensure, save, suggest } = setup();
    const chat = { id: "c1", title: "Red car render", isPristine: false };

    await ensure(chat, chatModel);

    expect(suggest).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });
});
