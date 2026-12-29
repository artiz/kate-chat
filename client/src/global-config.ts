import { MantineColorsTuple } from "@mantine/core";

let customization = {};
try {
  // Attempt to load customization.json if it exists
  customization = require("../customization.json");
} catch (error) {
  console.debug("No customization.json found, using default client configuration.");
}

export type NavLinkIcon = "cv" | "github" | "network" | "link";

export interface ClientNavLink {
  tooltip: string;
  url: string;
  color?: string;
  icon: NavLinkIcon;
}

export interface ClientConfig {
  theme: {
    primaryColor?: string;
    colors?: Record<string, MantineColorsTuple>;
    white?: string;
    black?: string;
    radius?: Partial<Record<"xs" | "sm" | "md" | "lg" | "xl", string>>;
    defaultRadius?: "0" | "xs" | "sm" | "md" | "lg" | "xl";
    fontFamily?: string;
  };
  appTitle: string;
  navLinks?: ClientNavLink[];
  aiUsageAlert?: string;
  chatMessagesPerPage: number;
}

const defaultConfig: ClientConfig = {
  theme: {
    primaryColor: "brand",
    white: "#fffdf6",
    black: "#15120f",
    colors: {
      // the main red: primary buttons, active items, links
      brand: [
        "#fdece7",
        "#fbd3c9",
        "#ffb8a8",
        "#ff9681",
        "#ff765c",
        "#d2321b",
        "#c92d17",
        "#b82813",
        "#9c200e",
        "#7c1708",
      ],
      // danger: a crimson, so that it does not read as the primary red
      red: [
        "#fdebf0",
        "#f8d0dc",
        "#f3a5bb",
        "#ee7d9c",
        "#e8587f",
        "#c22a58",
        "#a31843",
        "#8f1239",
        "#780d2f",
        "#5c0822",
      ],
      // ochre
      yellow: [
        "#fdf5de",
        "#fae8b8",
        "#f7d98a",
        "#f5ca5c",
        "#f3be3e",
        "#f1b52c",
        "#f0b323",
        "#d99d12",
        "#b07c08",
        "#7d5703",
      ],
      orange: [
        "#fdf0e2",
        "#fadcbc",
        "#f5be85",
        "#f0a052",
        "#eb8a30",
        "#d97316",
        "#c76510",
        "#a9530a",
        "#874106",
        "#5f2d03",
      ],
      green: [
        "#e8f5ee",
        "#cfe9db",
        "#a3d6bd",
        "#76c5a1",
        "#4fae87",
        "#26805f",
        "#1f6b4f",
        "#195a42",
        "#144935",
        "#0d3526",
      ],
      // the same green: components ask for teal by name
      teal: [
        "#e8f5ee",
        "#cfe9db",
        "#a3d6bd",
        "#76c5a1",
        "#4fae87",
        "#26805f",
        "#1f6b4f",
        "#195a42",
        "#144935",
        "#0d3526",
      ],
      blue: [
        "#e9eefa",
        "#ccd8f3",
        "#a9beeb",
        "#8fb0ff",
        "#7a9cf0",
        "#3a5fb8",
        "#2b4c9b",
        "#243f83",
        "#1c326a",
        "#132450",
      ],
      indigo: [
        "#e9eefa",
        "#ccd8f3",
        "#a9beeb",
        "#8fb0ff",
        "#7a9cf0",
        "#3a5fb8",
        "#2b4c9b",
        "#243f83",
        "#1c326a",
        "#132450",
      ],
      // plum
      grape: [
        "#f3ebf6",
        "#e3d0ea",
        "#cba8d6",
        "#b68ac4",
        "#a172b1",
        "#7d4a8c",
        "#6a3a78",
        "#5a3066",
        "#482552",
        "#33193b",
      ],
      // warm paper greys of the light theme
      gray: [
        "#faf6ec",
        "#f0e9d9",
        "#e6dfcb",
        "#d8cfb8",
        "#b9b09a",
        "#9c927c",
        "#6b6252",
        "#4d463a",
        "#322c24",
        "#15120f",
      ],
      // warm charcoals of the dark theme
      dark: [
        "#f4efe2",
        "#d9d1be",
        "#b5ab96",
        "#8a7f6c",
        "#5d5548",
        "#36302a",
        "#2a2520",
        "#1b1814",
        "#15120f",
        "#0b0a08",
      ],
    },
    fontFamily: `Jost, Futura, "Century Gothic", "Noto Sans", system-ui, sans-serif`,
    // Square corners everywhere; "xl" stays round for avatars and round icon buttons
    radius: { xs: "0", sm: "0", md: "0", lg: "0", xl: "2rem" },
    defaultRadius: "0",
  },
  appTitle: "KateChat",
  navLinks: [
    { tooltip: "Project GitHub Repository", url: "https://github.com/artiz/kate-chat", color: "dark", icon: "github" },
    { tooltip: "Author's CV", url: "https://azsw.dev/cv/", color: "indigo", icon: "cv" },
  ],
  aiUsageAlert: "AI-generated, for reference only.",
  chatMessagesPerPage: 30,
};

let clientConfig: ClientConfig = { ...defaultConfig };

function mergeDeep<T>(target: T, source?: Partial<T>): T {
  if (!source) return target;
  const output: any = Array.isArray(target)
    ? [...(Array.isArray(source) ? (source as any[]) : (target as any[]))]
    : { ...target };
  Object.entries(source as Record<string, unknown>).forEach(([key, value]) => {
    if (value === undefined) return;
    const current = (output as any)[key];
    if (
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      current &&
      typeof current === "object" &&
      !Array.isArray(current)
    ) {
      (output as any)[key] = mergeDeep(current, value as any);
    } else {
      (output as any)[key] = value;
    }
  });
  return output as T;
}

clientConfig = mergeDeep(clientConfig, customization as unknown as ClientConfig);

export function getClientConfig(): ClientConfig {
  return clientConfig;
}

export function getClientNavLinks(): ClientNavLink[] {
  return clientConfig.navLinks || [];
}
