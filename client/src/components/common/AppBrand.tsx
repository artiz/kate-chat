import React from "react";
import { Group, Image, Text } from "@mantine/core";
import { getClientConfig } from "@/global-config";
import mark from "@/assets/theme/mark.svg";

/** The mark and the application title, as shown in the header */
export const AppBrand: React.FC = () => {
  const { appTitle } = getClientConfig();

  return (
    <Group gap="sm" wrap="nowrap">
      {/* a phone header has no room for the mark next to the user menu */}
      <Image src={mark} alt="" w={36} h={36} visibleFrom="xs" />
      <Text fz={{ base: "lg", xs: "xl" }} fw={900}>
        {appTitle}
      </Text>
    </Group>
  );
};
