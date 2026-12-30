import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { Modal, TextInput, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useState, useCallback, useRef, useMemo } from "react";
import { StyleSheet, Switch, Text, View } from "react-native";
import {
  gatewayRpc,
  gatewaySettings,
  type GatewayCommand,
  type GatewaySettings,
  type GatewayState,
} from "../shared/gateway";
import { messages } from "./messages";
import { ActionButton, StatusPill } from "./ui-kit";

const styles = StyleSheet.create({
  stack: { gap: 12 },
  row: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 },
  fill: { flexGrow: 1, flexBasis: 140, minWidth: 0, gap: 6 },
  card: { borderWidth: 1, borderRadius: 14, padding: 14, gap: 12 },
  line: { borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 10 },
  title: { fontSize: 14, fontWeight: "600" },
  hint: { fontSize: 12, lineHeight: 18 },
  input: {
    borderWidth: 1,
    borderRadius: 9,
    minHeight: 44,
    paddingHorizontal: 12,
    paddingVertical: 8,
    fontSize: 14,
    minWidth: 0,
  },
});
const fields = { port: "1024–65535", concurrency: "1–32", timeout: "5–600", rpm: "1–3000" };
type Field = keyof typeof fields;
function draft(settings: GatewaySettings) {
  return {
    ...settings,
    port: String(settings.port),
    concurrency: String(settings.concurrency),
    timeout: String(settings.timeout),
    rpm: String(settings.rpm),
    origins: settings.origins.join(", "),
  };
}

type Form = ReturnType<typeof draft>;
type Tab = "settings" | "models" | "keys";
interface Model {
  id: string;
  kind: GatewayState["routes"][number]["kind"] | "offline";
}

function usePanel(theme: PluginTheme, busy: boolean) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const copy = useCallback(
    async (value: string, label: string) => {
      try {
        await copyText(value);
        toast.show(t("login.copied", { label }), { variant: "success" });
      } catch {
        toast.error(t("login.couldNotCopySelectAndCopyIt", { label }));
      }
    },
    [t, toast],
  );
  const css = useMemo(() => {
    const c = theme.colors;
    return StyleSheet.create({
      surface: { backgroundColor: c.surface1 },
      card: { ...styles.card, backgroundColor: c.surface0, borderColor: c.border },
      highlight: { ...styles.card, backgroundColor: c.surface0, borderColor: c.statusWarning },
      title: { ...styles.title, color: c.foreground },
      label: { ...styles.title, ...styles.fill, color: c.foreground },
      hint: { ...styles.hint, color: c.foregroundMuted },
      warning: { ...styles.hint, color: c.statusWarning },
      error: { ...styles.hint, color: c.statusDanger },
      line: { ...styles.row, ...styles.line, borderTopColor: c.border },
      grid: { ...styles.row, alignItems: "stretch" },
      field: { ...styles.fill, flexBasis: "46%", justifyContent: "flex-end" },
      input: {
        ...styles.input,
        color: c.foreground,
        backgroundColor: c.surface1,
        borderColor: c.border,
      },
    });
  }, [theme]);
  const input = {
    style: css.input,
    autoCapitalize: "none" as const,
    autoCorrect: false,
    editable: !busy,
    placeholderTextColor: theme.colors.foregroundMuted,
  };
  return { theme, busy, t, css, copy, input };
}
type Panel = ReturnType<typeof usePanel>;
interface Controls {
  panel: Panel;
  form: Form;
  change: (patch: Partial<Form>) => void;
}

function NumericField({
  field,
  form,
  change,
  panel: { css, input, t },
}: Controls & { field: Field }) {
  const update = useCallback(
    (value: string) => change({ [field]: value.replace(/\D/g, "") }),
    [change, field],
  );
  return (
    <View style={css.field}>
      <Text style={css.hint}>
        {t(`gateway.${field}`)} · {fields[field]}
      </Text>
      <TextInput
        {...input}
        accessibilityLabel={t(`gateway.${field}`)}
        value={form[field]}
        keyboardType="number-pad"
        onChangeText={update}
      />
    </View>
  );
}

function Connection({
  panel,
  form,
  change,
  base,
  model,
}: Controls & { base: string; model?: string }) {
  const { theme, busy, t, css, input, copy } = panel;
  const toggle = useCallback((enabled: boolean) => change({ enabled }), [change]);
  const origins = useCallback((value: string) => change({ origins: value }), [change]);
  const copyBase = useCallback(() => void copy(base, "Base URL"), [copy, base]);
  const example = useCallback(() => {
    if (!model) return;
    const payload = JSON.stringify({
      model,
      messages: [{ role: "user", content: "Hello" }],
      stream: true,
    }).replaceAll("'", "'\\''");
    void copy(
      "curl " +
        base +
        "/chat/completions -H \"Authorization: Bearer $GATEWAY_KEY\" -H 'Content-Type: application/json' -d '" +
        payload +
        "'",
      "curl",
    );
  }, [copy, base, model]);
  return (
    <View style={css.card}>
      <View style={styles.row}>
        <Text style={css.label}>{t("gateway.enable")}</Text>
        <Switch
          accessibilityLabel={t("gateway.enable")}
          value={form.enabled}
          disabled={busy}
          onValueChange={toggle}
        />
      </View>
      <Text style={css.hint}>{t("gateway.scope")}</Text>
      <View style={styles.row}>
        <ActionButton
          theme={theme}
          variant="outline"
          label={t("gateway.copy") + " Base URL"}
          icon="Copy"
          onPress={copyBase}
        />
        <ActionButton
          theme={theme}
          variant="outline"
          label={t("gateway.example")}
          icon="Terminal"
          disabled={!model}
          onPress={example}
        />
      </View>
      <View style={css.grid}>
        {(Object.keys(fields) as Field[]).map((field) => (
          <NumericField key={field} field={field} form={form} panel={panel} change={change} />
        ))}
      </View>
      <Text style={css.hint}>{t("gateway.origins")}</Text>
      <TextInput
        {...input}
        accessibilityLabel={t("gateway.origins")}
        value={form.origins}
        placeholder="https://example.com"
        onChangeText={origins}
      />
    </View>
  );
}

function ModelRow({
  panel,
  model: { id, kind },
  checked,
  toggle,
}: {
  panel: Panel;
  model: Model;
  checked: boolean;
  toggle: (id: string, value: boolean) => void;
}) {
  const { css, t, theme, busy, copy } = panel;
  const select = useCallback((value: boolean) => toggle(id, value), [toggle, id]);
  const copyId = useCallback(() => void copy(id, "Model ID"), [copy, id]);
  const labels = {
    offline: t("gateway.offline"),
    agent: "Agent · Chat / Responses / Messages",
    openai: "OpenAI · Chat / Responses",
    anthropic: "Claude · Chat / Messages",
  };
  return (
    <View style={css.line}>
      <View style={styles.fill}>
        <Text selectable style={css.title}>
          {id}
        </Text>
        <Text style={css.hint}>{labels[kind]}</Text>
      </View>
      <ActionButton label={t("gateway.copy")} theme={theme} variant="ghost" onPress={copyId} />
      <Switch accessibilityLabel={id} disabled={busy} value={checked} onValueChange={select} />
    </View>
  );
}

function Models({ panel, form, change, routes }: Controls & { routes: GatewayState["routes"] }) {
  const { css, t, theme, input } = panel;
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(12);
  const filter = useCallback((value: string) => {
    setQuery(value);
    setLimit(12);
  }, []);
  const more = useCallback(() => setLimit((value) => value + 20), []);
  const toggle = useCallback(
    (id: string, value: boolean) =>
      change({ models: value ? [...form.models, id] : form.models.filter((item) => item !== id) }),
    [form.models, change],
  );
  const enabled = new Set(form.models);
  const available = new Set(routes.map((route) => route.id));
  const offline = form.models
    .filter((id) => !available.has(id))
    .map((id) => ({ id, kind: "offline" as const }));
  const match = query.trim().toLowerCase();
  const filtered = [...routes, ...offline].filter((row) => row.id.toLowerCase().includes(match));
  return (
    <View style={css.card}>
      <TextInput {...input} value={query} placeholder={t("gateway.search")} onChangeText={filter} />
      {filtered.length === 0 && <Text style={css.hint}>{t("gateway.empty")}</Text>}
      {filtered.slice(0, limit).map((row) => (
        <ModelRow
          key={row.id}
          model={row}
          panel={panel}
          toggle={toggle}
          checked={enabled.has(row.id)}
        />
      ))}
      {filtered.length > limit && (
        <ActionButton
          theme={theme}
          variant="outline"
          label={t("gateway.more") + " (" + (filtered.length - limit) + ")"}
          onPress={more}
        />
      )}
    </View>
  );
}

type Send = (command: GatewayCommand) => Promise<boolean>;
function KeyRow({
  panel,
  item,
  send,
}: {
  panel: Panel;
  item: GatewayState["keys"][number];
  send: Send;
}) {
  const { css, t, theme, busy } = panel;
  const [confirm, setConfirm] = useState(false);
  const revoke = useCallback(() => {
    if (confirm) void send({ action: "revoke", id: item.id });
    setConfirm((value) => !value);
  }, [confirm, item.id, send]);
  const cancel = useCallback(() => setConfirm(false), []);
  return (
    <View style={css.line}>
      <View style={styles.fill}>
        <Text style={css.title}>{item.name}</Text>
        <Text style={css.hint}>
          {t("gateway.direct")}
          {item.agents ? " + Agent" : ""} · {new Date(item.created).toLocaleDateString()}
        </Text>
      </View>
      <ActionButton
        theme={theme}
        variant={confirm ? "danger" : "outline"}
        disabled={busy}
        label={confirm ? t("gateway.confirm") : t("gateway.revoke")}
        onPress={revoke}
      />
      {confirm && (
        <ActionButton theme={theme} variant="ghost" label={t("account.cancel")} onPress={cancel} />
      )}
    </View>
  );
}
function Keys({ panel, state, send }: { panel: Panel; state: GatewayState; send: Send }) {
  const { css, t, theme, busy, input } = panel;
  const [name, setName] = useState("");
  const [agents, setAgents] = useState(false);
  const issue = useCallback(async () => {
    if (await send({ action: "issue", name, agents })) {
      setAgents(false);
      setName("");
    }
  }, [name, agents, send]);
  return (
    <View style={css.card}>
      <TextInput
        {...input}
        maxLength={48}
        value={name}
        onChangeText={setName}
        placeholder={t("gateway.name")}
      />
      <View style={styles.row}>
        <Text style={css.label}>{t("gateway.allow")}</Text>
        <Switch
          value={agents}
          disabled={busy}
          accessibilityLabel={t("gateway.allow")}
          onValueChange={setAgents}
        />
      </View>
      <Text style={agents ? css.warning : css.hint}>{t("gateway.risk")}</Text>
      <ActionButton
        label={t("gateway.issue")}
        theme={theme}
        icon="Plus"
        disabled={busy || !name.trim() || !!state.secret || state.keys.length >= 64}
        onPress={issue}
      />
      {state.keys.map((item) => (
        <KeyRow key={item.id} item={item} panel={panel} send={send} />
      ))}
    </View>
  );
}

function Status({
  panel,
  host,
  state,
  base,
  refresh,
}: {
  panel: Panel;
  host: string;
  state?: GatewayState;
  base: string;
  refresh: () => void;
}) {
  const { css, t, theme, busy } = panel;
  return (
    <View style={css.card}>
      <View style={styles.row}>
        <View style={styles.fill}>
          <Text style={css.title}>{host}</Text>
          {state && (
            <Text selectable style={css.hint}>
              {base}
            </Text>
          )}
        </View>
        {state && (
          <StatusPill
            label={state.running ? t("gateway.running") : t("gateway.stopped")}
            tone={state.running ? "success" : "muted"}
            theme={theme}
          />
        )}
        <ActionButton
          label={t("manager.refresh")}
          loading={busy}
          icon="RefreshCw"
          theme={theme}
          variant="outline"
          onPress={refresh}
        />
      </View>
      {state && (
        <View style={styles.row}>
          <StatusPill label={"✓ " + state.metrics.success} tone="success" theme={theme} />
          <StatusPill
            label={"× " + state.metrics.failed}
            tone={state.metrics.failed ? "warning" : "muted"}
            theme={theme}
          />
          <Text style={css.hint}>
            {t("gateway.concurrency")} {state.metrics.active}/{state.settings.concurrency}
          </Text>
          {state.metrics.lastStatus > 0 && (
            <Text style={css.hint}>
              HTTP {state.metrics.lastStatus} · {state.metrics.lastMs} ms
            </Text>
          )}
        </View>
      )}
    </View>
  );
}

function Secret({ panel, value, hide }: { panel: Panel; value: string; hide: () => void }) {
  const { css, t, theme, copy } = panel;
  const reveal = useCallback(() => void copy(value, "API Key"), [value, copy]);
  return (
    <View style={css.highlight}>
      <Text style={css.title}>{t("gateway.once")}</Text>
      <Text selectable style={css.hint}>
        {value}
      </Text>
      <View style={styles.row}>
        <ActionButton label={t("gateway.copy")} icon="Copy" theme={theme} onPress={reveal} />
        <ActionButton label={t("guide.close")} theme={theme} variant="outline" onPress={hide} />
      </View>
    </View>
  );
}

function Editor({
  panel,
  form,
  change,
  state,
  base,
  send,
  invalid,
}: Controls & { state: GatewayState; base: string; send: Send; invalid: () => void }) {
  const { css, t, busy, theme } = panel;
  const [tab, setTab] = useState<Tab>("settings");
  const settings = useCallback(() => setTab("settings"), []);
  const keys = useCallback(() => setTab("keys"), []);
  const models = useCallback(() => setTab("models"), []);
  const save = useCallback(() => {
    const parsed = gatewaySettings.safeParse({
      ...form,
      port: Number(form.port),
      rpm: Number(form.rpm),
      timeout: Number(form.timeout),
      concurrency: Number(form.concurrency),
      origins: form.origins.split(/[,，\s]+/).filter(Boolean),
    });
    if (!parsed.success) {
      invalid();
      return;
    }
    void send({ action: "save", settings: parsed.data });
  }, [form, send, invalid]);
  const dirty = JSON.stringify(form) !== JSON.stringify(draft(state.settings));
  const available = new Set(state.routes.map((route) => route.id));
  const model = state.settings.models.find((id) => available.has(id));
  return (
    <>
      <View style={styles.row}>
        <ActionButton
          label={t("gateway.settings")}
          theme={theme}
          disabled={busy}
          variant={tab === "settings" ? "primary" : "outline"}
          onPress={settings}
        />
        <ActionButton
          label={t("gateway.models") + " · " + form.models.length}
          theme={theme}
          disabled={busy}
          variant={tab === "models" ? "primary" : "outline"}
          onPress={models}
        />
        <ActionButton
          label={t("gateway.keys") + " · " + state.keys.length}
          theme={theme}
          disabled={busy}
          variant={tab === "keys" ? "primary" : "outline"}
          onPress={keys}
        />
      </View>
      {(dirty || state.problem === "port") && (
        <View style={styles.row}>
          {dirty && <Text style={css.warning}>{t("gateway.pending")}</Text>}
          <ActionButton
            size="md"
            variant="primary"
            label={t("gateway.save")}
            loading={busy}
            theme={theme}
            onPress={save}
          />
        </View>
      )}
      {tab === "settings" && (
        <Connection panel={panel} form={form} change={change} base={base} model={model} />
      )}
      {tab === "models" && (
        <Models panel={panel} form={form} change={change} routes={state.routes} />
      )}
      {tab === "keys" && <Keys panel={panel} state={state} send={send} />}
    </>
  );
}

export function GatewayModal({
  theme,
  host,
  onClose,
}: {
  theme: PluginTheme;
  host: string;
  onClose: () => void;
}) {
  const rpc = useRpc(gatewayRpc);
  const toast = useToast();
  const [state, setState] = useState<GatewayState>();
  const [form, setForm] = useState<Form>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const panel = usePanel(theme, busy);
  const { css, t } = panel;
  const change = useCallback(
    (patch: Partial<Form>) => setForm((old) => old && { ...old, ...patch }),
    [],
  );
  const invalid = useCallback(() => setError(t("gateway.invalid")), [t]);
  const hide = useCallback(() => setState((old) => old && { ...old, secret: undefined }), []);
  const close = useCallback(
    (open: boolean) => {
      if (!open && !busy) onClose();
    },
    [busy, onClose],
  );
  const send = useCallback(
    async (command: GatewayCommand) => {
      setBusy(true);
      setError("");
      try {
        const result = await rpc(command);
        setState(result);
        const saved = command.action === "save" && result.problem !== "port";
        setForm((old) => (!old || saved ? draft(result.settings) : old));
        if (saved) toast.show(t("gateway.saved"), { variant: "success" });
        return true;
      } catch {
        setError(t("gateway.failed"));
        return false;
      } finally {
        setBusy(false);
      }
    },
    [rpc, t, toast],
  );
  const refresh = useCallback(() => void send({ action: "status" }), [send]);
  const initial = useRef(refresh);
  useEffect(() => {
    initial.current();
  }, []);
  const base = "http://127.0.0.1:" + state?.settings.port + "/v1";
  let issue = error;
  if (!issue && state?.problem)
    issue = state.problem === "port" ? t("gateway.busy") : t("gateway.failed");
  return (
    <Modal open title={t("gateway.title")} onOpenChange={close}>
      <Modal.Content style={css.surface}>
        <View style={styles.stack}>
          <Status panel={panel} host={host} base={base} state={state} refresh={refresh} />
          {issue ? (
            <Text accessibilityRole="alert" style={css.error}>
              {issue}
            </Text>
          ) : null}
          {state?.secret && <Secret panel={panel} value={state.secret} hide={hide} />}
          {form && state && (
            <Editor
              panel={panel}
              form={form}
              state={state}
              base={base}
              send={send}
              change={change}
              invalid={invalid}
            />
          )}
        </View>
      </Modal.Content>
    </Modal>
  );
}

export function GatewayLauncher({
  theme,
  host,
  local,
  disabled,
}: {
  theme: PluginTheme;
  host: string;
  local: boolean;
  disabled: boolean;
}) {
  const { t } = useTranslation(messages);
  const [visible, setVisible] = useState(false);
  const open = useCallback(() => setVisible(true), []);
  const close = useCallback(() => setVisible(false), []);
  useEffect(() => {
    if (!local) setVisible(false);
  }, [local]);
  if (!local) return null;
  return (
    <>
      <ActionButton
        grid
        label={t("gateway.title")}
        icon="Server"
        variant="secondary"
        size="md"
        disabled={disabled}
        theme={theme}
        onPress={open}
      />
      {visible && <GatewayModal theme={theme} host={host} onClose={close} />}
    </>
  );
}
