/**
 * Demo mode loads image generation models like any other deployment; the generated images limit
 * (limits.maxImages, see messages.service) keeps the cost bounded. Video generation stays opt-in.
 */
jest.mock("dotenv", () => ({ config: jest.fn() }));

const ENV = process.env;

function loadConfig(env: Record<string, string | undefined>) {
  jest.resetModules();
  process.env = { ...ENV, ...env };
  for (const [key, value] of Object.entries(env)) if (value === undefined) delete process.env[key];
  const { GlobalConfig, APPLICATION_FEATURE } = require("@/global-config");
  return {
    features: GlobalConfig.config.features as string[],
    limits: GlobalConfig.config.limits,
    APPLICATION_FEATURE,
  };
}

afterAll(() => {
  process.env = ENV;
});

describe("demo mode features", () => {
  it("enables image generation by default, with the images limit", () => {
    const { features, limits, APPLICATION_FEATURE } = loadConfig({
      DEMO_MODE: "true",
      FEATURE_ENABLE_IMAGE_GEN: undefined,
      FEATURE_ENABLE_VIDEO_GEN: undefined,
      DEMO_MAX_IMAGES: undefined,
    });

    expect(features).toContain(APPLICATION_FEATURE.IMAGE_GENERATION);
    expect(features).not.toContain(APPLICATION_FEATURE.VIDEO_GENERATION);
    expect(limits.maxImages).toBe(5);
  });

  it("can still be switched off", () => {
    const { features, APPLICATION_FEATURE } = loadConfig({ DEMO_MODE: "true", FEATURE_ENABLE_IMAGE_GEN: "false" });

    expect(features).not.toContain(APPLICATION_FEATURE.IMAGE_GENERATION);
  });

  it("stays on outside demo mode, where the limit is off", () => {
    const { features, limits, APPLICATION_FEATURE } = loadConfig({
      DEMO_MODE: undefined,
      FEATURE_ENABLE_IMAGE_GEN: undefined,
      DEMO_MAX_IMAGES: undefined,
    });

    expect(features).toContain(APPLICATION_FEATURE.IMAGE_GENERATION);
    expect(limits.maxImages).toBe(-1);
  });
});
