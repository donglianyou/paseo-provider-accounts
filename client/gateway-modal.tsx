import type { PluginTheme } from "@getpaseo/plugin";
import { useHosts, useRpc, useTranslation } from "@getpaseo/plugin/client";
import { Modal, TextInput, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useState, useCallback, useRef, useMemo } from "react";
import { StyleSheet, Switch, Text, View } from "react-native";
import {
  channels,
  type Channel,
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
type Tab = "guide" | "settings" | "models" | "keys";
interface Model {
  id: string;
  hostId?: string;
  kind: GatewayState["routes"][number]["kind"] | "offline";
}

function usePanel(theme: PluginTheme, busy: boolean, hostId: string) {
  const hosts = useHosts().filter((host) => host.serverId !== hostId);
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
      example: {
        ...styles.hint,
        color: c.foreground,
        backgroundColor: c.surface1,
        borderRadius: 10,
        padding: 12,
      },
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
  return { theme, busy, t, css, copy, input, hosts };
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
  proxy,
}: Controls & { base: string; model?: string; proxy?: boolean }) {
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
      "curl -N '" +
        base.replaceAll("'", "'\\''") +
        "/chat/completions' -H \"Authorization: Bearer $PASEO_GATEWAY_KEY\" -H 'Content-Type: application/json' -d '" +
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
      <Text style={css.hint}>{proxy ? t("gateway.proxy") : t("gateway.scope")}</Text>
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
  model: { id, kind, hostId },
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
        <Text style={css.hint}>
          {hostId
            ? (panel.hosts.find((h) => h.serverId === hostId)?.label || hostId.slice(0, 12)) + " · "
            : ""}
          {labels[kind]}
        </Text>
      </View>
      <ActionButton label={t("gateway.copy")} theme={theme} variant="ghost" onPress={copyId} />
      <Switch accessibilityLabel={id} disabled={busy} value={checked} onValueChange={select} />
    </View>
  );
}

function PeerPicker({
  panel,
  form,
  change,
  routes,
}: Controls & { routes: GatewayState["routes"] }) {
  const { css, t, hosts } = panel;
  const selected = form.hosts ?? [];
  const update = useCallback(
    (id: string) => {
      const current = form.hosts ?? [];
      if (!current.includes(id)) {
        change({ hosts: [...current, id] });
        return;
      }
      const removed = new Set(
        routes.filter((route) => route.hostId === id).map((route) => route.id),
      );
      change({
        hosts: current.filter((host) => host !== id),
        models: form.models.filter((model) => !removed.has(model)),
      });
    },
    [form, change, routes],
  );
  const ids = [...new Set([...hosts.map((host) => host.serverId), ...selected])];
  if (!ids.length) return null;
  return (
    <View style={css.card}>
      <Text style={css.title}>{t("gateway.peers")}</Text>
      <Text style={css.hint}>{t("gateway.peerHelp")}</Text>
      <View style={styles.row}>
        {ids.map((id) => {
          const peer = hosts.find((h) => h.serverId === id);
          const count = routes.filter((route) => route.hostId === id).length;
          const label =
            (peer?.label || id.slice(0, 12)) +
            " · " +
            (peer?.status === "online" ? count : t("gateway.offline"));
          return (
            <Choice
              panel={panel}
              key={id}
              value={id}
              label={label}
              selected={selected.includes(id)}
              pick={update}
              icon="Monitor"
            />
          );
        })}
      </View>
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

function channelName(panel: Panel, id: Channel) {
  if (id === "desktop" || id === "extension") return panel.t(`gateway.${id}`);
  return id.toUpperCase();
}

function Choice<T extends string | number>({
  panel,
  value,
  label,
  selected,
  pick,
  grid = false,
  icon,
}: {
  panel: Panel;
  value: T;
  label: string;
  selected: boolean;
  pick: (value: T) => void;
  grid?: boolean;
  icon?: string;
}) {
  const select = useCallback(() => pick(value), [pick, value]);
  return (
    <ActionButton
      theme={panel.theme}
      label={label}
      icon={icon}
      grid={grid}
      variant={selected ? "primary" : "outline"}
      disabled={panel.busy}
      onPress={select}
    />
  );
}

const channelIcons = {
  api: "Globe",
  mcp: "Wrench",
  acp: "Code",
  sdk: "Braces",
  desktop: "Monitor",
  extension: "Puzzle",
};
function ChannelChoices({
  panel,
  selected,
  pick,
  grid = false,
}: {
  panel: Panel;
  selected: Channel[];
  pick: (id: Channel) => void;
  grid?: boolean;
}) {
  return (
    <View style={styles.row}>
      {channels.map((id) => (
        <Choice
          panel={panel}
          key={id}
          value={id}
          icon={channelIcons[id]}
          label={channelName(panel, id)}
          selected={selected.includes(id)}
          pick={pick}
          grid={grid}
        />
      ))}
    </View>
  );
}

function Guide({
  panel,
  root,
  channel,
  select,
  authorize,
}: {
  panel: Panel;
  root: string;
  channel: Channel;
  select: (value: Channel) => void;
  authorize: () => void;
}) {
  const { theme, css, t, copy } = panel;
  const address = {
    api: root + "/v1",
    mcp: root + "/mcp",
    acp: root,
    sdk: root,
    desktop: root,
    extension: root,
  }[channel];
  const examples = {
    api:
      "curl -sS '" +
      (root + "/v1/models").replaceAll("'", "'\\''") +
      '\' -H "Authorization: Bearer $PASEO_GATEWAY_KEY"',
    mcp: JSON.stringify(
      { type: "http", url: root + "/mcp", headers: { Authorization: "Bearer <MCP_KEY>" } },
      null,
      2,
    ),
    acp: "node /path/to/connect/acp.mjs\nPASEO_GATEWAY_URL=" + root + "\nPASEO_GATEWAY_KEY=<KEY>",
    sdk:
      'import { createGateway } from "./connect/sdk.mjs";\nconst ai = createGateway({\n  url: "' +
      root +
      '",\n  key: process.env.PASEO_GATEWAY_KEY\n});\nconsole.log(await ai.models());',
    desktop: "cd connect/desktop\nnpm ci\nnpm start",
    extension: "connect/extension   ·   Ctrl / ⌘ + Shift + Y",
  };
  const example = examples[channel];
  const selected = useMemo(() => [channel], [channel]);
  const copyAddress = useCallback(() => void copy(address, "URL"), [address, copy]);
  const copyExample = useCallback(
    () => void copy(example, channel.toUpperCase()),
    [example, channel, copy],
  );
  const source = useCallback(
    () =>
      void copy(
        "https://github.com/donglianyou/paseo-provider-accounts/tree/main/connect",
        "GitHub",
      ),
    [copy],
  );
  return (
    <View style={css.card}>
      <Text style={css.hint}>{t("gateway.setup")}</Text>
      <ChannelChoices grid panel={panel} selected={selected} pick={select} />
      <View style={css.line}>
        <Text style={css.label}>{channelName(panel, channel)}</Text>
        <ActionButton
          theme={theme}
          label={t("gateway.configure")}
          variant="secondary"
          icon="Key"
          onPress={authorize}
        />
      </View>
      <Text style={css.hint}>{t(`gateway.${channel}Help`)}</Text>
      <View style={styles.row}>
        <View style={styles.fill}>
          <Text selectable style={css.title}>
            {address}
          </Text>
        </View>
        <ActionButton
          icon="Copy"
          label={t("gateway.copy")}
          theme={theme}
          variant="outline"
          onPress={copyAddress}
        />
      </View>
      <Text selectable style={css.example}>
        {example}
      </Text>
      <View style={styles.row}>
        <ActionButton
          theme={theme}
          variant="outline"
          label={t("gateway.example")}
          icon="Copy"
          onPress={copyExample}
        />
        {channel !== "api" && channel !== "mcp" && (
          <ActionButton theme={theme} variant="ghost" label={t("gateway.files")} onPress={source} />
        )}
      </View>
    </View>
  );
}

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
  const [expanded, setExpanded] = useState(false);
  const expand = useCallback(() => setExpanded(true), []);
  const revoke = useCallback(() => {
    if (confirm) void send({ action: "revoke", id: item.id });
    setConfirm((value) => !value);
  }, [confirm, item.id, send]);
  const cancel = useCallback(() => setConfirm(false), []);
  const expired = item.expiresAt !== undefined && item.expiresAt <= Date.now();
  const expiry = item.expiresAt
    ? t("gateway.expires") + " " + new Date(item.expiresAt).toLocaleDateString()
    : t("gateway.forever");
  return (
    <View style={css.line}>
      <View style={styles.fill}>
        <Text style={css.title}>{item.name}</Text>
        <Text style={css.hint}>
          {(item.channels ?? ["api"]).map((id) => channelName(panel, id)).join(" · ")}
          {item.agents ? " + Agent" : ""}
        </Text>
        <Text style={expired ? css.warning : css.hint}>
          {expired ? t("gateway.expired") : expiry} · {t("gateway.requests")} {item.calls ?? 0}
        </Text>
        {item.lastUsed !== undefined && (
          <Text style={css.hint}>
            {t("gateway.lastUsed")} · {new Date(item.lastUsed).toLocaleString()}
          </Text>
        )}
        <Text selectable style={css.hint}>
          {item.models
            ? (expanded ? item.models : item.models.slice(0, 3)).join(", ")
            : t("gateway.allModels")}
        </Text>
        {!expanded && item.models && item.models.length > 3 && (
          <ActionButton
            theme={theme}
            label={t("gateway.more") + " (" + (item.models.length - 3) + ")"}
            variant="ghost"
            onPress={expand}
          />
        )}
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

function GrantScope({
  panel,
  routes,
  models,
  setModels,
  all,
  setAll,
}: {
  panel: Panel;
  routes: Model[];
  models: string[];
  setModels: (models: string[]) => void;
  all: boolean;
  setAll: (v: boolean) => void;
}) {
  const { css, t, theme, busy, input } = panel;
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(5);
  const toggle = useCallback(
    (id: string, value: boolean) =>
      setModels(value ? [...models, id] : models.filter((item) => item !== id)),
    [models, setModels],
  );
  const more = useCallback(() => setLimit((old) => old + 15), []);
  const visible = routes.filter((r) => r.id.toLowerCase().includes(query.trim().toLowerCase()));
  return (
    <>
      <View style={css.line}>
        <Text style={css.label}>{t("gateway.allModels")}</Text>
        <Switch
          accessibilityLabel={t("gateway.allModels")}
          disabled={busy}
          value={all}
          onValueChange={setAll}
        />
      </View>
      {!all && (
        <>
          <Text style={css.hint}>
            {t("gateway.specific")} · {routes.filter((r) => models.includes(r.id)).length} /{" "}
            {routes.length}
          </Text>
          {routes.length > 5 && (
            <TextInput
              {...input}
              value={query}
              placeholder={t("gateway.search")}
              onChangeText={setQuery}
            />
          )}
          {!visible.length && <Text style={css.warning}>{t("gateway.empty")}</Text>}
          {visible.slice(0, limit).map((row) => (
            <ModelRow
              panel={panel}
              key={row.id}
              model={row}
              checked={models.includes(row.id)}
              toggle={toggle}
            />
          ))}
          {visible.length > limit && (
            <ActionButton theme={theme} label={t("gateway.more")} onPress={more} />
          )}
        </>
      )}
    </>
  );
}

function Keys({
  panel,
  state,
  send,
  channel,
}: {
  panel: Panel;
  state: GatewayState;
  send: Send;
  channel: Channel;
}) {
  const { css, t, theme, busy, input } = panel;
  const [name, setName] = useState("");
  const [agents, setAgents] = useState(false);
  const [scope, setScope] = useState<Channel[]>([channel]);
  const [days, setDays] = useState(30);
  const [models, setModels] = useState<string[]>([]);
  const [all, setAll] = useState(false);
  const changeChannel = useCallback(
    (id: Channel) =>
      setScope((old) => (old.includes(id) ? old.filter((c) => c !== id) : [...old, id])),
    [],
  );
  const canRun = scope.some((c) => c !== "extension");
  const routes = useMemo(() => {
    const enabled = new Set(state.settings.models);
    return state.routes.filter(
      (route) => enabled.has(route.id) && (route.kind !== "agent" || (canRun && agents)),
    );
  }, [state, agents, canRun]);
  const selected = useMemo(
    () => routes.filter((r) => models.includes(r.id)).map((r) => r.id),
    [models, routes],
  );
  const issue = useCallback(async () => {
    if (
      await send({
        action: "issue",
        name,
        agents: canRun && agents,
        channels: scope,
        days: days || undefined,
        models: all ? undefined : selected,
      })
    ) {
      setAgents(false);
      setName("");
      setModels([]);
      setAll(false);
    }
  }, [name, agents, canRun, scope, days, all, selected, send]);
  const disabled =
    busy ||
    !scope.length ||
    !name.trim() ||
    !!state.secret ||
    state.keys.length >= 64 ||
    (!all && !selected.length);
  return (
    <>
      {state.keys.length > 0 && (
        <View style={css.card}>
          <Text style={css.title}>
            {t("gateway.keys")} · {state.keys.length}
          </Text>
          {state.keys.map((item) => (
            <KeyRow key={item.id} item={item} panel={panel} send={send} />
          ))}
        </View>
      )}
      <View style={css.card}>
        <Text style={css.title}>{t("gateway.issue")}</Text>
        <TextInput
          {...input}
          accessibilityLabel={t("gateway.name")}
          maxLength={48}
          value={name}
          onChangeText={setName}
          placeholder={t("gateway.name")}
        />
        <Text style={css.hint}>{t("gateway.channels")}</Text>
        <ChannelChoices panel={panel} selected={scope} pick={changeChannel} />
        <Text style={css.hint}>{t("gateway.duration")}</Text>
        <View style={styles.row}>
          {[7, 30, 90, 0].map((n) => (
            <Choice
              panel={panel}
              value={n}
              key={n}
              label={n ? t("gateway.days", { n }) : t("gateway.forever")}
              selected={n === days}
              pick={setDays}
            />
          ))}
        </View>
        {canRun && (
          <View style={css.line}>
            <Text style={css.label}>{t("gateway.allow")}</Text>
            <Switch
              value={agents}
              disabled={busy}
              accessibilityLabel={t("gateway.allow")}
              onValueChange={setAgents}
            />
          </View>
        )}
        {canRun && agents && <Text style={css.warning}>{t("gateway.risk")}</Text>}
        <GrantScope
          panel={panel}
          routes={routes}
          models={models}
          setModels={setModels}
          all={all}
          setAll={setAll}
        />
        <ActionButton
          label={t("gateway.issue")}
          theme={theme}
          icon="Plus"
          variant="primary"
          disabled={disabled}
          onPress={issue}
        />
      </View>
    </>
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
  const [tab, setTab] = useState<Tab>("guide");
  const [channel, setChannel] = useState<Channel>("api");
  const guide = useCallback(() => setTab("guide"), []);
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
  if (state.secret) return null;
  const dirty = JSON.stringify(form) !== JSON.stringify(draft(state.settings));
  const available = new Set(state.routes.map((route) => route.id));
  const model = state.settings.models.find((id) => available.has(id));
  return (
    <>
      <View style={styles.row}>
        <ActionButton
          label={t("gateway.guide")}
          theme={theme}
          disabled={busy}
          variant={tab === "guide" ? "primary" : "outline"}
          onPress={guide}
        />
        <ActionButton
          label={t("gateway.settings")}
          theme={theme}
          disabled={busy}
          variant={tab === "settings" ? "primary" : "outline"}
          onPress={settings}
        />
        <ActionButton
          label={t("gateway.models")}
          theme={theme}
          disabled={busy}
          variant={tab === "models" ? "primary" : "outline"}
          onPress={models}
        />
        <ActionButton
          label={t("gateway.keys")}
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
      {tab === "guide" && (
        <Guide panel={panel} root={base} channel={channel} select={setChannel} authorize={keys} />
      )}
      {tab === "settings" && (
        <Connection
          panel={panel}
          form={form}
          change={change}
          base={base + "/v1"}
          model={model}
          proxy={state.proxyMode}
        />
      )}
      {tab === "models" && (
        <>
          <PeerPicker panel={panel} form={form} change={change} routes={state.routes} />
          <Models panel={panel} form={form} change={change} routes={state.routes} />
        </>
      )}
      {tab === "keys" && <Keys panel={panel} state={state} send={send} channel={channel} />}
    </>
  );
}

export function GatewayModal({
  theme,
  host,
  hostId,
  onClose,
}: {
  theme: PluginTheme;
  host: string;
  hostId: string;
  onClose: () => void;
}) {
  const rpc = useRpc(gatewayRpc);
  const toast = useToast();
  const [state, setState] = useState<GatewayState>();
  const [form, setForm] = useState<Form>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const panel = usePanel(theme, busy, hostId);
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
  const initial = useRef(send);
  useEffect(() => {
    void initial.current({ action: "status", cached: true });
  }, []);
  const base = state?.publicUrl ?? "http://127.0.0.1:" + state?.settings.port;
  let issue = error;
  if (!issue && state?.problem)
    issue = state.problem === "port" ? t("gateway.busy") : t("gateway.failed");
  return (
    <Modal open title={t("gateway.title")} onOpenChange={close}>
      <Modal.Content style={css.surface}>
        <View style={styles.stack}>
          {!state?.secret && (
            <Status panel={panel} host={host} base={base} state={state} refresh={refresh} />
          )}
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
  hostId,
  local,
  disabled,
}: {
  theme: PluginTheme;
  host: string;
  hostId: string;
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
      {visible && <GatewayModal theme={theme} host={host} hostId={hostId} onClose={close} />}
    </>
  );
}
