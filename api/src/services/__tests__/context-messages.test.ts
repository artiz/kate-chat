/**
 * The context of an answer must end with the question it answers: some models (Claude Fable 5) reject
 * a conversation that ends with an assistant message, the others answer the wrong thing.
 */
interface Row {
  id: string;
  role: string;
  createdAt: Date;
  linkedToMessageId?: string;
  metadata?: { contextMessages?: string[] };
}
let rows: Row[] = [];

const repository = () => ({
  findOne: jest.fn(async ({ where }: { where: { id: string } }) => rows.find(row => row.id === where.id) || null),
  createQueryBuilder: jest.fn(() => {
    let before = Infinity;
    let except = "";
    const query = {
      where: () => query,
      andWhere: (_sql: string, params: { createdAt?: Date; id?: string } = {}) => {
        if (params.createdAt) before = params.createdAt.getTime();
        if (params.id) except = params.id;
        return query;
      },
      orderBy: () => query,
      take: () => query,
      getMany: async () =>
        rows
          .filter(row => !row.linkedToMessageId && row.createdAt.getTime() <= before && row.id !== except)
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()),
    };
    return query;
  }),
});

jest.mock("@/config/database", () => ({ getRepository: jest.fn(() => repository()) }));
jest.mock("../ai/ai.service", () => ({ AIService: jest.fn() }));
jest.mock("../ai/embeddings.service", () => ({ EmbeddingsService: jest.fn() }));
jest.mock("../mcp.service", () => ({ McpServersService: jest.fn() }));
jest.mock("../common/queue-lock.service", () => ({ QueueLockService: jest.fn() }));
jest.mock("../data", () => ({ S3Service: jest.fn() }));

import { MessagesService } from "../messages.service";
import { MessageRole } from "@/types/api";

const at = (minute: number) => new Date(Date.UTC(2026, 11, 29, 12, minute));
const { USER, ASSISTANT, ERROR } = MessageRole;

const context = async (id: string, resetContextLimit?: boolean) => {
  const service = new MessagesService({ on: jest.fn() } as never, { subscribe: jest.fn() } as never);
  const current = rows.find(row => row.id === id);
  const messages = await (service as any).getContextMessages("chat", current, resetContextLimit);
  return messages.map((message: Row) => message.id);
};

describe("context messages", () => {
  beforeEach(() => {
    rows = [
      { id: "q1", role: USER, createdAt: at(1) },
      { id: "a1", role: ASSISTANT, createdAt: at(2), metadata: { contextMessages: ["q1"] } },
      { id: "q2", role: USER, createdAt: at(3) },
      { id: "a2", role: ASSISTANT, createdAt: at(4), metadata: { contextMessages: ["q1", "a1", "q2"] } },
    ];
  });

  it("end with the question when an answer is regenerated or another model is called", async () => {
    expect(await context("a1")).toEqual(["q1"]);
    expect(await context("a2")).toEqual(["q1", "a1", "q2"]);
    rows[3].role = ERROR;
    expect(await context("a2")).toEqual(["q1", "a1", "q2"]);
  });

  it("of a linked answer are those of the answer it is linked to", async () => {
    rows.push({ id: "other1", role: ASSISTANT, createdAt: at(9), linkedToMessageId: "a1" });
    rows.push({ id: "other2", role: ERROR, createdAt: at(10), linkedToMessageId: "a2" });
    expect(await context("other1")).toEqual(["q1"]);
    expect(await context("other2")).toEqual(["q1", "a1", "q2"]);
    expect(await context("other2", true)).toEqual(["q1", "a1", "q2"]);
  });

  it("still leave out what the last answer had not seen", async () => {
    rows[1].metadata = { contextMessages: [] };
    expect(await context("a2")).toEqual(["a1", "q2"]);
  });

  it("of a new question are the last answer and what it had seen", async () => {
    rows.push({ id: "q3", role: USER, createdAt: at(5) });
    expect(await context("q3")).toEqual(["q1", "a1", "q2", "a2"]);
    rows.push({ id: "q4", role: USER, createdAt: at(6) }); // q3 got no answer
    expect(await context("q4")).toEqual(["q1", "a1", "q2", "a2"]);
  });
});
