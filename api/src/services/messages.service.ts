import { In, IsNull, LessThan, MoreThanOrEqual, Not, Repository } from "typeorm";
import type { WebSocket } from "ws";
import { IncomingMessage } from "http";
import { Message } from "../entities/Message";
import { ChatFile, ChatFileType } from "../entities/ChatFile";
import { AIService } from "./ai/ai.service";
import { getImageFeatures, saveImageFromBase64 as saveImageFromBase64Util } from "@/utils/image";
import { saveAudioFromBase64 } from "@/utils/audio";
import { saveFileFromBase64 } from "@/utils/file";
import { Chat, DocumentChunk, MCPServer, Model, User } from "@/entities";
import { AddChatMessageInput, CreateMessageInput, ImageInput, MessageContext } from "@/types/graphql/inputs";
import {
  ChatResponseStatus,
  CompleteChatRequest,
  CreateMessageRequest,
  MessageMetadata,
  ModelMessageContent,
  ModelMessageContentAudio,
  ModelMessageContentFile,
  ModelMessageContentImage,
  ModelResponse,
  ToolApproval,
  ToolApprovalRequest,
  ToolApprovalStatus,
} from "@/types/ai.types";
import { MessageRole, MessageType, ModelFeature, ModelType, ResponseStatus, ToolType } from "@/types/api";
import { notEmpty, ok } from "@/utils/assert";
import { getErrorMessage } from "@/utils/errors";
import { createLogger } from "@/utils/logger";
import { SkillChatFile, skillRestartPrompt, withSkills } from "@/services/skills.service";
import {
  SKILL_TOOL_NAME,
  SKILL_TOOL_RESULT_SUMMARY,
  skillOfCall,
  unloadedSkillBlock,
} from "@/services/ai/tools/skills.tool";
import { extractOfficeText, officeKind } from "@/utils/office";
import { isAdmin } from "@/utils/jwt";
import { getRepository } from "@/config/database";
import { formatDateCeil, formatDateFloor } from "@/utils/db";

import { COMMAND_CONTINUE_REQUEST, SubscriptionsService } from "./messaging";
import type { ToolApprovalEvent } from "./messaging/subscriptions.service";
import type { RequestQueuePayload, RequestsSqsService } from "./messaging/requests-sqs.service";
import { ConnectionParams } from "@/middleware/auth.middleware";
import { S3Service } from "./data";
import { DeleteMessageResponse } from "@/types/graphql/responses";
import { EmbeddingsService } from "./ai/embeddings.service";
import { PROMPT_CHAT_TITLE, RAG_REQUEST } from "@/config/ai/prompts";
import { APPLICATION_FEATURE, globalConfig } from "@/global-config";
import { ChatSettings } from "@/entities/Chat";
import { IMAGE_GENERATION_PLACEHOLDER } from "@/config/ai/templates";
import { pick } from "lodash";
import { QueueLockService } from "./common/queue-lock.service";
import { RagResponse } from "./ai/tools/rag";
import { McpServersService } from "./mcp.service";

const aiConfig = globalConfig.ai;

const logger = createLogger(__filename);

const MIN_STREAMING_UPDATE_MS = 50; // Minimum interval between streaming updates
// while a tool call waits for the user, the queued continuation of the request must not take it over
const APPROVAL_LOCK_REFRESH_MS = 30_000;

const approvalKey = (messageId: string, callId: string) => `${messageId}:${callId}`;

/** The question, cut to 25 characters, as a chat title when no model names the chat. */
const defaultChatTitle = (question: string): string =>
  question.substring(0, 25) + (question.length > 25 ? "..." : "") || "New Chat";

export class MessagesService {
  private static clients: WeakMap<WebSocket, string> = new WeakMap<WebSocket, string>();

  private messageRepository: Repository<Message>;
  private chatRepository: Repository<Chat>;
  private chatFileRepository: Repository<ChatFile>;
  private modelRepository: Repository<Model>;
  private mcpService: McpServersService;

  private subscriptionsService: SubscriptionsService;
  private aiService: AIService;
  private embeddingsService: EmbeddingsService;
  private requestsSqsService: RequestsSqsService;
  private cancelledMessages: Set<string> = new Set<string>();
  // tool calls of answers this instance runs that wait for the user, by message and call id
  private pendingApprovals = new Map<string, (status: ToolApprovalStatus) => void>();
  private requestsLock: QueueLockService<string, string>;

  constructor(subscriptionsService: SubscriptionsService, requestsSqsService: RequestsSqsService) {
    this.subscriptionsService = subscriptionsService;
    this.requestsSqsService = requestsSqsService;
    this.aiService = new AIService();
    this.embeddingsService = new EmbeddingsService();
    this.messageRepository = getRepository(Message);
    this.chatRepository = getRepository(Chat);
    this.chatFileRepository = getRepository(ChatFile);
    this.modelRepository = getRepository(Model);
    this.mcpService = new McpServersService();
    this.requestsLock = new QueueLockService<string, string>("requests", globalConfig.sqs.requestsQueueExpirationMs); // slightly longer than SQS delay

    subscriptionsService.on(globalConfig.redis.channelChatMessage, this.handleMessageEvent.bind(this));
    subscriptionsService.on(globalConfig.redis.channelToolApproval, this.handleToolApprovalEvent.bind(this));
    requestsSqsService.subscribe(COMMAND_CONTINUE_REQUEST, this.handleQueuedRequestMessage.bind(this));
  }

  public connectClient(socket: WebSocket, request: IncomingMessage, chatId: string) {
    const clientIp = request.headers["x-forwarded-for"] || request.socket.remoteAddress;
    logger.trace({ chatId, clientIp }, "Client connected");

    MessagesService.clients.set(socket, chatId);
    setTimeout(() => {
      SubscriptionsService.pubSub.publish(globalConfig.redis.channelChatMessage, {
        chatId,
        data: { type: MessageType.SYSTEM },
      });
    }, 300);
  }

  public async reloadChatFileMetadata(chatFileId: string, user: User): Promise<ChatFile> {
    const chatFile = await this.chatFileRepository.findOne({
      where: { id: chatFileId },
      relations: { chat: { user: true }, message: true },
    });

    if (!chatFile || !chatFile.fileName) throw new Error("ChatFile not found");
    if (chatFile.chat.user?.id !== user.id && !isAdmin(user.toToken())) throw new Error("Access denied");

    const s3Service = new S3Service(user.toToken());
    const buffer = await s3Service.getFileContent(chatFile.fileName);
    const features = await getImageFeatures(buffer);

    chatFile.predominantColor ||= features.predominantColor;
    chatFile.exif ||= features.exif;
    chatFile.mime ||= features.mime;

    const updated = await this.chatFileRepository.save(chatFile);
    if (updated.message && updated.message.jsonContent) {
      const msg = updated.message;
      ok(msg.jsonContent);

      // update mime in jsonContent of the message if it's an image message
      msg.jsonContent = msg.jsonContent.map((content: ModelMessageContent) => {
        if (content.contentType === "image" && content.fileName === chatFile.fileName) {
          return {
            ...content,
            mimeType: chatFile.mime || content.mimeType,
          };
        } else {
          return content;
        }
      });

      await this.messageRepository.save(msg);
    }

    return updated;
  }

  public disconnectClient(socket: WebSocket) {
    const chatId = MessagesService.clients.get(socket);
    if (chatId) {
      MessagesService.clients.delete(socket);
    }
  }

  public publishGraphQL(routingKey: string, payload: unknown) {
    SubscriptionsService.pubSub.publish(routingKey, payload);
  }

  public subscribeGraphQL(routingKey: string, dynamicId: unknown): AsyncIterable<unknown> {
    return {
      [Symbol.asyncIterator]: () => SubscriptionsService.pubSub.asyncIterator(routingKey),
    };
  }

  protected async handleMessageEvent(data: { message: Message; streaming: boolean }) {
    const { message } = data;

    if (message?.status === ResponseStatus.CANCELLED) {
      this.cancelledMessages.add(message.id);
      this.declinePendingApprovals(message.id);
    }
  }

  protected handleToolApprovalEvent({ messageId, callId, status }: ToolApprovalEvent) {
    this.pendingApprovals.get(approvalKey(messageId, callId))?.(status);
  }

  /** A stopped answer runs none of the tool calls that wait for the user */
  protected declinePendingApprovals(messageId: string) {
    [...this.pendingApprovals.entries()]
      .filter(([key]) => key.startsWith(`${messageId}:`))
      .forEach(([, finish]) => finish("denied"));
  }

  /**
   * Shows a tool call of the answer to the user and waits until they approve or deny it, the answer is
   * stopped, or the wait times out. Resolves to whether the call may run.
   */
  protected async waitForToolApproval(chat: Chat, message: Message, call: ToolApprovalRequest): Promise<boolean> {
    const approvals = (): ToolApproval[] => message.metadata?.toolApprovals || [];
    message.metadata = {
      ...message.metadata,
      toolApprovals: [
        ...approvals().filter(approval => approval.callId !== call.callId),
        {
          callId: call.callId,
          serverId: call.serverId,
          serverName: call.serverName,
          toolName: call.toolName,
          args: JSON.stringify(call.args ?? {}),
          status: "pending",
        },
      ],
    };
    message.status = ResponseStatus.TOOL_APPROVAL;
    message.statusInfo = `${call.serverName}: ${call.toolName}`;
    await this.saveAndPublish(chat, message, true);

    const key = approvalKey(message.id, call.callId);
    const requestId = message.metadata?.requestId;
    const status = await new Promise<ToolApprovalStatus>(resolve => {
      const finish = (status: ToolApprovalStatus) => {
        clearTimeout(timeout);
        clearInterval(keepLock);
        this.pendingApprovals.delete(key);
        resolve(status);
      };
      const timeout = setTimeout(() => finish("expired"), aiConfig.toolApprovalTimeoutMs);
      const keepLock = setInterval(() => {
        if (requestId) {
          this.requestsLock.putLock(requestId, process.pid.toString()).catch(error => logger.warn(error));
        }
      }, APPROVAL_LOCK_REFRESH_MS);

      this.pendingApprovals.set(key, finish);
      if (this.cancelledMessages.has(message.id)) finish("denied");
    });

    logger.info({ messageId: message.id, tool: call.toolName, server: call.serverName, status }, "Tool call approval");
    const approval = approvals().find(approval => approval.callId === call.callId);
    if (approval) approval.status = status;
    const waiting = approvals().some(approval => approval.status === "pending");
    message.status = waiting ? ResponseStatus.TOOL_APPROVAL : ResponseStatus.MCP_CALL;
    message.statusInfo = waiting ? message.statusInfo : call.toolName;
    await this.saveAndPublish(chat, message, true);

    return status === "approved";
  }

  /** The user's answer to a tool call that waits for approval; the answer then goes on */
  public async answerToolApproval(messageId: string, callId: string, approved: boolean, user: User): Promise<Message> {
    const message = await this.messageRepository.findOne({ where: { id: messageId }, relations: { chat: true } });
    if (!message || message.userId !== user.id) throw new Error("Message not found");

    const approval = message.metadata?.toolApprovals?.find(approval => approval.callId === callId);
    if (!approval) throw new Error("This tool call does not wait for approval");
    // answered already, in another tab, or timed out
    if (approval.status !== "pending") return message;

    approval.status = approved ? "approved" : "denied";
    const saved = await this.messageRepository.save(message);
    await this.subscriptionsService.publishToolApproval({ messageId, callId, status: approval.status });
    return saved;
  }

  protected async handleQueuedRequestMessage(
    payload: RequestQueuePayload,
    user: User,
    cleanupMessage: () => Promise<void>,
    expired?: boolean
  ) {
    const { input, modelId, message, connection, requestId, lastSequenceNumber } = payload;
    if (!requestId) {
      logger.error(`Missing requestId in Requests SQS message payload, messageId: ${message.id}`);
      return;
    }

    const chat = await this.chatRepository.findOne({ where: { id: message.chatId, user: { id: user.id } } });
    if (!chat) {
      logger.warn(`Chat not found for Requests SQS message, chatId: ${message.chatId}`);
      return;
    }

    const assistantMessage = await this.messageRepository.findOne({ where: { id: message.id } });
    if (!assistantMessage) {
      logger.warn(`Message not found for Requests SQS message, messageId: ${message.id}`);
      return;
    }

    if (
      assistantMessage.status &&
      [ResponseStatus.COMPLETED, ResponseStatus.CANCELLED, ResponseStatus.ERROR].includes(assistantMessage.status)
    ) {
      await cleanupMessage();
      return;
    }

    if (expired) {
      assistantMessage.status = ResponseStatus.ERROR;
      assistantMessage.statusInfo = "Request expired";
      assistantMessage.content = "Request expired before processing";
      return void (await this.saveAndPublish(chat, assistantMessage));
    }

    const lock = await this.requestsLock.checkLock(requestId);
    if (lock) {
      return;
    }

    logger.debug({ requestId, messageId: message.id }, "Processing delayed request");

    const model = await this.modelRepository.findOne({
      where: {
        modelId,
        user: { id: user.id }, // Ensure the model belongs to the user
      },
    });
    this.checkModelFeatures(model, user);
    await this.checkGeneratedImagesLimit(model, chat, user);

    const request: CreateMessageRequest = this.formatMessageRequest(modelId, input.content, chat, user, {
      mcpTokens: input.mcpTokens,
    });
    // very important to avoid inifinite loops in case of continue_request
    request.requestId = requestId;
    request.lastSequenceNumber = lastSequenceNumber;

    // run in background without awaiting to allow faster processing of next messages in the queue
    this.requestsLock
      .putLock(requestId, process.pid.toString())
      .then(() => this.getContextMessages(chat.id, assistantMessage))
      .then(messages =>
        this.publishAssistantMessage(request, connection, user, model, chat, messages, assistantMessage, requestId)
      )
      .then(cleanupMessage)
      .catch(error => {
        logger.error(
          {
            error,
            stack: error.stack,
            messageId: message.id,
            requestId,
            ...pick(input, ["modelId", "settings"]),
          },
          `Error processing Requests SQS message for requestId ${requestId}`
        );
      })
      .then(() => this.requestsLock.releaseLock(requestId));
  }

  public async createMessage(input: CreateMessageInput, connection: ConnectionParams, user: User): Promise<Message> {
    const { chatId, documentIds } = input;
    if (!chatId) throw new Error("Chat ID is required");
    const chat = await this.chatRepository.findOne({
      where: { id: chatId },
    });
    if (!chat) throw new Error("Chat not found");

    const modelId = chat.modelId || user.settings?.defaultModelId;
    if (!modelId) throw new Error("Model must be defined for the chat or user");

    await this.checkMessagesLimit(chatId, user);

    const model = await this.modelRepository.findOne({
      where: {
        modelId,
        user: { id: user.id }, // Ensure the model belongs to the user
      },
    });
    this.checkModelFeatures(model, user);
    await this.checkGeneratedImagesLimit(model, chat, user);

    const request: CreateMessageRequest = this.formatMessageRequest(modelId, input.content, chat, user, {
      mcpTokens: input.mcpTokens,
    });

    let assistantMessage = this.messageRepository.create({
      content: "",
      role: MessageRole.ASSISTANT,
      modelId: model.modelId, // real model used
      modelName: model.name,
      chatId,
      user,
      chat,
    });

    if (documentIds && documentIds.length > 0) {
      if (!user.isFeatureEnabled(APPLICATION_FEATURE.RAG)) {
        throw new Error("RAG module is not enabled");
      }

      const userMessage = await this.publishUserMessage(input, user, chat, model, { documentIds });

      const ragMessage = await this.messageRepository.save(assistantMessage);
      await this.publishRagMessage(
        {
          ...request,
          documentIds,
        },
        connection,
        model,
        chat,
        userMessage,
        ragMessage
      );

      return userMessage;
    }

    // Save user message
    const userMessage = await this.publishUserMessage(input, user, chat, model);
    // Get previous messages for context
    const inputMessages = await this.getContextMessages(chatId, userMessage);
    inputMessages.push(userMessage);

    // Generate AI response
    assistantMessage = await this.messageRepository.save(assistantMessage);
    await this.publishAssistantMessage(request, connection, user, model, chat, inputMessages, assistantMessage);
    return userMessage;
  }

  /**
   * Persist a message to chat history WITHOUT invoking the model —
   * used for realtime voice session transcripts.
   */
  public async addChatMessage(input: AddChatMessageInput, user: User): Promise<Message> {
    const { chatId, content } = input;
    const role = input.role as MessageRole;
    if (!chatId) throw new Error("Chat ID is required");
    if (!content?.trim()) throw new Error("Message content is required");
    if (role !== MessageRole.USER && role !== MessageRole.ASSISTANT) {
      throw new Error("Only user and assistant messages can be added");
    }

    const chat = await this.chatRepository.findOne({ where: { id: chatId }, relations: { user: true } });
    if (!chat) throw new Error("Chat not found");
    if (chat.user && chat.user.id !== user.id) throw new Error("Unauthorized access to this chat");

    await this.checkMessagesLimit(chatId, user);

    const modelId = chat.modelId || user.settings?.defaultModelId;
    const model = modelId
      ? await this.modelRepository.findOne({ where: { modelId, user: { id: user.id } } })
      : undefined;

    const message = await this.messageRepository.save(
      this.messageRepository.create({
        content: content.trim(),
        role,
        modelId: model?.modelId,
        modelName: role === MessageRole.ASSISTANT ? model?.name : undefined,
        chatId,
        user,
        chat,
      })
    );

    chat.isPristine = false;
    if (!chat.title && role === MessageRole.USER) {
      chat.title = content.trim().substring(0, 25) + (content.trim().length > 25 ? "..." : "");
    }
    await this.chatRepository.save(chat);

    await this.subscriptionsService.publishChatMessage(chat, message);
    return message;
  }

  public async switchMessageModel(
    messageId: string,
    modelId: string,
    connection: ConnectionParams,
    user: User,
    messageContext?: MessageContext
  ): Promise<Message> {
    // Find the original message
    let originalMessage = await this.messageRepository.findOne({
      where: { id: messageId },
      relations: { chat: { user: true }, user: true },
    });

    if (!originalMessage) throw new Error("Message not found");
    if (!originalMessage.chat) throw new Error("Chat not found for this message");
    if (originalMessage.role === MessageRole.USER) throw new Error("User messages cannot be switched");
    // Verify the message belongs to the current user's chat
    if (originalMessage.chat.user?.id !== user.id) throw new Error("Unauthorized access to this message");

    const chat = originalMessage.chat;

    // Find the new model
    const model = await this.modelRepository.findOne({
      where: {
        modelId,
        user: { id: user.id },
      },
    });
    this.checkModelFeatures(model, user);
    await this.checkGeneratedImagesLimit(model, chat, user);

    const chatId = chat.id;
    const contextMessages = await this.getContextMessages(chatId, originalMessage);
    const files = await this.chatFileRepository.find({ where: { messageId: originalMessage.id } });
    await this.removeFiles(files, user, chat);

    const userMessage = contextMessages.findLast(msg => msg.role === MessageRole.USER);
    const { documentIds } = (userMessage ? userMessage.metadata : originalMessage.metadata) || {};

    // reset original message to be re-processed
    originalMessage.role = MessageRole.ASSISTANT;
    originalMessage.content = ""; // Clear content to indicate it's being regenerated
    originalMessage.jsonContent = undefined;
    originalMessage.modelId = model.modelId; // Update to the new model
    originalMessage.modelName = model.name; // Update model name
    originalMessage.metadata = {};
    originalMessage = await this.messageRepository.save(originalMessage);

    // Publish message to Queue
    await this.subscriptionsService.publishChatMessage(chat, originalMessage, true);

    const request: CreateMessageRequest = this.formatMessageRequest(model.modelId, "", chat, user, messageContext);

    if (documentIds && documentIds.length > 0) {
      if (!userMessage) throw new Error("Original user message not found in context");
      await this.publishRagMessage(
        {
          ...request,
          content: userMessage.content,
          documentIds,
          modelId: userMessage.modelId || model.modelId,
        },
        connection,
        model,
        chat,
        userMessage,
        originalMessage
      );
      return originalMessage;
    }

    // Call publishAssistantMessage to generate new response
    await this.publishAssistantMessage(request, connection, user, model, chat, contextMessages, originalMessage);

    return originalMessage;
  }

  public async editMessage(
    messageId: string,
    newContent: string,
    connection: ConnectionParams,
    user: User,
    messageContext?: MessageContext
  ): Promise<Message> {
    // Find the original message
    let originalMessage = await this.messageRepository.findOne({
      where: { id: messageId },
      relations: { chat: { user: true }, user: true },
    });

    if (!originalMessage) throw new Error("Message not found");
    if (!originalMessage.chat) throw new Error("Chat not found for this message");

    const chat = originalMessage.chat;
    const chatId = originalMessage.chatId;
    ok(chatId);
    ok(originalMessage.createdAt);

    // If attempting to reset context on an assistant message, find and edit the last user message instead
    let modelId = chat.modelId || user.settings?.defaultModelId;
    if (originalMessage.role === MessageRole.ASSISTANT) {
      modelId ||= originalMessage.modelId;
      const lastUserMessage = await this.messageRepository.findOne({
        where: {
          chatId: originalMessage.chatId,
          role: MessageRole.USER,
          createdAt: LessThan(formatDateFloor(originalMessage.createdAt)),
        },
        order: { createdAt: "DESC" },
        relations: { chat: { user: true }, user: true },
      });

      if (!lastUserMessage) throw new Error("No user message found to reset context from");
      originalMessage = lastUserMessage;
      newContent = lastUserMessage.content; // keep original content if resetting context
    }

    if (originalMessage.role !== MessageRole.USER) throw new Error("Only user messages can be edited");
    // Verify the message belongs to the current user's chat
    if (originalMessage.user?.id !== user.id) throw new Error("Unauthorized access to this message");
    ok(originalMessage.createdAt);

    // Delete all messages after this one in the chat
    let query = this.messageRepository
      .createQueryBuilder("message")
      .where("message.chatId = :chatId", { chatId })
      .andWhere("message.id <> :id", { id: originalMessage.id })
      .andWhere("message.createdAt >= :createdAt", { createdAt: formatDateFloor(originalMessage.createdAt) })
      .orderBy("message.createdAt", "ASC");

    const messagesToDelete = await query.getMany();

    let assistantMessage: Message | undefined = messagesToDelete.find(m => m.role === MessageRole.ASSISTANT);
    const { documentIds } = (assistantMessage ? assistantMessage.metadata : originalMessage.metadata) || {};

    // Remove any files from following messages before deleting them
    const deletedFiles: ChatFile[] = [];
    if (messagesToDelete.length > 0) {
      const msgIds = messagesToDelete.map(m => m.id);
      const files = await this.chatFileRepository.find({ where: { messageId: In(msgIds) } });
      deletedFiles.push(...files);

      await this.messageRepository.remove(
        messagesToDelete.filter(m => !assistantMessage || m.id !== assistantMessage.id)
      );
    }

    // Remove image files if any
    if (deletedFiles.length > 0) {
      await this.removeFiles(deletedFiles, user, chat);
    }

    // Update the original message with new content
    originalMessage.content = newContent.trim();
    originalMessage.jsonContent = undefined; // Clear jsonContent to regenerate it
    originalMessage = await this.messageRepository.save(originalMessage);
    await this.subscriptionsService.publishChatMessage(chat, originalMessage, true);

    // Find the model for the chat
    const model = await this.modelRepository.findOne({
      where: {
        modelId,
        user: { id: user.id },
      },
    });

    this.checkModelFeatures(model, user);
    await this.checkGeneratedImagesLimit(model, chat, user);

    // Get context messages (up to the edited message, excluding it)
    const contextMessages = await this.getContextMessages(chatId, originalMessage, messageContext?.resetContextLimit);

    // Create new assistant message
    if (assistantMessage) {
      assistantMessage.status = undefined;
      assistantMessage.statusInfo = undefined;

      // leave previosly generated content
      if (model.type !== ModelType.IMAGE_GENERATION) {
        assistantMessage.content = "";
      } else {
        assistantMessage.status = ResponseStatus.CONTENT_GENERATION;
      }

      assistantMessage.jsonContent = undefined;
      assistantMessage.metadata = undefined;
      assistantMessage.modelId = model.modelId;
      assistantMessage.modelName = model.name;
    } else {
      assistantMessage = await this.messageRepository.save(
        this.messageRepository.create({
          content: "",
          role: MessageRole.ASSISTANT,
          modelId: model.modelId,
          modelName: model.name,
          chatId,
          chat,
        })
      );
    }

    await this.subscriptionsService.publishChatMessage(chat, assistantMessage, true);

    await this.messageRepository.save(assistantMessage).catch(err => {
      this.subscriptionsService.publishChatError(chat.id, getErrorMessage(err));
      throw err;
    });

    const request: CreateMessageRequest = this.formatMessageRequest(
      model.modelId,
      originalMessage.content,
      chat,
      user,
      messageContext
    );

    // Add the edited user message to context
    contextMessages.push(originalMessage);

    if (documentIds && documentIds.length > 0) {
      await this.publishRagMessage(
        {
          ...request,
          content: originalMessage.content,
          documentIds,
          modelId: originalMessage.modelId || model.modelId,
        },
        connection,
        model,
        chat,
        originalMessage,
        assistantMessage
      );
    } else {
      // Re/generate assistant response
      await this.publishAssistantMessage(request, connection, user, model, chat, contextMessages, assistantMessage);
    }

    return originalMessage;
  }

  public async callOtherModel(
    messageId: string,
    modelId: string,
    connection: ConnectionParams,
    user: User,
    messageContext?: MessageContext
  ): Promise<Message> {
    // Find the original message
    const originalMessage = await this.messageRepository.findOne({
      where: { id: messageId },
      relations: { chat: { user: true }, user: true },
    });

    if (!originalMessage) throw new Error("Message not found");
    if (!originalMessage.chat) throw new Error("Chat not found for this message");
    if (originalMessage.role === MessageRole.USER) throw new Error("User messages cannot be used for calling others");

    await this.checkMessagesLimit(originalMessage.chat.id, user);

    const chat = originalMessage.chat;
    const chatId = originalMessage.chatId || originalMessage.chat.id;

    // Get valid models for the user
    const model = await this.modelRepository.findOne({
      where: {
        modelId,
        user: { id: user.id }, // Ensure the model belongs to the user
      },
    });
    this.checkModelFeatures(model, user);
    await this.checkGeneratedImagesLimit(model, chat, user);

    // Get previous messages for context (up to the original message)
    const contextMessages = await this.getContextMessages(chatId, originalMessage);

    let linkedMessage = await this.messageRepository
      .save({
        content: "",
        role: MessageRole.ASSISTANT,
        modelId: model.modelId,
        modelName: model.name,
        chatId: chat.id,
        linkedToMessageId: originalMessage.id, // Link to the original message
        user,
        chat,
      })
      .catch(err => {
        this.subscriptionsService.publishChatError(chat.id, getErrorMessage(err));
        throw err;
      });

    const request: CreateMessageRequest = this.formatMessageRequest(
      model.modelId,
      originalMessage.content,
      chat,
      user,
      messageContext
    );

    await this.publishAssistantMessage(request, connection, user, model, chat, contextMessages, linkedMessage);
    return linkedMessage;
  }

  /**
   * Delete message from chat
   * @param connection Connection parameters
   * @param id Message ID to delete
   * @param deleteFollowing Whether to delete following messages
   * @param user User requesting the deletion
   * @returns Array of deleted message IDs
   */
  public async deleteMessage(
    connection: ConnectionParams,
    id: string,
    deleteFollowing: boolean = false,
    user: User
  ): Promise<DeleteMessageResponse> {
    const message = await this.messageRepository.findOne({
      where: { id },
      relations: { chat: true },
    });

    if (!message) throw new Error("Message not found");
    if (!message.chat) throw new Error("Chat not found for this message");

    const chatId = message.chatId;
    const chat = message.chat;

    // Process this message's images
    const originalFiles = await this.chatFileRepository.find({ where: { messageId: message.id } });
    const deletedFiles: ChatFile[] = originalFiles || [];

    // If deleteFollowing is true, find and delete all messages after this one
    ok(message.createdAt);
    const messagesToDelete = (
      deleteFollowing
        ? await this.messageRepository.find({
            where: {
              chatId,
              createdAt: MoreThanOrEqual(formatDateFloor(message.createdAt)),
              id: Not(id), // Exclude the original message itself
              linkedToMessageId: IsNull(), // Only main messages, not linked ones
            },
            order: { createdAt: "ASC" },
          })
        : [
            message.role === MessageRole.USER
              ? // If the message is from the user, find the one next system or error message
                await this.messageRepository.findOne({
                  where: {
                    chatId,
                    createdAt: MoreThanOrEqual(formatDateFloor(message.createdAt)),
                    role: In([MessageRole.SYSTEM, MessageRole.ERROR]),
                  },
                  order: { createdAt: "ASC" },
                })
              : null,
          ]
    ).filter(notEmpty);

    const result: DeleteMessageResponse = {
      messages: [
        {
          id: message.id,
          linkedToMessageId: message.linkedToMessageId,
        },
      ],
    }; // Start with the original message ID

    if (messagesToDelete.length) {
      // Process each message to find image files
      const msgIds = messagesToDelete.map(m => m.id);
      const followingFiles = await this.chatFileRepository.find({ where: { messageId: In(msgIds) } });
      deletedFiles.push(...followingFiles);

      result.messages.push(...messagesToDelete.map(msg => ({ id: msg.id })));
      await this.messageRepository.remove(messagesToDelete);
    }

    // Delete the original message
    await this.messageRepository.remove(message);

    // Remove image files from disk and update chat.files
    if (deletedFiles.length > 0) {
      await this.removeFiles(deletedFiles, user, chat);
    }

    return result; // Return all deleted message IDs including the original
  }

  public saveImageFromBase64(
    s3Service: S3Service,
    content: string,
    opts: { chatId: string; messageId: string; id: string }
  ): Promise<{ fileName: string; contentType: string; buffer: Buffer }> {
    return saveImageFromBase64Util(s3Service, content, opts);
  }

  protected async publishUserMessage(
    input: CreateMessageInput,
    user: User,
    chat: Chat,
    model: Model,
    metadata?: MessageMetadata
  ): Promise<Message> {
    const { images, audio, files } = input;
    let { content = "" } = input;

    let userMessage = await this.messageRepository
      .save({
        content,
        role: MessageRole.USER,
        modelId: model.modelId, // real model used
        modelName: model.name,
        chatId: chat.id,
        user,
        chat,
        metadata,
      })
      .catch(err => {
        this.subscriptionsService.publishChatError(chat.id, getErrorMessage(err));
        throw err;
      });

    let jsonContent: ModelMessageContent[] | undefined = undefined;

    // If there's an image, handle it
    if (images?.length) {
      const s3Service = new S3Service(user.toToken());
      jsonContent = [];

      if (content) {
        jsonContent.push({ content, contentType: "text" });
        content += "\n\n"; // Separate text and images
      }

      for (let index = 0; index < images.length; ++index) {
        const image = images[index];
        const { fileName, buffer } = await this.saveImageFromBase64(s3Service, image.bytesBase64, {
          chatId: chat.id,
          messageId: userMessage.id,
          id: `${Date.now()}-${index}`,
        });

        const { predominantColor, exif, width, height, mime } = await getImageFeatures(buffer);

        await this.chatFileRepository.save({
          chatId: chat.id,
          messageId: userMessage.id,
          type: ChatFileType.IMAGE,
          uploadFile: image.fileName,
          mime: mime || image.mimeType,
          fileName,
          predominantColor,
          exif,
        });

        jsonContent.push({
          contentType: "image",
          fileName,
          mimeType: image.mimeType,
          width: image.width || width,
          height: image.height || height,
        });

        // For display purposes, append image markdown to the content
        content += ` ![Uploaded Image](${S3Service.getFileUrl(fileName)})`;
      }
    }

    // Inline chat-context files (PDF/text) attached to the message
    if (files?.length) {
      const s3Service = new S3Service(user.toToken());
      if (!jsonContent) {
        jsonContent = content ? [{ content, contentType: "text" }] : [];
      }

      for (let index = 0; index < files.length; ++index) {
        const file = files[index];
        const { fileName, contentType, buffer } = await saveFileFromBase64(s3Service, file.bytesBase64, {
          chatId: chat.id,
          messageId: userMessage.id,
          id: `${Date.now()}-file-${index}`,
        });

        await this.chatFileRepository.save({
          chatId: chat.id,
          messageId: userMessage.id,
          type: ChatFileType.INLINE_DOCUMENT,
          uploadFile: file.fileName,
          mime: contentType,
          fileName,
        });

        const office = officeKind(contentType);
        if (office) {
          // Office documents reach the model as their text: providers take few of these formats
          // (Bedrock no pptx, OpenAI none), and text works with any model
          let text: string;
          try {
            text = extractOfficeText(office, buffer) || "(no text)";
          } catch (error) {
            logger.warn(error, `Could not read ${file.fileName} as ${office}`);
            text = "(the file could not be read)";
          }
          jsonContent.push({
            contentType: "text",
            content: `File "${file.fileName}" (${office}, as text; the file itself is ${S3Service.getFileUrl(fileName)}):\n\n${text}`,
          });
        } else {
          jsonContent.push({
            contentType: "file",
            fileName,
            mimeType: contentType,
            uploadFileName: file.fileName,
            size: file.size,
          } satisfies ModelMessageContentFile);
        }

        // For display purposes, append a file link to the content
        content += `${content ? "\n\n" : ""}[${file.fileName}](${S3Service.getFileUrl(fileName)})`;
      }
    }

    // Voice recording attached to the message
    if (audio?.bytesBase64) {
      const s3Service = new S3Service(user.toToken());
      if (!jsonContent) {
        jsonContent = content ? [{ content, contentType: "text" }] : [];
      }

      const { fileName, contentType } = await saveAudioFromBase64(s3Service, audio.bytesBase64, {
        chatId: chat.id,
        messageId: userMessage.id,
        id: `${Date.now()}-voice`,
      });

      await this.chatFileRepository.save({
        chatId: chat.id,
        messageId: userMessage.id,
        type: ChatFileType.AUDIO,
        uploadFile: audio.fileName,
        mime: contentType,
        fileName,
      });

      jsonContent.push({
        contentType: "audio",
        fileName,
        mimeType: contentType,
        lengthSec: audio.durationSec,
      } satisfies ModelMessageContentAudio);

      content += `${content ? "\n\n" : ""}[Voice message](${S3Service.getFileUrl(fileName)})`;
    }

    // update message content
    userMessage.jsonContent = jsonContent;
    userMessage.content = content;
    userMessage = await this.messageRepository.save(userMessage).catch(err => {
      this.subscriptionsService.publishChatError(chat.id, getErrorMessage(err));
      throw err;
    });

    // Publish message to Queue
    await this.subscriptionsService.publishChatMessage(chat, userMessage);

    return userMessage;
  }

  /** Save a message and notify the client. */
  protected async saveAndPublish(chat: Chat, message: Message, inProgress: boolean = false): Promise<Message> {
    const savedMessage = await this.messageRepository.save(message);
    await this.subscriptionsService.publishChatMessage(chat, savedMessage, inProgress);
    return savedMessage;
  }

  /**
   * Name the chat from the first Q&A and take it out of the pristine state once it holds an answer.
   * Without a model able to name it (a non-chat model answered and the user has no default chat
   * model) the chat keeps its title, or takes the question as one, so it still leaves the pristine
   * state: a pristine chat is hidden from the chat list and reused as the next "new chat".
   */
  protected async ensureChatTitle(
    chat: Chat,
    titleModel: Model | null | undefined,
    connection: ConnectionParams,
    question: string,
    answer: string
  ): Promise<void> {
    if (!chat.title || chat.isPristine) {
      if (titleModel) {
        chat.title = await this.suggestChatTitle(titleModel, connection, question, answer);
      } else if (!chat.title) {
        chat.title = defaultChatTitle(question);
      }
      chat.isPristine = false;
      await this.chatRepository.save(chat);
    }
  }

  /** Apply a ModelResponse to a message (saves images to S3 or sets text content). */
  protected async processModelResponse(
    message: Message,
    response: ModelResponse,
    s3Service: S3Service,
    chat: Chat
  ): Promise<void> {
    message.content = response.content?.trim() || "";

    if (response.images?.length) {
      const images: ModelMessageContentImage[] = [];

      for (const file of response.images) {
        const { fileName, contentType, buffer } = await saveImageFromBase64Util(s3Service, file, {
          chatId: chat.id,
          messageId: message.id,
          id: `${Date.now()}-${images.length}`,
        });

        const { predominantColor, exif, mime } = await getImageFeatures(buffer);

        await this.chatFileRepository.save({
          chatId: chat.id,
          messageId: message.id,
          type: ChatFileType.IMAGE,
          fileName,
          predominantColor,
          exif,
          mime: mime || contentType,
        });

        images.push({ contentType: "image", fileName, mimeType: mime || contentType });
      }

      if (!message.jsonContent) message.jsonContent = [];

      message.jsonContent.push(...images);
      message.content +=
        "\n\n" + images.map(img => `![Generated Image](${S3Service.getFileUrl(img.fileName)})`).join("   ");
    }

    if (response.audios?.length) {
      const audios: ModelMessageContentAudio[] = [];

      for (const file of response.audios) {
        const { fileName, contentType } = await saveAudioFromBase64(s3Service, file, {
          chatId: chat.id,
          messageId: message.id,
          id: `${Date.now()}-${audios.length}`,
        });

        await this.chatFileRepository.save({
          chatId: chat.id,
          messageId: message.id,
          type: ChatFileType.AUDIO,
          fileName,
          mime: contentType,
        });

        audios.push({ contentType: "audio", fileName, mimeType: contentType });
      }

      if (!message.jsonContent) {
        // keep the transcript as a text part so the context replay preserves it
        message.jsonContent = message.content ? [{ contentType: "text", content: message.content }] : [];
      }

      message.jsonContent.push(...audios);
      message.content +=
        "\n\n" + audios.map(audio => `[Voice response](${S3Service.getFileUrl(audio.fileName)})`).join("   ");
    }

    if (!message.content) {
      message.content = "_No response_";
    }
  }

  private isLongRunningRequest(model: Model): boolean {
    return (
      model.type === ModelType.IMAGE_GENERATION ||
      model.type === ModelType.VIDEO_GENERATION ||
      Boolean(model.tools?.some(tool => tool === ToolType.MCP || tool === ToolType.IMAGE_GENERATION))
    );
  }

  protected async publishAssistantMessage(
    input: CreateMessageRequest,
    connection: ConnectionParams,
    user: User,
    model: Model,
    chat: Chat,
    inputMessages: Message[],
    assistantMessage: Message,
    requestId?: string
  ): Promise<void> {
    // The web search tool orders Russian-index smart snippets by the language of the request.
    // The UI sends it as a header; fall back to the saved setting for requests made without one,
    // such as the ones resumed from the queue. Every model call of a chat message lands here.
    connection = { ...connection, userLanguage: connection.userLanguage || user.settings?.language };

    const chatSettings: ChatSettings = {
      temperature: user.settings?.defaultTemperature ?? aiConfig.defaultTemperature,
      maxTokens: user.settings?.defaultMaxTokens ?? aiConfig.defaultMaxTokens,
      topP: user.settings?.defaultTopP ?? aiConfig.defaultTopP,
      imagesCount: user.settings?.defaultImagesCount ?? 1,
      systemPrompt: user.settings?.defaultSystemPrompt || aiConfig.defaultSystemPrompt,
      ...chat.settings,
    };

    if (!model?.features?.includes(ModelFeature.REASONING)) {
      chatSettings.thinking = undefined;
      chatSettings.thinkingBudget = undefined;
    }

    if (!model?.features?.includes(ModelFeature.CACHE_RETENTION)) {
      chatSettings.cacheRetention = undefined;
    }

    // Skills are always available to chat models, which pick them themselves (see withSkills); a
    // skill program may read the chat's latest files (images, documents, generated files)
    const loadChatFiles = async (): Promise<SkillChatFile[]> =>
      (
        await this.chatFileRepository.find({
          where: {
            chatId: chat.id,
            type: In([ChatFileType.IMAGE, ChatFileType.INLINE_DOCUMENT, ChatFileType.GENERATED]),
          },
          order: { createdAt: "DESC" },
          take: 30,
        })
      )
        .reverse()
        .flatMap(file =>
          file.fileName
            ? [
                {
                  fileName: file.fileName,
                  uploadFile: file.uploadFile,
                  type:
                    file.type === ChatFileType.IMAGE
                      ? ("image" as const)
                      : file.type === ChatFileType.GENERATED
                        ? ("generated" as const)
                        : ("document" as const),
                },
              ]
            : []
        );
    const withSkillsApplied =
      model.type === ModelType.CHAT
        ? await withSkills(chatSettings, {
            // every provider offers MCP through function calling, so a model with MCP calls tools
            toolCalls: !!model.tools?.includes(ToolType.MCP),
            loadChatFiles,
            loadOutline: async file => {
              const bytes = await new S3Service(user.toToken()).getFileContent(file.fileName);
              return extractOfficeText("pptx", bytes).slice(0, 20_000);
            },
          })
        : { settings: chatSettings };

    const request: CompleteChatRequest = {
      ...input,
      requestId,
      modelType: model.type,
      modelFeatures: model.features || [],
      imageInput: model.imageInput,
      cacheId: chat.id,
      apiProvider: model.apiProvider,
      settings: withSkillsApplied.settings,
      skills: withSkillsApplied.skills,
      // skills are no longer chosen per chat; older chats may still list them
      tools: chat.tools?.filter(tool => tool.type !== ToolType.SKILL),
      mcpTokens: input.mcpTokens,
    };

    const mcpTools = chat.tools
      ?.filter(tool => tool.type === ToolType.MCP)
      ?.map(tool => tool.id)
      ?.filter(notEmpty);
    if (mcpTools?.length) {
      const mcpServers = await this.mcpService.findByIds(mcpTools, user.id);

      // verify that MCP has loaded tools
      for (const server of mcpServers) {
        if (!server.tools || server.tools.length === 0) {
          const token = input.mcpTokens?.find(t => t.serverId === server.id)?.accessToken;
          await this.mcpService.fetchAndStoreTools(server, token);
        }
      }

      request.mcpServers = mcpServers;
    }

    const s3Service = new S3Service(user.toToken());

    const completeRequest = async (message: Message, data?: ModelResponse): Promise<boolean> => {
      ok(message);

      // A non-chat model cannot name the chat, so the user's default chat model is asked instead.
      // It is only a default and may be unset, and an undefined in a where condition is an error
      // TypeORM raises rather than a filter it drops.
      const defaultModelId = user.settings?.defaultModelId;
      const titleModel =
        model.type !== ModelType.CHAT
          ? defaultModelId
            ? await this.modelRepository.findOne({
                where: { user: { id: user.id }, modelId: defaultModelId, type: ModelType.CHAT },
              })
            : undefined
          : model;
      await this.ensureChatTitle(chat, titleModel, connection, input.content, message.content || "");

      const stopped = this.cancelledMessages.has(message.id);

      if (stopped) {
        message.status = ResponseStatus.CANCELLED;
        message.statusInfo = "";
      } else if (message?.metadata?.requestId && !data?.completed) {
        // If the message has a requestId in metadata, it means it's waiting for a long-running request to be enqueued or completed
        message.status = ResponseStatus.CONTENT_GENERATION;
        message.statusInfo = "";
      } else {
        message.status = ResponseStatus.COMPLETED;
        message.statusInfo = "";
      }

      await this.saveAndPublish(chat, message, Boolean(message?.metadata?.requestId && !data?.completed));

      if (stopped) this.cancelledMessages.delete(message.id);
      return stopped;
    };

    // show progress immediately to avoid client timeouts and indicate that the request is being processed
    await this.subscriptionsService.publishChatMessage(chat, assistantMessage, true);

    if (!model.streaming) {
      // sync call
      try {
        const aiResponse = await this.aiService.completeChat(connection, request, inputMessages, s3Service, model);

        await this.processModelResponse(assistantMessage, aiResponse, s3Service, chat);
        await completeRequest(assistantMessage);
        await this.chatRepository.save(chat);
      } catch (error: unknown) {
        logger.error(error, "Error generating AI response");
        assistantMessage.content = getErrorMessage(error);
        assistantMessage.role = MessageRole.ERROR;

        await completeRequest(assistantMessage).catch(err => {
          this.subscriptionsService.publishChatError(chat.id, getErrorMessage(err));
          logger.error(err, "Error sending AI response");
        });
      }

      return;
    }

    let content = "";
    let lastPublish: number = 0;

    // Skills the model loaded with use_skill in this answer. A block for any other skill means it
    // skipped the instructions (weak models do) and writes from memory, under the chat's Max Tokens:
    // the answer is then stopped and started again once, with the instructions and no limit.
    const loadedSkills = new Set<string>();
    let skillRestart: string | undefined;
    let skillRestarted = false;

    const handleStreamError = (error: unknown) => {
      logger.error(error, "Error streaming AI response");
      const content = getErrorMessage(error);
      return completeRequest(
        {
          ...assistantMessage,
          content,
          role: MessageRole.ERROR,
        },
        {
          content,
          completed: true,
        }
      ).catch(err => logger.error(err, "Error sending AI response"));
    };

    const restartWithSkill = async (id: string) => {
      skillRestarted = true;
      const { prompt, loaded } = await skillRestartPrompt(id, request.skills!, await loadChatFiles());
      loaded.forEach(skill => loadedSkills.add(skill));
      logger.info({ chatId: chat.id, messageId: assistantMessage.id, skill: id }, "Restarting answer with skill");

      content = "";
      assistantMessage.content = "";
      assistantMessage.status = ResponseStatus.STARTED;
      assistantMessage.metadata = {
        ...assistantMessage.metadata,
        // shown in the message details like a use_skill call
        toolCalls: [
          ...(assistantMessage.metadata?.toolCalls || []),
          ...loaded.map(skill => ({
            name: SKILL_TOOL_NAME,
            callId: `restart-${skill}`,
            args: JSON.stringify({ skill }),
          })),
        ],
      };
      await this.subscriptionsService.publishChatMessage(chat, assistantMessage, true);

      const retry: CompleteChatRequest = {
        ...request,
        settings: {
          ...request.settings,
          systemPrompt: [request.settings?.systemPrompt, prompt].filter(Boolean).join("\n\n"),
          maxTokens: undefined,
        },
        outputUnlimited: true,
      };
      this.aiService
        .streamChatCompletion(connection, retry, inputMessages, model, handleStreaming, s3Service)
        .catch(handleStreamError);
    };

    const handleStreaming = async (
      data: ModelResponse & { error?: Error; status?: ChatResponseStatus },
      completed?: boolean,
      forceFlush?: boolean
    ): Promise<boolean | undefined> => {
      const { content: token = "", error, metadata = {}, status } = data;
      const messageId = assistantMessage.id;

      if (completed) {
        if (skillRestart && !error) {
          const id = skillRestart;
          skillRestart = undefined;
          await restartWithSkill(id);
          return false;
        }

        if (error) {
          logger.error(error, "Error in streaming AI response");
          const content = getErrorMessage(error);
          return completeRequest(
            {
              ...assistantMessage,
              content,
              role: MessageRole.ERROR,
            },
            {
              ...data,
              completed: true,
            }
          );
        }

        if (metadata) {
          assistantMessage.metadata = assistantMessage.metadata
            ? { ...assistantMessage.metadata, ...metadata }
            : metadata;
        }

        if (this.requestsSqsService.isConfigured() && metadata.requestId && this.isLongRunningRequest(model)) {
          // For long-running image/video generation, enqueue via SQS
          await this.requestsSqsService.enqueueRequest(
            {
              input,
              modelId: model.modelId,
              message: assistantMessage,
              connection,
              userToken: user.toToken(),
              requestId: metadata.requestId,
            },
            request.requestId
              ? globalConfig.sqs.requestsRetrySubsequentDelayMs
              : globalConfig.sqs.requestsRetryInitialDelayMs
          );
        } else {
          await this.processModelResponse(assistantMessage, data, s3Service, chat);
        }

        return completeRequest(assistantMessage, data);
      }

      if (this.cancelledMessages.has(messageId) || skillRestart) {
        return true;
      }

      // image edit: keep placeholders until the final image arrives
      if (status?.status === ResponseStatus.CONTENT_GENERATION) {
        content = token || assistantMessage.content || IMAGE_GENERATION_PLACEHOLDER;
      } else {
        content += token;
        if (!skillRestarted && request.skills && token.includes("\n")) {
          skillRestart = unloadedSkillBlock(content, request.skills, loadedSkills);
          if (skillRestart) return true; // stop this answer; it starts again when the stream completes
        }
      }

      if (status?.userMessageTokens) {
        const userMessage = inputMessages.findLast(m => m.role === MessageRole.USER);
        if (userMessage) {
          userMessage.metadata = {
            ...userMessage.metadata,
            tokensCount: status.userMessageTokens,
          };
          await this.messageRepository.save(userMessage);
        }
      }

      const now = new Date();

      if (forceFlush || now.getTime() - lastPublish > MIN_STREAMING_UPDATE_MS) {
        if (status?.requestId) {
          await this.requestsLock.putLock(status.requestId, process.pid.toString());
        }

        lastPublish = now.getTime();
        assistantMessage.content = content;
        assistantMessage.status = status?.status || ResponseStatus.STARTED;
        assistantMessage.statusInfo = this.getStatusInformation(status);
        assistantMessage.updatedAt = now;
        assistantMessage.metadata = {
          ...assistantMessage.metadata,
          ...metadata,
        };

        if (status?.tools || status?.toolCalls) {
          if (status.tools) {
            const existingToolsIds = new Set(assistantMessage.metadata.tools?.map(tool => tool.callId) || []);
            assistantMessage.metadata.tools = [
              ...(assistantMessage.metadata.tools || []),
              ...status.tools
                .filter(tool => !existingToolsIds.has(tool.callId))
                // the instructions use_skill returned are long and can be loaded again
                .map(tool =>
                  tool.name === SKILL_TOOL_NAME
                    ? {
                        ...tool,
                        content: SKILL_TOOL_RESULT_SUMMARY(
                          // Bedrock reports the calls before their results
                          skillOfCall(
                            [...(status.toolCalls || []), ...(assistantMessage.metadata?.toolCalls || [])],
                            tool.callId
                          )
                        ),
                      }
                    : tool
                ),
            ];
          }

          if (status.toolCalls) {
            status.toolCalls
              .filter(call => call.name === SKILL_TOOL_NAME)
              .forEach(call => loadedSkills.add(skillOfCall([call], call.callId)));
            const existingCalls = new Set(assistantMessage.metadata.toolCalls?.map(call => call.callId) || []);
            assistantMessage.metadata.toolCalls = [
              ...(assistantMessage.metadata.toolCalls || []),
              ...status.toolCalls.filter(call => !existingCalls.has(call.callId)),
            ];
          }

          await this.messageRepository.save(assistantMessage);
        } else if (status?.status === ResponseStatus.STARTED && status.requestId) {
          assistantMessage.metadata.requestId = status.requestId;
          assistantMessage.metadata.lastSequenceNumber = status.sequenceNumber;
          logger.debug(
            {
              requestId: status.requestId,
              sequenceNumber: status.sequenceNumber,
              isLongRunning: this.isLongRunningRequest(model),
              queue: status.queue,
            },
            "Streaming request processing started"
          );

          await this.messageRepository.save(assistantMessage);

          if (status.queue && this.requestsSqsService.isConfigured() && this.isLongRunningRequest(model)) {
            // For long-running image/video generation, enqueue via SQS
            await this.requestsSqsService.enqueueRequest(
              {
                input,
                modelId: model.modelId,
                message: assistantMessage,
                connection,
                userToken: user.toToken(),
                requestId: status.requestId,
                lastSequenceNumber: status.sequenceNumber,
              },
              globalConfig.sqs.requestsQueueDelayMs // longer delay to avoid too many retries
            );
          }
        }

        await this.subscriptionsService.publishChatMessage(chat, assistantMessage, true);
      }
    };

    request.requestPolling = this.requestsSqsService.isConfigured();
    // a user who turned approvals off lets such calls run without asking
    request.approveToolCall =
      user.settings?.mcpToolApprovals === false
        ? async () => true
        : call => this.waitForToolApproval(chat, assistantMessage, call);

    this.aiService
      .streamChatCompletion(connection, request, inputMessages, model, handleStreaming, s3Service)
      .catch(handleStreamError);
  }

  protected getStatusInformation(status: ChatResponseStatus | undefined): string | undefined {
    if (!status) return;

    switch (status.status) {
      case ResponseStatus.WEB_SEARCH:
      case ResponseStatus.TOOL_CALL:
      case ResponseStatus.OUTPUT_ITEM:
        return status.detail || (status.sequenceNumber == null ? "" : `Step #${status.sequenceNumber}`);
      case ResponseStatus.REASONING:
      default:
        return status.detail || undefined;
    }
  }

  protected async publishRagMessage(
    input: CreateMessageRequest,
    connection: ConnectionParams,
    model: Model,
    chat: Chat,
    inputMessage: Message,
    ragMessage: Message
  ): Promise<void> {
    let chunksLimit = aiConfig.ragQueryChunksLimit;
    let loadFullPage = aiConfig.ragLoadFullPages;
    let aiResponse: ModelResponse | undefined = undefined;
    let chunks: DocumentChunk[] = [];
    let ragRequest: string = "";

    ok(input.documentIds, "Document IDs are required for RAG messages");

    const completeRequest = async (message: Message) => {
      ok(message);
      try {
        await this.ensureChatTitle(chat, model, connection, input.content, message.content || ragRequest);
        await this.saveAndPublish(chat, message);
      } catch (err) {
        this.subscriptionsService.publishChatError(chat.id, getErrorMessage(err));
        logger.error(err, "Error sending RAG response");
      }
    };

    ragMessage.content = "";
    ragMessage.jsonContent = undefined;

    do {
      await this.subscriptionsService.publishChatMessage(
        chat,
        {
          ...ragMessage,
          status: ResponseStatus.RAG_SEARCH,
        },
        true
      );

      try {
        chunks = await this.embeddingsService.findChunks(input.documentIds, input.content, connection, {
          limit: chunksLimit,
          loadFullPage,
        });
        const { systemPrompt, userInput } = RAG_REQUEST({ chunks, question: input.content });
        ragRequest = userInput;

        logger.trace(
          {
            question: input.content,
            documents: input.documentIds,
            chunks: chunks.map(chunk => ({
              id: chunk.id,
              page: chunk.page,
              content: chunk.content,
            })),
          },
          "RAG request"
        );

        const request: CompleteChatRequest = {
          ...input,
          modelType: model.type,
          apiProvider: model.apiProvider,
          modelId: model.modelId,
          modelFeatures: model.features || [],
          imageInput: model.imageInput,
          cacheId: chat.id,
          settings: input.settings || {},
        };

        ok(request.settings);

        // extend system prompt with RAG information
        request.settings.systemPrompt = systemPrompt;
        if (!model?.features?.includes(ModelFeature.REASONING)) {
          request.settings.thinking = undefined;
          request.settings.thinkingBudget = undefined;
        }

        // always sync call
        aiResponse = await this.aiService.completeChat(
          connection,
          request,
          [
            this.messageRepository.create({
              ...inputMessage,
              jsonContent: undefined,
              content: userInput, // only user input without images and so on
            }),
          ],
          undefined,
          model
        );

        break;
      } catch (error: unknown) {
        const errorMessage = getErrorMessage(error);
        if (errorMessage.match(/429\s+request too large/gi) || errorMessage.match(/failed with status code 400/gi)) {
          logger.warn(errorMessage, "RAG request too large, reducing chunks limit");
          chunksLimit = Math.floor(chunksLimit / 2);
          loadFullPage = false;
        } else {
          logger.error(error, "Error processing RAG response");
          ragMessage.content = errorMessage;
          ragMessage.role = MessageRole.ERROR;
          return await completeRequest(ragMessage);
        }
      }
    } while (chunksLimit > 1);

    ok(aiResponse);

    const chunksMap = chunks.reduce(
      (acc, chunk) => {
        acc[chunk.id] = chunk;
        return acc;
      },
      {} as Record<string, DocumentChunk>
    );

    try {
      const content = (aiResponse.content || "")
        .trim()
        .replace(/^\s*```(json)?/, "")
        .replace(/^[^\{]+/, "")
        .replace(/```$/, "")
        .replace(/\n+/g, " ")
        .trim();

      logger.trace("RAG response raw: " + content);

      let parsed = content ? (JSON.parse(content) as any) : {};
      // Some models (e.g. Yandex) return the schema structure with embedded `value` fields
      // instead of a flat object — detect and flatten that format
      if (parsed?.schema?.properties) {
        const props = parsed.schema.properties as Record<string, { value?: unknown }>;
        parsed = Object.fromEntries(Object.entries(props).map(([k, v]) => [k, v.value]));
      }
      const ragResponse = parsed as RagResponse;
      logger.debug(ragResponse, "RAG response");

      ragMessage.content = ragResponse.final_answer || "N/A";
      if (ragResponse.reasoning_summary) {
        ragMessage.content += `\n\n> ${ragResponse.reasoning_summary}`;
      }

      ragMessage.metadata = {
        ...aiResponse.metadata,
        documentIds: input.documentIds,
        analysis: ragResponse.step_by_step_analysis,
        ragResponse,
        relevantsChunks:
          ragResponse.relevant_chunks_ids
            ?.map((id: string, ndx: number) => {
              const inputChunk = chunksMap[id];
              if (!inputChunk) return null;

              return {
                id,
                relevance: ragResponse.chunks_relevance?.[ndx] || 0,
                documentId: inputChunk.id,
                documentName: inputChunk.documentName,
                page: inputChunk.page,
                pageIndex: inputChunk.pageIndex,
                content: inputChunk.content,
              };
            })
            ?.filter(notEmpty) || [],
      };

      await completeRequest(ragMessage);
      await this.chatRepository.save(chat);
    } catch (error: unknown) {
      logger.error({ error, response: aiResponse.content }, "Error processing RAG response");
      ragMessage.content = getErrorMessage(error);
      ragMessage.role = MessageRole.ERROR;
      await completeRequest(ragMessage);
    }
  }

  public suggestChatTitle = async (
    model: Model,
    connection: ConnectionParams,
    question: string,
    answer: string
  ): Promise<string> => {
    const defaultTitle = defaultChatTitle(question);
    try {
      const res = await this.aiService.completeChat(
        connection,
        {
          modelId: model.modelId,
          modelType: model.type,
          apiProvider: model.apiProvider,
          settings: {
            temperature: aiConfig.summarizingTemperature,
            maxTokens: 10,
          },
        },
        [
          this.messageRepository.create({
            id: "summary-system",
            role: MessageRole.USER,
            content: PROMPT_CHAT_TITLE({ question, answer }),
          }),
        ],
        undefined,
        model
      );

      const title = res.content?.trim()?.replace(/(^["'])|(["']$)/g, "");
      return title || defaultTitle;
    } catch (error: unknown) {
      logger.error(error, "Error suggesting chat title");
      return defaultTitle;
    }
  };

  /**
   * Stop message generation by request ID and message ID.
   */
  async stopMessageGeneration(
    requestId: string,
    messageId: string,
    connection: ConnectionParams,
    user: User
  ): Promise<void> {
    logger.debug(
      `Stopping message generation for requestId: ${requestId}, messageId: ${messageId}, userId: ${user.id}`
    );

    // First verify that the message belongs to the user
    const message = await this.messageRepository.findOne({
      where: { id: messageId },
      relations: { chat: true },
    });
    if (!message) {
      throw new Error("Message not found");
    }
    if (!message.chat) {
      throw new Error("Message chat not found");
    }
    if (message.userId !== user.id) {
      throw new Error("Access denied: Message does not belong to the user");
    }

    const model = await this.modelRepository.findOne({ where: { modelId: message.modelId } });

    if (!model) {
      throw new Error("Model not found");
    }

    // a tool call that waits for the user holds the answer here, with no provider request to stop
    this.declinePendingApprovals(messageId);

    try {
      await this.aiService.stopRequest(model, connection, requestId);
      this.cancelledMessages.add(messageId);

      message.status = ResponseStatus.CANCELLED;
      await this.subscriptionsService.publishChatMessage(
        message.chat,
        await this.messageRepository.save(message),
        false
      );
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error(error, `Failed to stop message generation for requestId: ${requestId}`);
      throw new Error(`Failed to stop message generation: ${errorMessage}`);
    }
  }

  public async removeFiles(files: ChatFile[], user: User, chat?: Chat): Promise<void> {
    if (!files || files.length === 0) return;

    let s3Service = new S3Service(user.toToken());

    // Delete from DB
    const ids = files.map(f => f.id);
    await this.chatFileRepository.delete(ids);

    // Delete the files from S3
    const fileNames = files.map(f => f.fileName).filter(notEmpty);
    if (fileNames.length > 0) {
      await s3Service.deleteFiles(fileNames).catch(error => {
        logger.error(error, `Failed to delete files: ${fileNames.join(", ")}`);
      });
    }
  }

  protected async getContextMessages(chatId: string, currentMessage?: Message, resetContextLimit?: boolean) {
    const forAnswer = !!currentMessage && currentMessage.role !== MessageRole.USER;

    // An answer of another model continues the chat from the same point as the answer it is linked to,
    // which is older: without this the context would include that answer and end with it
    if (currentMessage?.linkedToMessageId) {
      const { linkedToMessageId: id } = currentMessage;
      currentMessage = (await this.messageRepository.findOne({ where: { id } })) || currentMessage;
    }

    // Get previous messages for context (up to the original message)
    let query = this.messageRepository
      .createQueryBuilder("message")
      .where("message.chatId = :chatId", { chatId })
      .andWhere("message.linkedToMessageId IS NULL");

    if (currentMessage) {
      ok(currentMessage.createdAt);
      query = query
        .andWhere("message.createdAt <= :createdAt", { createdAt: formatDateCeil(currentMessage.createdAt) })
        .andWhere("message.id <> :id", { id: currentMessage.id });
    }

    const messages = await query.orderBy("message.createdAt", "DESC").take(aiConfig.contextMessagesLimit).getMany();
    const contextMessages = messages.reverse();

    // If resetContextLimit is true, skip the context message filtering and use all available messages
    if (resetContextLimit) {
      return contextMessages;
    }

    const lastContextMsg = contextMessages.findLast(m => m.metadata?.contextMessages);
    if (lastContextMsg) {
      const set = new Set([lastContextMsg.id].concat(lastContextMsg.metadata?.contextMessages || []));
      if (forAnswer) {
        // the question being answered is newer than the last answer, so that one does not list it
        for (let i = contextMessages.length - 1; i >= 0 && contextMessages[i].role === MessageRole.USER; i--) {
          set.add(contextMessages[i].id);
        }
      }
      return contextMessages.filter(m => set.has(m.id));
    }
    return contextMessages;
  }

  protected formatMessageRequest(
    modelId: string,
    content: string,
    chat: Chat,
    user: User,
    messageContext?: MessageContext
  ): CreateMessageRequest {
    const chatModelId = modelId || chat.modelId || user.settings?.defaultModelId;
    if (!chatModelId) throw new Error("Model ID is required");

    const chatSettings: ChatSettings = {
      temperature: user.settings?.defaultTemperature ?? aiConfig.defaultTemperature,
      maxTokens: user.settings?.defaultMaxTokens ?? aiConfig.defaultMaxTokens,
      topP: user.settings?.defaultTopP ?? aiConfig.defaultTopP,
      imagesCount: user.settings?.defaultImagesCount ?? 1,
      systemPrompt: user.settings?.defaultSystemPrompt || aiConfig.defaultSystemPrompt,
      ...chat.settings,
    };

    const request: CreateMessageRequest = {
      chatId: chat.id,
      modelId: chatModelId,
      settings: chatSettings,
      content,
      mcpTokens: messageContext?.mcpTokens,
    };

    return request;
  }

  private checkModelFeatures(model: Model | null | undefined, user?: User): asserts model is Model {
    if (!model) throw new Error("Model not found or not accessible");

    if (model.type === ModelType.IMAGE_GENERATION && !user?.isFeatureEnabled(APPLICATION_FEATURE.IMAGE_GENERATION)) {
      throw new Error("Image generation is not enabled");
    }
    if (model.type === ModelType.VIDEO_GENERATION && !user?.isFeatureEnabled(APPLICATION_FEATURE.VIDEO_GENERATION)) {
      throw new Error("Video generation is not enabled");
    }
  }

  /**
   * Demo mode caps the images a user may generate (globalConfig.limits.maxImages, -1 = no limit), with an
   * image generation model or a chat model's image generation tool alike. Generated images are the chat
   * files of assistant messages; the ones of user messages are uploads and do not count.
   */
  private async checkGeneratedImagesLimit(model: Model, chat: Chat, user: User): Promise<void> {
    const generatesImages =
      model.type === ModelType.IMAGE_GENERATION ||
      Boolean(chat.tools?.some(tool => tool.type === ToolType.IMAGE_GENERATION));
    if (!generatesImages) return;

    const limit = user.isAdmin() ? -1 : globalConfig.limits.maxImages;
    if (limit > -1) {
      const imagesCount = await this.chatFileRepository.count({
        where: { type: ChatFileType.IMAGE, chat: { userId: user.id }, message: { role: MessageRole.ASSISTANT } },
      });
      if (imagesCount >= limit) {
        throw new Error(
          `Generated images limit of ${limit} reached. Please delete some messages with generated images before creating new ones.`
        );
      }
    }
  }

  private async checkMessagesLimit(chatId: string, user: User): Promise<void> {
    const limit = user.isAdmin() ? -1 : globalConfig.limits.maxChatMessages;
    if (limit > -1) {
      const messagesCount = await this.messageRepository.count({
        where: { chat: { id: chatId }, user: { id: user.id } },
      });
      if (messagesCount >= limit) {
        throw new Error(
          `Chat messages limit of ${limit} reached. Please delete some messages before creating new ones.`
        );
      }
    }
  }
}
