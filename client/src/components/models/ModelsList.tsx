import React, { useState, useMemo } from "react";
import { Text, Grid, Card, Group, Badge, Stack, Button, Switch, Select, Paper, Tooltip } from "@mantine/core";
import { IconMessagePlus, IconTestPipe, IconTrash, IconEdit } from "@tabler/icons-react";
import { useTranslation } from "react-i18next";
import { useAppSelector } from "@/store";
import { ModelInfo } from "./ModelInfo";
import { formatTokensLimit, ModelType, ProviderIcon, DeleteConfirmationModal } from "@katechat/ui";
import { Model } from "@/types/graphql";

interface ModelsListProps {
  models: Model[];
  onCreateChat: (model: Model) => void;
  onToggleModelStatus: (model: Model, isActive: boolean) => void;
  onOpenTestModal: (model: Model) => void;
  onDeleteModel: (modelId: string) => void;
  onEditModel?: (model: Model) => void;
  creatingChat: boolean;
}

export const ModelsList = React.memo<ModelsListProps>(
  ({ models, onCreateChat, onToggleModelStatus, onOpenTestModal, onDeleteModel, onEditModel, creatingChat }) => {
    const { t } = useTranslation();
    const user = useAppSelector(state => state.user.currentUser);
    const { providers } = useAppSelector(state => state.models);
    const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
    const [modelToDelete, setModelToDelete] = useState<Model | null>(null);

    // Filtering state
    const [providerFilter, setProviderFilter] = useState<string>();
    const [apiProviderFilter, setApiProviderFilter] = useState<string>();
    const [activeFilter, setActiveFilter] = useState<string>();

    // Get unique providers and API providers for filters
    const uniqueProviders = useMemo(() => {
      const prvdrs = [...new Set(models.map(model => model.provider))].filter(Boolean);
      return prvdrs.map(provider => ({ value: provider || "", label: provider || "Unknown" }));
    }, [models]);

    const apiProviders = useMemo(() => {
      return (
        providers?.map(provider => ({
          value: provider.id,
          label: provider.name || "Unknown",
        })) || []
      );
    }, [providers]);

    // Filtered models based on selections
    const filteredModels = useMemo(() => {
      return models
        .filter(model => {
          // Filter by provider dropdown if selected
          if (providerFilter && model.provider?.toLowerCase() !== providerFilter.toLowerCase()) {
            return false;
          }

          // Filter by API provider if selected
          if (apiProviderFilter && model.apiProvider !== apiProviderFilter) {
            return false;
          }

          // Filter by active state if selected
          if (activeFilter === "active" && !model.isActive) {
            return false;
          }
          if (activeFilter === "inactive" && model.isActive) {
            return false;
          }

          return true;
        })
        .sort((a, b) =>
          b.apiProvider === "CUSTOM_REST_API" ? -1 : a.apiProvider?.localeCompare(b.apiProvider || "") || 0
        ); // Sort alphabetically by name
    }, [models, providerFilter, apiProviderFilter, activeFilter]);

    const handleDeleteClick = (model: Model) => {
      setModelToDelete(model);
      setDeleteConfirmOpen(true);
    };

    const handleDeleteConfirm = () => {
      if (modelToDelete?.id) {
        onDeleteModel(modelToDelete.id);
      }
      setDeleteConfirmOpen(false);
      setModelToDelete(null);
    };

    const handleDeleteCancel = () => {
      setDeleteConfirmOpen(false);
      setModelToDelete(null);
    };

    return (
      <>
        {/* Model Filtering Controls */}
        <Paper withBorder p="md" mb="xl" radius="md">
          <Stack>
            <Group justify="space-between">
              <Text fw={700} size="lg">
                {t("nav.models")}
              </Text>
              <Group>
                <Select
                  placeholder={t("models.apiProvider")}
                  clearable
                  data={apiProviders}
                  value={apiProviderFilter || null}
                  onChange={v => setApiProviderFilter(v || undefined)}
                  size="sm"
                />
                <Select
                  placeholder={t("models.provider")}
                  clearable
                  data={uniqueProviders}
                  value={providerFilter || null}
                  onChange={v => setProviderFilter(v || undefined)}
                  size="sm"
                />
                <Select
                  placeholder={t("common.status")}
                  clearable
                  data={[
                    { value: "active", label: t("common.active") },
                    { value: "inactive", label: t("common.inactive") },
                  ]}
                  value={activeFilter || null}
                  onChange={v => setActiveFilter(v || undefined)}
                  size="sm"
                />
              </Group>
            </Group>
          </Stack>
        </Paper>

        <Grid>
          {filteredModels.map(model => (
            <Grid.Col key={model.id} span={{ base: 12, sm: 6, lg: 4 }}>
              <Card withBorder padding="md" radius="md">
                <Stack gap="xs">
                  <Group justify="space-between" wrap="nowrap">
                    <Group align="center" gap="xs" wrap="nowrap">
                      <ProviderIcon apiProvider={model.apiProvider} provider={model.provider} />
                      <Text fw={500} truncate c={model.modelId === user?.defaultModelId ? "green" : undefined}>
                        {model.name}
                      </Text>
                      {model.modelId === user?.defaultModelId && (
                        <Badge color="green" variant="light" size="xs">
                          {t("models.default")}
                        </Badge>
                      )}
                    </Group>
                    <Group>
                      {model?.maxInputTokens && (
                        <Tooltip label={t("models.maxInputTokens", { count: model.maxInputTokens })} withArrow>
                          <Text size="xs">{formatTokensLimit(model.maxInputTokens)}&nbsp;&gt;&gt;</Text>
                        </Tooltip>
                      )}
                    </Group>
                  </Group>

                  <Group justify="space-between">
                    <Group gap="sm">
                      <Text size="xs" c="dimmed">
                        {model.provider}
                      </Text>
                      <Text size="xs" c="brand.5">
                        {model.apiProvider}
                      </Text>
                    </Group>
                    <Group>
                      <Switch
                        checked={model.isActive}
                        onChange={event => onToggleModelStatus(model, event.currentTarget.checked)}
                        size="md"
                      />
                    </Group>
                  </Group>

                  <Group wrap="nowrap" gap="xs" align="center" justify="space-between">
                    <Text size="sm" truncate>
                      {model.modelId}
                    </Text>
                    <ModelInfo model={model} size="16" showTools />
                  </Group>

                  <Group>
                    {[ModelType.CHAT, ModelType.IMAGE_GENERATION].includes(model.type) && (
                      <Button
                        leftSection={<IconMessagePlus size={16} />}
                        color="yellow"
                        onClick={() => onCreateChat(model)}
                        loading={creatingChat}
                        disabled={!model.isActive}
                      >
                        {t("nav.newChat")}
                      </Button>
                    )}
                    {[ModelType.CHAT, ModelType.EMBEDDING].includes(model.type) && (
                      <Button
                        leftSection={<IconTestPipe size={16} />}
                        color="yellow"
                        variant="light"
                        onClick={() => onOpenTestModal(model)}
                        disabled={!model.isActive}
                      >
                        {t("common.test")}
                      </Button>
                    )}
                    {model.isCustom && (
                      <>
                        {onEditModel && (
                          <Button
                            leftSection={<IconEdit size={16} />}
                            color="yellow"
                            variant="light"
                            onClick={() => onEditModel(model)}
                          >
                            {t("common.edit")}
                          </Button>
                        )}
                        <Button
                          leftSection={<IconTrash size={16} />}
                          variant="light"
                          color="red"
                          onClick={() => handleDeleteClick(model)}
                        >
                          {t("common.delete")}
                        </Button>
                      </>
                    )}
                  </Group>
                </Stack>
              </Card>
            </Grid.Col>
          ))}

          {filteredModels.length === 0 && (
            <Grid.Col span={12}>
              {models.length === 0 ? (
                <Text ta="center" c="dimmed">
                  {t("models.noModels")}
                </Text>
              ) : (
                <Text ta="center" c="dimmed">
                  {t("models.noModelsFiltered")}
                </Text>
              )}
            </Grid.Col>
          )}
        </Grid>

        {/* Delete Confirmation Modal */}
        <DeleteConfirmationModal
          isOpen={deleteConfirmOpen}
          onClose={handleDeleteCancel}
          onConfirm={handleDeleteConfirm}
          title={t("models.deleteCustomModel")}
          message={t("models.deleteCustomModelMessage", { name: modelToDelete?.name })}
          confirmLabel={t("common.delete")}
          cancelLabel={t("common.cancel")}
        />
      </>
    );
  }
);
