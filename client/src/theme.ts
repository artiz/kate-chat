import { createTheme, MantineTheme, MantineThemeOverride } from "@mantine/core";
import { getClientConfig } from "./global-config";

const buildThemeBase = (): MantineThemeOverride => {
  const config = getClientConfig();
  const fontFamily = config.theme.fontFamily || `"Segoe UI", system-ui`;

  return createTheme({
    primaryColor: config.theme.primaryColor || "indigo",
    primaryShade: { light: 6, dark: 7 },
    // Black text on ochre and other light fills
    autoContrast: true,
    colors: config.theme.colors,
    white: config.theme.white,
    black: config.theme.black,
    fontFamily,
    headings: {
      fontFamily,
      fontWeight: "900",
    },
    radius: config.theme.radius,
    spacing: {
      xs: "0.33rem",
      sm: "0.5rem",
      md: "0.75rem",
      lg: "1rem",
      xl: "1.75rem",
    },
    defaultRadius: config.theme.defaultRadius,
    other: {
      transitionDuration: "0.5s",
    },
    components: {
      // The variant is explicit so that it lands in data-variant, which the painted fills key on
      Button: {
        defaultProps: {
          variant: "filled",
          radius: config.theme.defaultRadius,
        },
      },
      ActionIcon: {
        defaultProps: {
          variant: "filled",
        },
      },
      Badge: {
        defaultProps: {
          variant: "filled",
        },
      },
      TextInput: {
        defaultProps: {
          radius: config.theme.defaultRadius,
        },
      },
      PasswordInput: {
        defaultProps: {
          radius: config.theme.defaultRadius,
        },
      },
      Card: {
        defaultProps: {
          radius: config.theme.defaultRadius,
          shadow: "none",
        },
      },
      NavLink: {
        defaultProps: {
          py: "xs",
          px: "sm",
        },
      },
    },
  });
};

export const createAppTheme = (): MantineTheme => {
  const base = buildThemeBase();
  return base as MantineTheme;
};
