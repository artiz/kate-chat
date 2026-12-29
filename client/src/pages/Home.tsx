import React, { useMemo } from "react";
import { Title, Text, Stack, Group, Button, ActionIcon, Tooltip, Anchor } from "@mantine/core";
import {
  IconLogin,
  IconUserPlus,
  IconMessageChatbot,
  IconBrain,
  IconCode,
  IconPhoto,
  IconBooks,
  IconPlugConnected,
  IconBrandGithub,
  IconFileCv,
  IconNetwork,
  IconLink,
} from "@tabler/icons-react";
import { useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { getClientConfig, getClientNavLinks, NavLinkIcon } from "@/global-config";
import { OAuthButtons } from "@/components/auth";
import { HeroArt } from "@/components/common/HeroArt";

import classes from "./Home.module.scss";

const renderNavIcon = (icon: NavLinkIcon, size = 24) => {
  switch (icon) {
    case "cv":
      return <IconFileCv size={size} />;
    case "github":
      return <IconBrandGithub size={size} />;
    case "network":
      return <IconNetwork size={size} />;
    case "link":
    default:
      return <IconLink size={size} />;
  }
};

const Home: React.FC = () => {
  const navigate = useNavigate();
  const { t } = useTranslation();
  const { appTitle } = getClientConfig();
  const navLinks = useMemo(() => getClientNavLinks(), []);

  const features = [
    { icon: IconMessageChatbot, key: "multiModel" },
    { icon: IconBrain, key: "realTime" },
    { icon: IconCode, key: "codeExecution" },
    { icon: IconPhoto, key: "imageSupport" },
    { icon: IconBooks, key: "rag" },
    { icon: IconPlugConnected, key: "mcpSupport" },
  ];

  return (
    <>
      <section className={classes.hero}>
        <div>
          <Title order={1} className={classes.headline}>
            {appTitle}
          </Title>
          <Text className={classes.subtitle}>{t("home.subtitle")}</Text>
          <Group gap="md">
            <Button size="lg" leftSection={<IconLogin size={20} />} onClick={() => navigate("/login")}>
              {t("auth.signIn")}
            </Button>
            <Button
              size="lg"
              variant="default"
              leftSection={<IconUserPlus size={20} />}
              onClick={() => navigate("/register")}
            >
              {t("auth.register")}
            </Button>
          </Group>
        </div>
        <HeroArt />
      </section>

      {/* App Description */}
      <section className={[classes.band, classes.about].join(" ")}>
        <div className={classes.columns}>
          <Title order={2}>{t("home.aboutTitle", { appTitle })}</Title>
          <Text size="lg">{t("home.aboutText", { appTitle })}</Text>
        </div>
      </section>

      {/* Features Grid */}
      <div className={classes.features}>
        {features.map(({ icon: Icon, key }) => (
          <article key={key} className={classes.feature}>
            <Icon size={56} stroke={1.75} />
            <Title order={3}>{t(`home.features.${key}`)}</Title>
            <Text>{t(`home.features.${key}Desc`)}</Text>
          </article>
        ))}
      </div>

      {/* Data Usage Transparency */}
      <section className={classes.band}>
        <div className={classes.columns}>
          <Title order={2}>{t("home.dataUsageTitle")}</Title>
          <Text size="lg">{t("home.dataUsageText", { appTitle })}</Text>
        </div>
      </section>

      {/* Auth Section */}
      <section className={[classes.band, classes.start].join(" ")}>
        <div className={classes.columns}>
          <Title order={2}>{t("home.getStarted")}</Title>
          <Stack gap="lg" align="stretch">
            <Text size="lg">{t("home.getStartedText", { appTitle })}</Text>
            <Group gap="md">
              <Button leftSection={<IconLogin size={20} />} onClick={() => navigate("/login")}>
                {t("auth.signIn")}
              </Button>
              <Button variant="white" leftSection={<IconUserPlus size={20} />} onClick={() => navigate("/register")}>
                {t("auth.register")}
              </Button>
            </Group>
            <OAuthButtons variant="filled" condensed />
          </Stack>
        </div>
      </section>

      <Stack gap="lg" align="center" py="xl">
        {/* Nav Links */}
        {navLinks.length > 0 && (
          <Group justify="center" gap="lg">
            {navLinks.map(link => (
              <Tooltip key={link.url} label={link.tooltip}>
                <ActionIcon
                  component="a"
                  variant="subtle"
                  size="xl"
                  href={link.url}
                  target="_blank"
                  color={link.color || "dark"}
                >
                  {renderNavIcon(link.icon)}
                </ActionIcon>
              </Tooltip>
            ))}
          </Group>
        )}

        {/* Footer Links */}
        <Group justify="center" gap="xl">
          <Anchor component="button" size="sm" onClick={() => navigate("/privacy")}>
            {t("legal.privacyPolicy")}
          </Anchor>
          <Anchor component="button" size="sm" onClick={() => navigate("/terms")}>
            {t("legal.termsOfService")}
          </Anchor>
        </Group>
      </Stack>
    </>
  );
};

export default Home;
