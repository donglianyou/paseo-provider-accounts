import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Modal, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  parseModelsText,
  type DiscoverModelsInput,
  type DiscoverModelsOutput,
  type ManagedAccount,
  type ModelEntry,
} from "../shared/contracts";
import { mergeCatalog } from "../shared/model-catalog";
import { messages } from "./messages";
import { fetchAccountModels, saveAccountModels } from "./model-management";
import { accountModalLayout, ActionButton } from "./ui-kit";

const styles = StyleSheet.create({
  form: { gap: 12 },
  row: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 },
  chip: {
    flexDirection: "row",
    alignItems: "center",
    borderWidth: 1,
    borderRadius: 8,
    maxWidth: "100%",
  },
  input: { minHeight: 44, minWidth: 0, padding: 10, borderRadius: 8, borderWidth: 1, fontSize: 13 },
  customInput: { flexGrow: 1, flexBasis: 180, maxWidth: "100%" },
  list: { maxHeight: 190 },
  remove: { minWidth: 44, alignItems: "center" },
  item: { minHeight: 44, padding: 12, fontSize: 13 },
});

interface Props {
  serverId: string;
  pluginHostId: string;
  hostLabel: string;
  account: ManagedAccount;
  theme: PluginTheme;
  discover: (input: DiscoverModelsInput) => Promise<DiscoverModelsOutput>;
  onClose: () => void;
  onSaved: () => void;
}

function modelActions(
  model: ModelEntry,
  selected: ModelEntry[],
  change: (models: ModelEntry[]) => void,
) {
  const others = () => selected.filter((m) => m.id !== model.id);
  return {
    remove: () => change(others()),
    makeDefault: () => change([model, ...others()]),
    add: () => change([...selected, model]),
  };
}

const checkedState = { checked: true };
const uncheckedState = { checked: false };

export function ModelModal({
  serverId,
  pluginHostId,
  hostLabel,
  account,
  theme,
  discover,
  onClose,
  onSaved,
}: Props) {
  const { t } = useTranslation(messages);
  const {
    foreground: color,
    foregroundMuted,
    border: borderColor,
    accent,
    statusDanger,
  } = theme.colors;
  const [selected, setSelected] = useState(() =>
    [...account.models].sort((a, b) => Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault))),
  );
  const [catalog, setCatalog] = useState(account.models);
  const [dirty, setDirty] = useState(false);
  const [custom, setCustom] = useState("");
  const [query, setQuery] = useState("");
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const discoverRef = useRef(discover);
  discoverRef.current = discover;

  useEffect(() => {
    if (!account.enabled && !revision) return;
    let active = true;
    setLoading(true);
    setError("");
    async function refresh() {
      try {
        const result = await fetchAccountModels(
          serverId,
          pluginHostId,
          discoverRef.current,
          account,
        );
        if (!active) return;
        setPinned(result.pinned);
        setCatalog(result.models);
        if (!result.models.length) setError(t("account.noModelsAvailable"));
      } catch (err) {
        if (active) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (active) setLoading(false);
      }
    }
    void refresh();
    return () => {
      active = false;
    };
  }, [serverId, pluginHostId, account, revision, t]);

  const change = useCallback((models: ModelEntry[]) => {
    setSelected(models);
    setDirty(true);
  }, []);
  const save = useCallback(async () => {
    setSaving(true);
    setError("");
    try {
      await saveAccountModels(serverId, account, selected);
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSaving(false);
    }
  }, [serverId, account, selected, onSaved]);

  const selectedIds = useMemo(() => new Set(selected.map((m) => m.id)), [selected]);
  const search = query.trim().toLowerCase();
  const view = useMemo(
    () => ({
      content: { backgroundColor: theme.colors.surface1 },
      title: { color },
      hint: { color: foregroundMuted },
      error: { color: statusDanger },
      input: [styles.input, { color, borderColor }],
      custom: [styles.input, styles.customInput, { color, borderColor }],
      chip: [styles.chip, { borderColor }],
      defaultChip: [styles.chip, { borderColor: accent }],
      label: [styles.item, { color }],
      primary: [styles.item, { color: accent }],
      shrink: { minWidth: 0, flexShrink: 1 },
    }),
    [theme.colors.surface1, color, foregroundMuted, statusDanger, borderColor, accent],
  );
  const requestRefresh = useCallback(() => setRevision((r) => r + 1), []);
  const handleOpenChange = useCallback(
    (open: boolean) => {
      if (!open && !saving) onClose();
    },
    [saving, onClose],
  );
  const clearSelection = useCallback(() => change([]), [change]);
  const addCustom = useCallback(() => {
    change(
      mergeCatalog(
        selected,
        parseModelsText(custom).filter((m) => !selectedIds.has(m.id)),
      ),
    );
    setCustom("");
  }, [change, custom, selected, selectedIds]);
  const selectedChips = useMemo(
    () =>
      selected.map((model, index) => {
        const { remove, makeDefault } = modelActions(model, selected, change);
        return (
          <View key={model.id} style={index ? view.chip : view.defaultChip}>
            <Pressable accessibilityRole="button" style={view.shrink} onPress={makeDefault}>
              <Text style={index ? view.label : view.primary}>
                {index ? "" : "★ "}
                {model.id}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={"× " + model.id}
              style={styles.remove}
              onPress={remove}
            >
              <Text style={view.label}>×</Text>
            </Pressable>
          </View>
        );
      }),
    [selected, view, change],
  );
  const catalogRows = useMemo(
    () =>
      catalog
        .filter((m) => (m.id + " " + m.label).toLowerCase().includes(search))
        .map((model) => {
          const checked = selectedIds.has(model.id);
          const { remove, add } = modelActions(model, selected, change);
          return (
            <Pressable
              accessibilityRole="checkbox"
              accessibilityState={checked ? checkedState : uncheckedState}
              key={model.id}
              onPress={checked ? remove : add}
            >
              <Text style={checked ? view.primary : view.label}>
                {checked ? "✓ " : "＋ "}
                {model.id}
                {model.label !== model.id ? " · " + model.label : ""}
              </Text>
            </Pressable>
          );
        }),
    [catalog, search, selectedIds, selected, view, change],
  );
  const requiresModel = account.kind === "codex-relay";
  const emptyHint = requiresModel
    ? t("editor.selectOrAddAtLeastOneModel")
    : t("editor.leaveBlankToDiscoverModelsAutomaticallyOn");
  return (
    <Modal open title={t("account.manageModels")} onOpenChange={handleOpenChange}>
      <Modal.Content {...accountModalLayout} style={view.content}>
        <View style={styles.form} pointerEvents={saving ? "none" : "auto"}>
          <Text style={view.title}>
            {hostLabel} · {account.label} ({account.id})
          </Text>
          <View style={styles.row}>
            <ActionButton
              label={t("account.fetchModels")}
              icon="RefreshCw"
              loading={loading}
              theme={theme}
              onPress={requestRefresh}
            />
            {!requiresModel && selected.length > 0 ? (
              <ActionButton
                label={t("editor.clearAndRestoreAutomaticDiscovery")}
                variant="ghost"
                theme={theme}
                onPress={clearSelection}
              />
            ) : null}
          </View>
          {pinned ? <Text style={view.hint}>{t("account.pinnedHint")}</Text> : null}
          {error ? <Text style={view.error}>{error}</Text> : null}
          <Text style={view.title}>
            {t("editor.availableModelsSelectedFirstIsTheDefault", { count: selected.length })}
          </Text>
          <Text style={view.hint}>
            {selected.length ? t("editor.selectedModelsSelectAModelToMake") : emptyHint}
          </Text>
          {selected.length ? (
            <ScrollView style={styles.list}>
              <View style={styles.row}>{selectedChips}</View>
            </ScrollView>
          ) : null}
          {catalog.length ? (
            <>
              <TextInput
                value={query}
                onChangeText={setQuery}
                autoCapitalize="none"
                autoCorrect={false}
                placeholder={t("editor.searchDiscoveredModels", { count: catalog.length })}
                placeholderTextColor={foregroundMuted}
                style={view.input}
              />
              <ScrollView style={styles.list}>{catalogRows}</ScrollView>
            </>
          ) : null}
          <View style={styles.row}>
            <TextInput
              value={custom}
              onChangeText={setCustom}
              autoCapitalize="none"
              autoCorrect={false}
              placeholder={t("editor.enterAModelIdOrAnId")}
              placeholderTextColor={foregroundMuted}
              style={view.custom}
            />
            <ActionButton
              label={t("editor.add")}
              theme={theme}
              disabled={!parseModelsText(custom).length}
              onPress={addCustom}
            />
          </View>
          <View style={styles.row}>
            <ActionButton
              theme={theme}
              label={t("account.cancel")}
              variant="ghost"
              onPress={onClose}
            />
            <ActionButton
              theme={theme}
              label={t("editor.saveChanges")}
              variant="primary"
              loading={saving}
              disabled={!dirty || (requiresModel && !selected.length)}
              onPress={save}
            />
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}
