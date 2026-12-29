import { getClientConfig } from "../global-config";

const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5]
    .map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map(c => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

const contrast = (a: string, b: string) => {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
};

// Pages and cards of assets/theme/painted.scss
const LIGHT = ["#f4efe2", "#fffdf6"];
const DARK = ["#1b1814", "#26211c"];

describe("default theme palette", () => {
  const { white, black, colors } = getClientConfig().theme;
  const palette = colors!;

  it("keeps body and dimmed text readable (WCAG AA) in both themes", () => {
    LIGHT.forEach(ground => {
      expect(contrast(black!, ground)).toBeGreaterThan(7);
      expect(contrast(palette.gray[6], ground)).toBeGreaterThan(4.5);
    });
    DARK.forEach(ground => {
      expect(contrast(palette.dark[0], ground)).toBeGreaterThan(7);
      expect(contrast(palette.dark[2], ground)).toBeGreaterThan(4.5);
    });
  });

  it.each(["brand", "red", "blue", "indigo", "green", "teal", "grape"])("carries white text on %s fills", name => {
    [6, 7].forEach(shade => expect(contrast(white!, palette[name][shade])).toBeGreaterThan(4.5));
  });

  it("carries black text on ochre", () => {
    [6, 7].forEach(shade => expect(contrast(black!, palette.yellow[shade])).toBeGreaterThan(4.5));
  });

  it("keeps danger apart from the primary colour", () => {
    expect(palette.red[6]).not.toBe(palette.brand[6]);
  });
});
