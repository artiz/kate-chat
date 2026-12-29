import React from "react";
import { Outlet, useLocation, useNavigate } from "react-router-dom";
import { AppShell, Group, Anchor } from "@mantine/core";
import { LanguageSelector } from "@katechat/ui";
import { SUPPORTED_LANGUAGES } from "@/i18n";
import { OAuthButtons } from "./auth";
import { useAppSelector } from "@/store";
import { AppBrand } from "./common/AppBrand";
import { HeroArt } from "./common/HeroArt";
import { ThemeSelector } from "./common/ThemeSelector";

import classes from "./SimpleLayout.module.scss";

// Sign-in and account forms share the page with the painting
const FORM_PATHS = ["/login", "/register", "/forgot-password", "/reset-password"];

export const SimpleLayout: React.FC = () => {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const { isAuthenticated } = useAppSelector(state => state.auth);

  return (
    <AppShell header={{ height: 60 }} padding="0" withBorder>
      <AppShell.Header>
        <Group h="100%" px="md" justify="space-between">
          <Group>
            <Anchor onClick={() => navigate("/")} underline="never" c="inherit">
              <AppBrand />
            </Anchor>
          </Group>
          <Group gap="0">
            {!isAuthenticated && <OAuthButtons variant="subtle" condensed inline />}
            <ThemeSelector />
            <LanguageSelector languages={SUPPORTED_LANGUAGES} />
          </Group>
        </Group>
      </AppShell.Header>
      <AppShell.Main>
        {FORM_PATHS.includes(pathname) ? (
          <div className={classes.split}>
            <div className={classes.form}>
              <Outlet />
            </div>
            <div className={classes.art}>
              <HeroArt />
            </div>
          </div>
        ) : (
          <Outlet />
        )}
      </AppShell.Main>
    </AppShell>
  );
};
