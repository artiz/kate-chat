// OpenAI Configuration

// prefixes: "gpt-6" covers the whole GPT-6 family (gpt-6-luna, gpt-6.1-terra, gpt-6.1-sol, gpt-6.2-sol,
// gpt-6.2-astra and the -healthcare variants), see https://developers.openai.com/api/docs/models
export const OPENAI_MODELS_SUPPORT_RESPONSES_API = [
  "gpt-6",
  "gpt-5",
  "gpt-5-mini",
  "gpt-5-nano",
  "gpt-5-chat",
  "gpt-5-codex",
  "gpt-4.1",
  "gpt-4.1-mini",
  "gpt-4.1-nano",
  "gpt-4o",
  "gpt-4o-mini",
  "o1",
  "o3",
  "o3-mini",
  "o4-mini",
  "gpt-image-1",
];

export const OPENAI_MODELS_SUPPORT_IMAGES_INPUT = [
  "gpt-6",
  "gpt-5",
  "gpt-5-mini",
  "gpt-5-nano",
  "gpt-5-chat",
  "gpt-5-codex",
  "gpt-4.1",
  "gpt-4.1-mini",
  "gpt-4.1-nano",
  "gpt-4o",
  "gpt-4o-mini",
  "o1",
  "o3",
  "o3-mini",
  "o4-mini",
  "gpt-image",
];

export const OPENAI_MODELS_SUPPORT_REASONING = ["gpt-6", "gpt-5", "o1", "o3", "o4"];

/**
 * Models that refuse a `temperature`: every reasoning model (o-series, GPT-5, GPT-6) answers
 * "Unsupported parameter: 'temperature' is not supported with this model" on both APIs, and the
 * gpt-4o search previews reject it as well. Matched by prefix, so new snapshots are covered.
 */
export const OPENAI_MODELS_WITHOUT_TEMPERATURE = [...OPENAI_MODELS_SUPPORT_REASONING, "gpt-4o"];

export const supportsOpenAITemperature = (modelId: string): boolean =>
  !OPENAI_MODELS_WITHOUT_TEMPERATURE.some(prefix => modelId.startsWith(prefix));

/**
 * Reasoning models whose `reasoning.effort` has no `none`: the API rejects it on GPT-6.2 Astra, GPT-6.2 Sol
 * and GPT-6.1 Sol (their effort scale is low | medium | high | xhigh | max), while GPT-6.1 Terra and GPT-6 Luna
 * take `none`. No GPT-6 model knows `minimal` (a GPT-5 level), see OPENAI_MODELS_WITHOUT_MINIMAL_REASONING.
 */
export const OPENAI_MODELS_REJECT_NO_REASONING = ["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-sol"];

// reasoning models whose effort scale starts at `low`: `minimal` is rejected
export const OPENAI_MODELS_WITHOUT_MINIMAL_REASONING = ["gpt-6"];

// exact model IDs (the GPT-6 pages list code_interpreter among the Responses API tools of every model)
export const OPENAI_MODELS_SUPPORT_TOOL_CODE_INTERPRETER = [
  "gpt-6.2-astra",
  "gpt-6.2-astra-healthcare",
  "gpt-6.2-sol",
  "gpt-6.1-sol",
  "gpt-6.1-sol-healthcare",
  "gpt-6.1-terra",
  "gpt-6-luna",
  "gpt-5.2",
  "gpt-5.1",
  "gpt-4.1",
  "gpt-4o",
  "gpt-4o-mini",
];

export const OPENAI_MODELS_SUPPORT_TOOL_IMAGE_GENERATION = [
  "gpt-6",
  "gpt-4o",
  "gpt-4o-mini",
  "gpt-4.1",
  "gpt-4.1-mini",
  "gpt-4.1-nano",
  "o3",
  "gpt-5",
  "gpt-5-nano",
  "gpt-5.2",
];

/**
 * Models OpenAI shuts down, with the shutdown date from https://developers.openai.com/api/docs/deprecations.
 * An account's models list can still name them, but calls fail with 404 "The model ... has been
 * deprecated", so the models list leaves each out from its shutdown date on (see isDeprecatedOpenAIModel).
 */
export const OPENAI_DEPRECATED_MODELS: Record<string, string> = {
  // --- announced (shutdown ahead as of 2026-12-05) ---
  // the alias, with gpt-5-2025-08-07; gpt-5-mini / gpt-5-nano / gpt-5-pro are their own entries
  "gpt-5": "2026-12-11",
  "gpt-5-mini": "2026-12-11",
  "gpt-5-nano": "2026-12-11",
  "gpt-5-pro": "2026-12-11",
  o3: "2026-12-11",
  "o3-pro": "2026-12-11",
  "tts-1-hd": "2027-01-06",
  "gpt-4o-mini-tts": "2027-01-06",
  // the aliases, with gpt-4o-2024-08-06 / gpt-4o-2024-11-20 / gpt-4o-mini-2024-07-18 / gpt-4.1-2025-04-14 /
  // gpt-4.1-mini-2025-04-14
  "gpt-4o": "2027-01-14",
  "gpt-4o-mini": "2027-01-14",
  "gpt-4.1": "2027-01-14",
  "gpt-4.1-mini": "2027-01-14",
  "gpt-realtime": "2027-01-20",
  "gpt-realtime-mini": "2027-01-20",
  "gpt-audio": "2027-01-20",
  "gpt-audio-mini": "2027-01-20",
  "gpt-4o-realtime": "2027-01-20",
  "gpt-4o-mini-realtime": "2027-01-20",
  "gpt-4o-mini-audio": "2027-01-20",
  "gpt-4o-mini-transcribe-2025-03-20": "2027-01-20",
  "gpt-5.5-cyber-preview": "2027-02-01",
  // with gpt-image-2-2026-04-21; replaced by gpt-image-2.6-sunburst / gpt-image-2.6-flare
  "gpt-image-2": "2027-02-10",
  "whisper-1": "2027-02-26",
  "gpt-4o-transcribe": "2027-02-26",
  "gpt-4o-mini-transcribe": "2027-02-26",
  "gpt-4o-transcribe-diarize": "2027-02-26",
  "gpt-5.3-codex": "2027-04-01",
  "gpt-5.4-nano": "2027-04-01",
  "gpt-5.1": "2027-04-01",
  "gpt-realtime-2": "2027-06-01",
  "gpt-live-1": "2027-06-01",
  // --- shut down ---
  // replaced by gpt-image-2.6-sunburst / gpt-image-2.6-flare
  "gpt-image-1-mini": "2026-12-01",
  "gpt-image-1.5": "2026-12-01",
  "chatgpt-image-latest": "2026-12-01",
  "o3-mini": "2026-10-23",
  "o4-mini": "2026-10-23",
  "gpt-4.1-nano": "2026-10-23",
  "gpt-5.4-cyber": "2026-10-01",
  "sora-2": "2026-09-24",
  "sora-2-pro": "2026-09-24",
  "babbage-002": "2026-09-28",
  "davinci-002": "2026-09-28",
  "gpt-3.5-turbo-instruct": "2026-09-28",
  "gpt-3.5-turbo-1106": "2026-09-28",
  // the alias, with gpt-3.5-turbo-0125
  "gpt-3.5-turbo": "2026-10-23",
  // the alias of gpt-3.5-turbo-16k-0613 (shut down 2024-09-13), which the page does not name itself
  "gpt-3.5-turbo-16k": "2026-10-23",
  // the alias, with gpt-4-0613
  "gpt-4": "2026-10-23",
  "gpt-4-turbo": "2026-10-23",
  "gpt-4o-2024-05-13": "2026-10-23",
  "chatgpt-4o-latest": "2026-02-17",
  "gpt-4o-audio-preview": "2026-05-07",
  "gpt-4o-mini-audio-preview": "2026-05-07",
  "gpt-4o-realtime-preview": "2026-05-07",
  "gpt-4o-mini-realtime-preview": "2026-05-07",
  "gpt-4o-search-preview": "2026-07-23",
  "gpt-4o-mini-search-preview": "2026-07-23",
  "gpt-5-chat-latest": "2026-07-23",
  "gpt-5.1-chat-latest": "2026-07-23",
  "gpt-5.2-chat-latest": "2026-08-10",
  "gpt-5.3-chat-latest": "2026-08-10",
  "gpt-5-codex": "2026-07-23",
  "gpt-5.1-codex": "2026-07-23",
  "gpt-5.1-codex-max": "2026-07-23",
  "gpt-5.1-codex-mini": "2026-07-23",
  "gpt-5.2-codex": "2026-07-23",
  "computer-use-preview": "2026-07-23",
  "o4-mini-deep-research": "2026-07-23",
  "codex-mini-latest": "2026-02-12",
  o1: "2026-10-23",
  "o1-pro": "2026-10-23",
  "o3-deep-research": "2026-07-23",
  "dall-e-2": "2026-05-12",
  "dall-e-3": "2026-05-12",
  "gpt-image-1": "2026-10-23",
  "tts-1": "2027-01-06",
};

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Whether OpenAI has shut the model down by `now`. An entry covers the model and its dated snapshots
 * (gpt-4 also covers gpt-4-0613, o1 covers o1-2024-12-17), not other models whose IDs start the same
 * way: gpt-4 does not cover gpt-4o or gpt-4.1, and gpt-image-1 does not cover gpt-image-1-mini.
 */
export function isDeprecatedOpenAIModel(modelId: string, now: Date = new Date()): boolean {
  const today = now.toISOString().slice(0, 10);
  return Object.entries(OPENAI_DEPRECATED_MODELS).some(
    ([id, shutdown]) =>
      today >= shutdown &&
      (modelId === id || new RegExp(`^${escapeRegExp(id)}-(\\d{4}|\\d{4}-\\d{2}-\\d{2})$`).test(modelId))
  );
}

export const OPENAI_MODELS_IMAGES_GENERATION = ["dall-e", "chatgpt-image", "gpt-image"];

export const OPENAI_MODELS_VIDEO_GENERATION = ["sora-2", "sora-2-pro"];

export const OPENAI_MODELS_AUDIO_GENERATION = ["gpt-4o-audio", "gpt-4o-mini-audio", "tts-1"];

// chat models accepting voice recordings as input and able to reply with speech audio
export const OPENAI_MODELS_AUDIO_INPUT = ["gpt-4o-audio", "gpt-4o-mini-audio", "gpt-audio"];

export const OPENAI_MODELS_TRANSCRIPTION = ["whisper"];

// speech-to-text model used to transcribe realtime voice sessions
export const OPENAI_REALTIME_TRANSCRIPTION_MODEL = "whisper-1";

export const OPENAI_REALTIME_VOICES = [
  "marin",
  "cedar",
  "alloy",
  "ash",
  "ballad",
  "coral",
  "echo",
  "sage",
  "shimmer",
  "verse",
];

export const OPENAI_REALTIME_DEFAULT_VOICE = "shimmer";

export const OPENAI_MODEL_MAX_INPUT_TOKENS: { [key: string]: number } = {
  // every GPT-6 model page: 1,050,000 context window, 922,000 maximum input tokens, 128,000 max output
  "gpt-6": 922_000,
  "gpt-5": 400_000,
  "gpt-4": 8192,
  "gpt-4-0314": 8192,
  "gpt-4-0613": 8192,
  "gpt-4-32k": 32768,
  "gpt-4-32k-0314": 32768,
  "gpt-4-32k-0613": 32768,
  "gpt-4o": 128000,
  "gpt-4o-mini": 128000,
  "gpt-4o-audio": 128000,
  "gpt-4o-mini-audio": 128000,
  "gpt-4o-realtime": 128000,
  "gpt-4o-mini-realtime": 128000,
  "gpt-3.5-turbo": 4096,
  "gpt-3.5-turbo-0301": 4096,
  "gpt-3.5-turbo-0613": 4096,
  "gpt-3.5-turbo-16k": 16384,
  "gpt-3.5-turbo-16k-0613": 16384,
  "gpt-3.5-turbo-instruct": 4096,
  "text-davinci-003": 4097,
  "text-davinci-002": 4097,
  "text-curie-001": 2049,
  "text-babbage-001": 2049,
  "text-ada-001": 2049,
  "code-davinci-002": 8001,
  "code-davinci-001": 8001,
  "code-cushman-002": 8001,
  "code-cushman-001": 8001,
  "text-embedding-3-small": 8191,
  "text-embedding-3-large": 8191,
  "text-embedding-2-large": 8191,
  "text-embedding-2-small": 8191,
  "text-similarity-3-small": 8191,
  "text-similarity-3-large": 8191,
  "text-similarity-2-large": 8191,
  "text-similarity-2-small": 8191,
  "text-search-3-small": 8191,
  "text-search-3-large": 8191,
  "text-search-2-large": 8191,
  "text-search-2-small": 8191,
  "code-search-3-small": 8191,
  "code-search-3-large": 8191,
  "code-search-2-large": 8191,
  "code-search-2-small": 8191,
};
