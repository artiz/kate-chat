import fs from "fs";
import path from "path";
import { config as loadEnv } from "dotenv";
import { DEFAULT_CHAT_PROMPT } from "./config/ai/prompts";
import { ApiProvider, CredentialSourceType } from "./types/api";
import { DB_TYPE } from "./config/env";
import { notEmpty } from "./utils/assert";

// Default migrations location depends on the runtime layout: <repo>/db-migrations two levels up
// in dev/local builds, but next to the compiled output (/app/db-migrations) in the Docker image.
// Extension follows the runtime: .ts under ts-node, compiled .js otherwise.
function defaultMigrationsPath(): string {
  const ext = __filename.endsWith(".ts") ? "ts" : "js";
  const root =
    [path.join(__dirname, "../../db-migrations"), path.join(__dirname, "db-migrations")].find(dir =>
      fs.existsSync(path.join(dir, DB_TYPE))
    ) || path.join(__dirname, "../../db-migrations");
  return path.join(root, `${DB_TYPE}/*-*.${ext}`);
}

const ALL_API_PROVIDERS: ApiProvider[] = [
  ApiProvider.AWS_BEDROCK,
  ApiProvider.OPEN_AI,
  ApiProvider.YANDEX_AI,
  ApiProvider.CUSTOM_REST_API,
];

// "microsoft_teams" is disabled for now, as I does not with personal Microsoft account
//  and testing with test tenant is inconvenient.
const ENABLED_MCP_SERVICES = "gmail";

export interface InitialCustomModel {
  name: string;
  modelId: string;
  modelName: string;
  description?: string;
  apiProvider?: ApiProvider;
  protocol?: string;
  type?: "CHAT" | "EMBEDDING";
  baseUrl?: string;
  apiKeyEnv?: string;
}

export interface SystemMCPConfig {
  service: string;
  clientIdEnv?: string;
  clientSecretEnv?: string;
}

export interface InitialMCPServer {
  name: string;
  url: string;
  description?: string;
  authType?: string;
  authConfig?: Record<string, string>;
  transportType?: string;
}

export enum APPLICATION_FEATURE {
  IMAGE_GENERATION = "imagesGeneration",
  VIDEO_GENERATION = "videoGeneration",
  REALTIME = "realtime",
  TRANSCRIPTION = "transcription",
  RAG = "rag",
  MCP = "mcp",
}

export interface GlobalConfigShape {
  app: {
    userAgent: string;
    maxInputJson: string;
    allowedOrigins: string[];
    defaultAdminEmails: string[];
    allowedProxyDomains: string[];
  };
  runtime: {
    port: number;
    nodeEnv: string;
    logLevel: string;
    callbackUrlBase: string;
    frontendUrl: string;
    jwtSecret: string;
    jwtResetPasswordSecret: string;
    jwtExpirationSec: number;
    sessionSecret: string;
    recaptchaSecretKey?: string;
  };
  demoMode: boolean;
  limits: {
    maxChatMessages: number;
    maxChats: number;
    maxImages: number;
    maxVideos: number;
  };
  features?: APPLICATION_FEATURE[];
  ai: {
    enabledProviders: ApiProvider[];
    defaultSystemPrompt: string;
    defaultTemperature: number;
    defaultMaxTokens: number;
    defaultTopP: number;
    contextMessagesLimit: number;
    // how long an MCP tool call waits for the user to approve it before it counts as declined
    toolApprovalTimeoutMs: number;
    charactersPerToken: number;
    defaultModelMaxInputTokens: number;
    summarizingOutputTokens: number;
    summarizingTemperature: number;
    ragQueryChunksLimit: number;
    ragLoadFullPages: boolean;
    reasoningMinTokenBudget: number;
    reasoningMaxTokenBudget: number;
    enabledMcp: string[];
  };
  oauth: {
    google: {
      enabled: boolean;
      clientId: string;
      clientSecret: string;
    };
    github: {
      enabled: boolean;
      clientId: string;
      clientSecret: string;
      organization?: string;
    };

    microsoft: {
      enabled: boolean;
      clientId: string;
      clientSecret: string;
      tenantId: string;
    };
    refreshBeforeExpirationSec: number;
  };
  db: {
    type: string;
    url?: string;
    host?: string;
    port?: number;
    username?: string;
    password?: string;
    name?: string;
    ssl?: boolean;
    migrationsPath: string;
    logging: boolean;
  };
  redis: {
    url?: string;
    chatMessageExpirationSec: number;
    channelChatMessage: string;
    channelChatError: string;
    channelDocumentStatus: string;
    channelToolApproval: string;
  };
  s3: {
    endpoint?: string;
    region?: string;
    accessKeyId?: string;
    secretAccessKey?: string;
    filesBucketName?: string;
    filesDriveCacheSizeMb?: number;
    filesDriveCachePath?: string;
    profile?: string;
    credentialsSource?: CredentialSourceType;
  };
  bedrock: {
    endpoint?: string;
    profile?: string;
    region?: string;
    accessKeyId?: string;
    secretAccessKey?: string;
    credentialsSource?: CredentialSourceType;
    ignoredModels: string[];
  };
  openai: {
    apiKey?: string;
    adminApiKey?: string;
    apiUrl?: string;
    credentialsSource?: CredentialSourceType;
    ignoredModels: string[];
  };
  yandex: {
    openApiUrl: string;
    realtimeApiUrl: string;
    fmApiUrl: string;
    fmApiKey?: string;
    fmApiFolder?: string;
    searchApiUrl: string;
    searchApiKey?: string;
    searchApiFolder?: string;
    /**
     * Ask Search API for "smart snippets": every document comes back with an `info_context`
     * excerpt (~500 tokens, with citations) prepared for the search query, so the web search
     * tool does not have to download and strip the pages itself.
     * Billed on top of the search itself and limited to the Russian index, hence opt-in.
     */
    searchSmartSnippets: boolean;
    credentialsSource?: CredentialSourceType;
    ignoredModels: string[];
  };
  sqs: {
    endpoint?: string;
    region?: string;
    accessKeyId?: string;
    secretAccessKey?: string;
    documentsQueue?: string;
    documentsQueueMaxMessagesCount: number;
    indexDocumentsQueue?: string;
    requestsQueue?: string;
    requestsQueueMaxMessagesCount: number;
    requestsQueueDelayMs: number;
    requestsQueueExpirationMs: number;
    requestsRetryInitialDelayMs: number;
    requestsRetrySubsequentDelayMs: number;
    requestsExpirationSec: number;
    requestsQueueWaitTimeSec: number;
    requestsQueueVisibilityTimeoutSec: number;
  };
  smtp: {
    enabled: boolean;
    host?: string;
    port?: number;
    secure?: boolean;
    user?: string;
    password?: string;
    from?: string;
  };
  initial?: {
    models?: InitialCustomModel[];
    mcpServers?: InitialMCPServer[];
  };
}

function mergeDeep<T>(target: T, source: Partial<T>): T {
  if (!source) return target;
  const output: any = Array.isArray(target)
    ? [...(Array.isArray(source) ? (source as any[]) : (target as any[]))]
    : { ...target };
  Object.entries(source as Record<string, unknown>).forEach(([key, value]) => {
    if (value === undefined) return;
    const targetValue = (output as any)[key];
    if (
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      targetValue &&
      typeof targetValue === "object" &&
      !Array.isArray(targetValue)
    ) {
      (output as any)[key] = mergeDeep(targetValue, value as any);
    } else {
      (output as any)[key] = value;
    }
  });
  return output as T;
}

export class GlobalConfig {
  private static instance: GlobalConfig;
  private readonly cfg: GlobalConfigShape;

  private constructor() {
    loadEnv();

    const defaults = this.buildDefaults();
    const customization = this.loadCustomization();
    this.cfg = mergeDeep(defaults, customization);
  }

  static getInstance(): GlobalConfig {
    if (!this.instance) {
      this.instance = new GlobalConfig();
    }
    return this.instance;
  }

  static get config(): GlobalConfigShape {
    return this.getInstance().cfg;
  }

  get config(): GlobalConfigShape {
    return this.cfg;
  }

  private parseBoolean(value: string | undefined, defaultValue: boolean = false): boolean {
    if (value === undefined) return defaultValue;
    return ["1", "true", "y", "yes"].includes(value.toLowerCase());
  }

  private buildDefaults(): GlobalConfigShape {
    const demoMode = this.parseBoolean(process.env.DEMO_MODE);

    return {
      runtime: {
        port: +(process.env.PORT || 4000) | 0,
        nodeEnv: process.env.NODE_ENV || "development",
        logLevel: process.env.LOG_LEVEL || "info",
        callbackUrlBase: process.env.CALLBACK_URL_BASE || "http://localhost:4000",
        frontendUrl: process.env.FRONTEND_URL || "http://localhost:3000",
        jwtSecret: process.env.JWT_SECRET || "jwt-secret",
        jwtResetPasswordSecret: process.env.JWT_RESET_PASSWORD_SECRET || "jwt-reset-password-secret",
        jwtExpirationSec: +(process.env.JWT_EXPIRATION_SEC || 7200) | 0,
        sessionSecret: process.env.SESSION_SECRET || "session-secret",
        recaptchaSecretKey: process.env.RECAPTCHA_SECRET_KEY,
      },
      app: {
        defaultAdminEmails:
          process.env.DEFAULT_ADMIN_EMAILS?.split(",")
            .map(email => email.trim())
            .filter(Boolean) || [],
        userAgent: process.env.APP_USER_AGENT || "KateChat/1.0 (+https://katechat.tech/)",
        maxInputJson: process.env.MAX_INPUT_JSON || "50mb",
        allowedOrigins: (process.env.ALLOWED_ORIGINS || "http://localhost:3000,http://localhost:4000")
          .split(",")
          .map(o => o.trim()),
        allowedProxyDomains: (process.env.ALLOWED_PROXY_DOMAINS || "go.dev,goplay.space").split(",").map(d => d.trim()),
      },
      demoMode,
      limits: {
        maxChatMessages: +(process.env.DEMO_MAX_CHAT_MESSAGES || 25) | 0,
        maxChats: demoMode ? +(process.env.DEMO_MAX_CHATS || 10) | 0 : +(process.env.DEMO_MAX_CHATS || -1) | 0,
        maxImages: demoMode ? +(process.env.DEMO_MAX_IMAGES || 5) | 0 : +(process.env.DEMO_MAX_IMAGES || -1) | 0,
        maxVideos: demoMode ? +(process.env.DEMO_MAX_VIDEOS || 2) | 0 : +(process.env.DEMO_MAX_VIDEOS || -1) | 0,
      },
      features: [
        // on in demo mode as well: every user gets limits.maxImages generated images (messages.service)
        (demoMode ? this.parseBoolean(process.env.FEATURE_ENABLE_IMAGE_GEN, true) : true)
          ? APPLICATION_FEATURE.IMAGE_GENERATION
          : undefined,
        (demoMode ? this.parseBoolean(process.env.FEATURE_ENABLE_VIDEO_GEN) : true)
          ? APPLICATION_FEATURE.VIDEO_GENERATION
          : undefined,
        !!(process.env.SQS_DOCUMENTS_QUEUE && process.env.SQS_INDEX_DOCUMENTS_QUEUE)
          ? APPLICATION_FEATURE.RAG
          : undefined,
        APPLICATION_FEATURE.MCP,
      ].filter(notEmpty),
      ai: {
        enabledProviders:
          process.env.ENABLED_API_PROVIDERS === "*"
            ? ALL_API_PROVIDERS
            : (
                (process.env.ENABLED_API_PROVIDERS || ALL_API_PROVIDERS.join(","))
                  .split(",")
                  .map(p => p.trim().toUpperCase()) as ApiProvider[]
              ).filter(p => ALL_API_PROVIDERS.includes(p)),
        defaultSystemPrompt: DEFAULT_CHAT_PROMPT,
        defaultTemperature: 0.7,
        defaultMaxTokens: 2048,
        defaultTopP: 0.9,
        contextMessagesLimit: +(process.env.AI_CONTEXT_MESSAGES_LIMIT || 100) | 0,
        toolApprovalTimeoutMs: +(process.env.AI_TOOL_APPROVAL_TIMEOUT_SEC || 900) * 1000,
        charactersPerToken: 3.5,
        defaultModelMaxInputTokens: +(process.env.AI_MAX_INPUT_CONTEXT_TOKENS || 8192) | 0,
        summarizingOutputTokens: +(process.env.AI_SUMMARIZING_OUTPUT_TOKENS || 2000) | 0,
        summarizingTemperature: +(process.env.AI_SUMMARIZING_TEMPERATURE || 0.25),
        ragQueryChunksLimit: +(process.env.RAG_QUERY_CHUNKS_LIMIT || 10) | 0,
        ragLoadFullPages: this.parseBoolean(process.env.RAG_LOAD_FULL_PAGES, false),
        reasoningMinTokenBudget: Math.max(+(process.env.AI_REASONING_MIN_TOKEN_BUDGET || 1024) | 0, 1024),
        reasoningMaxTokenBudget: +(process.env.AI_REASONING_MAX_TOKEN_BUDGET || 16_000) | 0,
        enabledMcp: (process.env.ENABLED_MCP_SERVICES || ENABLED_MCP_SERVICES).split(",").map(s => s.trim()) || [],
      },
      oauth: {
        google: {
          enabled: !!process.env.GOOGLE_OAUTH_CLIENT_ID && !!process.env.GOOGLE_OAUTH_CLIENT_SECRET,
          clientId: process.env.GOOGLE_OAUTH_CLIENT_ID || "",
          clientSecret: process.env.GOOGLE_OAUTH_CLIENT_SECRET || "",
        },
        github: {
          enabled: !!process.env.GITHUB_OAUTH_CLIENT_ID && !!process.env.GITHUB_OAUTH_CLIENT_SECRET,
          clientId: process.env.GITHUB_OAUTH_CLIENT_ID || "",
          clientSecret: process.env.GITHUB_OAUTH_CLIENT_SECRET || "",
          organization: process.env.GITHUB_OAUTH_ORGANIZATION || process.env.GITHUB_OAUTH_ORG,
        },
        microsoft: {
          enabled: !!process.env.MICROSOFT_OAUTH_CLIENT_ID && !!process.env.MICROSOFT_OAUTH_CLIENT_SECRET,
          clientId: process.env.MICROSOFT_OAUTH_CLIENT_ID || "",
          clientSecret: process.env.MICROSOFT_OAUTH_CLIENT_SECRET || "",
          tenantId: process.env.MICROSOFT_OAUTH_TENANT_ID || "common",
        },
        refreshBeforeExpirationSec: +(process.env.OAUTH_REFRESH_BEFORE_EXPIRATION_SEC || 600) | 0, // 10 minutes
      },
      db: {
        type: DB_TYPE,
        url: process.env.DB_URL,
        host: process.env.DB_HOST,
        port: process.env.DB_PORT ? +process.env.DB_PORT : undefined,
        username: process.env.DB_USERNAME,
        password: process.env.DB_PASSWORD,
        name: process.env.DB_NAME || "katechat.sqlite",
        ssl: this.parseBoolean(process.env.DB_SSL),
        migrationsPath: process.env.DB_MIGRATIONS_PATH || defaultMigrationsPath(),
        logging: !!process.env.DB_LOGGING,
      },
      redis: {
        url: process.env.REDIS_URL || "redis://localhost:6379",
        chatMessageExpirationSec: +(process.env.REDIS_CHAT_MESSAGE_EXPIRATION_SEC || 300) | 0,
        channelChatMessage: process.env.CHAT_MESSAGES_CHANNEL || "chat:messages",
        channelChatError: process.env.CHAT_ERRORS_CHANNEL || "chat:errors",
        channelDocumentStatus: process.env.DOCUMENT_STATUS_CHANNEL || "document:status",
        channelToolApproval: process.env.TOOL_APPROVALS_CHANNEL || "chat:tool-approvals",
      },
      s3: {
        endpoint: process.env.S3_ENDPOINT,
        region: process.env.S3_REGION,
        accessKeyId: process.env.S3_ACCESS_KEY_ID,
        secretAccessKey: process.env.S3_SECRET_ACCESS_KEY,
        filesBucketName: process.env.S3_FILES_BUCKET_NAME,
        filesDriveCacheSizeMb: +(process.env.S3_FILES_DRIVE_CACHE_SIZE_MB || 2048) | 0, // AWS Fargate provides 20 GB of free ephemeral storage
        filesDriveCachePath: process.env.S3_FILES_DRIVE_CACHE_PATH || "/tmp/katechat-s3-cache",
        profile: process.env.S3_AWS_PROFILE,
        credentialsSource:
          process.env.S3_FILES_BUCKET_NAME &&
          (process.env.S3_AWS_PROFILE || (process.env.S3_ACCESS_KEY_ID && process.env.S3_SECRET_ACCESS_KEY))
            ? "ENVIRONMENT"
            : undefined,
      },
      bedrock: {
        endpoint: process.env.AWS_BEDROCK_ENDPOINT,
        profile: process.env.AWS_BEDROCK_PROFILE,
        region: process.env.AWS_BEDROCK_REGION || process.env.AWS_REGION,
        accessKeyId: process.env.AWS_BEDROCK_ACCESS_KEY_ID,
        secretAccessKey: process.env.AWS_BEDROCK_SECRET_ACCESS_KEY,
        credentialsSource:
          process.env.AWS_BEDROCK_PROFILE || process.env.AWS_BEDROCK_SECRET_ACCESS_KEY ? "ENVIRONMENT" : undefined,
        ignoredModels: (process.env.AWS_BEDROCK_IGNORED_MODELS || "")
          .split(",")
          .map(m => m.trim())
          .filter(Boolean),
      },
      openai: {
        apiKey: process.env.OPENAI_API_KEY,
        adminApiKey: process.env.OPENAI_API_ADMIN_KEY,
        apiUrl: process.env.OPENAI_API_URL,
        credentialsSource: process.env.OPENAI_API_KEY ? "ENVIRONMENT" : undefined,
        ignoredModels: (process.env.OPENAI_IGNORED_MODELS || "")
          .split(",")
          .map(m => m.trim())
          .filter(Boolean),
      },
      yandex: {
        openApiUrl: process.env.YANDEX_OPENAI_API_URL || "https://ai.api.cloud.yandex.net/v1",
        // OpenAI-compatible Realtime API (WebSocket) endpoint for speech-realtime models,
        // same /v1 surface as openApiUrl (https://ai.api.cloud.yandex.net/v1 -> /v1/realtime)
        realtimeApiUrl: process.env.YANDEX_REALTIME_API_URL || "wss://ai.api.cloud.yandex.net/v1/realtime",
        fmApiUrl: process.env.YANDEX_FM_API_URL || "https://llm.api.cloud.yandex.net",
        fmApiKey: process.env.YANDEX_FM_API_KEY,
        fmApiFolder: process.env.YANDEX_FM_API_FOLDER,
        searchApiUrl: process.env.YANDEX_SEARCH_API_URL || "https://searchapi.api.cloud.yandex.net/v2/web/search",
        searchApiKey: process.env.YANDEX_SEARCH_API_KEY || process.env.YANDEX_FM_API_KEY,
        searchApiFolder: process.env.YANDEX_SEARCH_API_FOLDER || process.env.YANDEX_FM_API_FOLDER,
        searchSmartSnippets: process.env.YANDEX_SEARCH_SMART_SNIPPETS === "true",
        credentialsSource:
          process.env.YANDEX_FM_API_KEY && process.env.YANDEX_FM_API_FOLDER ? "ENVIRONMENT" : undefined,
        ignoredModels: (process.env.YANDEX_AI_IGNORED_MODELS || "")
          .split(",")
          .map(m => m.trim())
          .filter(Boolean),
      },
      sqs: {
        endpoint: process.env.SQS_ENDPOINT,
        region: process.env.SQS_REGION,
        accessKeyId: process.env.SQS_ACCESS_KEY_ID,
        secretAccessKey: process.env.SQS_SECRET_ACCESS_KEY,
        documentsQueue: process.env.SQS_DOCUMENTS_QUEUE,
        documentsQueueMaxMessagesCount: Math.min(10, +(process.env.SQS_DOCUMENTS_QUEUE_MAX_MESSAGES_COUNT || 10)),
        indexDocumentsQueue: process.env.SQS_INDEX_DOCUMENTS_QUEUE,
        requestsQueue: process.env.SQS_REQUESTS_QUEUE,
        requestsQueueMaxMessagesCount: Math.min(10, +(process.env.SQS_REQUESTS_QUEUE_MAX_MESSAGES_COUNT || 10)),
        requestsQueueDelayMs: +(process.env.SQS_REQUESTS_QUEUE_DELAY_MS || 15000),
        requestsQueueExpirationMs: +(process.env.SQS_REQUESTS_QUEUE_EXPIRATION_MS || 120000),
        requestsRetryInitialDelayMs: +(process.env.SQS_REQUESTS_INITIAL_DELAY_MS || 500),
        requestsRetrySubsequentDelayMs: +(process.env.SQS_REQUESTS_SUBSEQUENT_DELAY_MS || 3000),
        requestsExpirationSec: +(process.env.SQS_REQUESTS_EXPIRATION_SEC || 1800),
        requestsQueueWaitTimeSec: +(process.env.SQS_REQUESTS_QUEUE_WAIT_TIME_SEC || 10),
        requestsQueueVisibilityTimeoutSec: +(process.env.SQS_REQUESTS_QUEUE_VISIBILITY_TIMEOUT_SEC || 10),
      },
      smtp: process.env.SMTP_HOST
        ? {
            enabled: true,
            host: process.env.SMTP_HOST,
            port: +(process.env.SMTP_PORT || 587) | 0,
            secure: this.parseBoolean(process.env.SMTP_SECURE, false),
            user: process.env.SMTP_USER,
            password: process.env.SMTP_PASSWORD,
            from: process.env.SMTP_FROM || `no-reply@katechat.tech`,
          }
        : { enabled: false },
      initial: {
        models: [],
        mcpServers: [],
      },
    };
  }

  private loadCustomization(): Partial<GlobalConfigShape> {
    const locations = [
      path.resolve(process.cwd(), "customization.json"),
      path.resolve(process.cwd(), "..", "customization.json"),
    ];

    for (const location of locations) {
      if (fs.existsSync(location)) {
        try {
          const raw = fs.readFileSync(location, "utf-8");
          return JSON.parse(raw);
        } catch (error) {
          console.warn(`Failed to load customization from ${location}:`, error);
        }
      }
    }

    return {};
  }
}

export const globalConfig = GlobalConfig.config;

export const getFrontendOrigin = (): string => {
  try {
    const url = new URL(globalConfig.runtime.frontendUrl);
    return url.origin;
  } catch {
    return globalConfig.runtime.frontendUrl;
  }
};

export function getProviderCredentialsSource(provider: ApiProvider) {
  switch (provider) {
    case ApiProvider.AWS_BEDROCK:
      return globalConfig.bedrock.credentialsSource;
    case ApiProvider.OPEN_AI:
      return globalConfig.openai.credentialsSource;
    case ApiProvider.YANDEX_AI:
      return globalConfig.yandex.credentialsSource;
    case ApiProvider.CUSTOM_REST_API:
      return "DATABASE";
    default:
      return undefined;
  }
}
