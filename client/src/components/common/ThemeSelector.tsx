import React from "react";
import { ActionIcon, Tooltip } from "@mantine/core";
import { useTheme } from "@katechat/ui";
import { useTranslation } from "react-i18next";

import classes from "./ThemeSelector.module.scss";

export const ThemeSelector: React.FC<{ size?: string | number }> = ({ size = 24 }) => {
  const { colorScheme, toggleColorScheme } = useTheme();
  const { t } = useTranslation();

  return (
    <Tooltip label={colorScheme === "dark" ? t("nav.switchToLight") : t("nav.switchToDark")}>
      <ActionIcon
        variant="subtle"
        radius="xl"
        onClick={() => {
          toggleColorScheme();
          // Force UI update
          setTimeout(() => window.dispatchEvent(new Event("resize")), 100);
        }}
        aria-label="Toggle theme"
      >
        <svg
          viewBox="0 0 44 44"
          width={size}
          height={size}
          aria-hidden="true"
          className={[classes.disc, colorScheme === "dark" ? classes.dark : ""].join(" ")}
        >
          <circle className={classes.sun} cx="22" cy="22" r="19" />
          <path className={classes.half} d="M22 3a19 19 0 0 1 0 38z" />
          <path className={classes.ray} d="M4 40L40 4" />
        </svg>
      </ActionIcon>
    </Tooltip>
  );
};
