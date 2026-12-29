import type { PluginTheme } from "@getpaseo/plugin";
import type { ReactElement, ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import zhCN from "./locales/zh-CN.json";

const {
  hookState,
  depsEqual,
  resetHooks,
  Modal,
  Icon,
  ScrollView,
  TextInput,
  ActivityIndicator,
  Pressable,
  Switch,
  Text,
  View,
} = vi.hoisted(() => {
  const state = {
    values: [] as unknown[],
    effectDeps: [] as Array<readonly unknown[] | undefined>,
    pendingEffects: [] as Array<() => void>,
    cursor: 0,
  };
  const eq = (prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined) => {
    if (!prev || !next || prev.length !== next.length) return false;
    return prev.every((value, idx) => Object.is(value, next[idx]));
  };
  const reset = () => {
    state.values = [];
    state.effectDeps = [];
    state.pendingEffects = [];
    state.cursor = 0;
  };
  const ModalContent = (_props: Record<string, unknown>): null => null;
  return {
    hookState: state,
    depsEqual: eq,
    resetHooks: reset,
    Modal: Object.assign((_props: Record<string, unknown>): null => null, { Content: ModalContent }),
    Icon: (_props: Record<string, unknown>): null => null,
    ScrollView: (_props: Record<string, unknown>): null => null,
    TextInput: (_props: Record<string, unknown>): null => null,
    ActivityIndicator: (_props: Record<string, unknown>): null => null,
    Pressable: (_props: Record<string, unknown>): null => null,
    Switch: (_props: Record<string, unknown>): null => null,
    Text: (_props: Record<string, unknown>): null => null,
    View: (_props: Record<string, unknown>): null => null,
  };
});

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const idx = hookState.cursor++;
      if (!(idx in hookState.values)) {
        hookState.values[idx] = typeof initial === "function" ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const prev = hookState.values[idx] as T;
        hookState.values[idx] =
          typeof next === "function" ? (next as (prev: T) => T)(prev) : next;
      };
      return [hookState.values[idx] as T, setState] as const;
    },
    useRef<T>(initial: T) {
      const idx = hookState.cursor++;
      if (!(idx in hookState.values)) {
        hookState.values[idx] = { current: initial };
      }
      return hookState.values[idx] as { current: T };
    },
    useMemo<T>(factory: () => T, deps?: readonly unknown[]) {
      const idx = hookState.cursor++;
      const entry = hookState.values[idx] as { value: T; deps?: readonly unknown[] } | undefined;
      if (!entry || !depsEqual(entry.deps, deps)) {
        const value = factory();
        hookState.values[idx] = { value, deps };
        return value;
      }
      return entry.value;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]) {
      const idx = hookState.cursor++;
      const entry = hookState.values[idx] as { value: T; deps?: readonly unknown[] } | undefined;
      if (!entry || !depsEqual(entry.deps, deps)) {
        hookState.values[idx] = { value: fn, deps };
        return fn;
      }
      return entry.value;
    },
    useEffect(effect: () => void, deps?: readonly unknown[]) {
      const idx = hookState.cursor++;
      const prevDeps = hookState.effectDeps[idx];
      if (!deps || !depsEqual(prevDeps, deps)) {
        hookState.effectDeps[idx] = deps;
        hookState.pendingEffects.push(effect);
      }
    },
  };
});

function lookupZh(key: string, params?: Record<string, unknown>): string {
  const parts = key.split(".");
  let current: unknown = zhCN;
  for (const part of parts) {
    current =
      current && typeof current === "object"
        ? (current as Record<string, unknown>)[part]
        : undefined;
  }
  const template = typeof current === "string" ? current : key;
  if (!params) return template;
  return template.replace(/{{(\w+)}}/g, (_, name: string) => String(params[name] ?? ""));
}

vi.mock("@getpaseo/plugin/client", () => ({
  getPaseoClient: vi.fn(),
  defineTranslations: <T>(input: T) => input,
  useTranslation: () => ({ t: lookupZh, locale: "zh-CN" }),
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  Modal,
  Icon,
  ScrollView,
  TextInput,
}));

vi.mock("react-native", () => ({
  ActivityIndicator,
  Pressable,
  Switch,
  Text,
  View,
  StyleSheet: {
    create: <T extends Record<string, unknown>>(styles: T) => styles,
  },
}));

import {
  DeploymentError,
  EditAccountModal,
  type EditAccountModalProps,
} from "./edit-account-modal";
import { ModelModal } from "./model-modal";
import { fetchAccountModels, saveAccountModels } from "./model-management";
vi.mock("./model-management", () => ({ fetchAccountModels: vi.fn(), saveAccountModels: vi.fn() }));
import { getPaseoClient } from "@getpaseo/plugin/client";
import { CodexPairingRequired } from "./codex-paseo-link";
import { ActionButton } from "./ui-kit";

const theme = {
  colors: {
    surface0: "#101010",
    surface1: "#181818",
    surface2: "#222222",
    border: "#333333",
    foreground: "#ffffff",
    foregroundMuted: "#aaaaaa",
    accent: "#22c55e",
    accentForeground: "#000000",
    statusSuccess: "#22c55e",
    statusWarning: "#f59e0b",
    statusDanger: "#ef4444",
  },
} as unknown as PluginTheme;

function isReactElement(node: unknown): node is ReactElement<Record<string, unknown>> {
  return Boolean(node && typeof node === "object" && "type" in node && "props" in node);
}

function collectText(node: ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join("");
  if (isReactElement(node)) {
    return collectText(node.props.children as ReactNode);
  }
  return "";
}

function findAll(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  out: Array<ReactElement<Record<string, unknown>>> = [],
): Array<ReactElement<Record<string, unknown>>> {
  if (node == null || typeof node === "boolean" || typeof node === "string" || typeof node === "number") {
    return out;
  }
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, out);
    return out;
  }
  if (isReactElement(node)) {
    if (predicate(node)) out.push(node);
    findAll(node.props.children as ReactNode, predicate, out);
  }
  return out;
}

function renderModal(props: EditAccountModalProps): ReactElement<Record<string, unknown>> {
  let tree!: ReactElement<Record<string, unknown>>;
  for (let pass = 0; pass < 5; pass++) {
    hookState.cursor = 0;
    hookState.pendingEffects = [];
    tree = EditAccountModal(props) as ReactElement<Record<string, unknown>>;
    const effects = hookState.pendingEffects.splice(0);
    if (effects.length === 0) break;
    for (const effect of effects) effect();
  }
  return tree;
}

function makeProps(overrides: Partial<EditAccountModalProps> = {}): EditAccountModalProps {
  return {
    open: true,
    editing: null,
    deployMode: false,
    initialKind: "codex-official",
    initialAntigravityMode: "google-oauth",
    initialDomesticPreset: "trae",
    existingAccountIds: new Set(["codex", "claude", "antigravity"]),
    hosts: [
      {
        serverId: "srv_idc",
        label: "IDC美国服务器",
        status: "online",
      } as EditAccountModalProps["hosts"][number],
    ],
    activeHostId: "srv_idc",
    targetHostLabel: "IDC美国服务器",
    supportsDirectLogin: true,
    preferDeviceLogin: true,
    detectedProxy: null,
    savedLanProxy: null,
    suggestedNextCodexId: "codex-official-2",
    suggestedNextClaudeId: "claude-official",
    suggestedNextAntigravityId: "antigravity-official",
    hostHome: "/root",
    saving: false,
    theme,
    onDiscoverModels: async () => ({ models: [], sourceUrl: "", note: "" }),
    onClose: vi.fn(),
    onSubmit: vi.fn(async () => {}),
    ...overrides,
  };
}

afterEach(() => {
  resetHooks();
  vi.mocked(getPaseoClient).mockReset();
  vi.clearAllMocks();
});

describe("EditAccountModal save state and selection stability", () => {
  it("stays on Antigravity, shows saving state, and locks all controls when saving triggers a parent rerender", async () => {
    let resolveSubmit!: () => void;
    const onSubmit = vi.fn<EditAccountModalProps["onSubmit"]>(
      () =>
        new Promise<void>((resolve) => {
          resolveSubmit = resolve;
        }),
    );
    const onClose = vi.fn();
    const baseProps = makeProps({ onSubmit, onClose });

    let tree = renderModal(baseProps);

    // Select Antigravity account type.
    const antigravityTile = findAll(
      tree,
      (el) => el.type === Pressable && collectText(el).includes("Antigravity 账号"),
    )[0];
    expect(antigravityTile).toBeDefined();
    (antigravityTile!.props.onPress as () => void)();

    tree = renderModal(baseProps);
    expect(collectText(tree)).toContain("Antigravity 接入方式");

    // Click primary Save button.
    const saveButton = findAll(
      tree,
      (el) => el.type === ActionButton && el.props.variant === "primary",
    )[0];
    expect(saveButton).toBeDefined();
    const savePromise = (saveButton!.props.onPress as () => Promise<void>)();

    // Parent updates saving=true and passes fresh prop references (like inline onDiscoverModels).
    tree = renderModal({
      ...baseProps,
      saving: true,
      existingAccountIds: new Set(["codex", "claude", "antigravity"]),
      onDiscoverModels: async () => ({ models: [], sourceUrl: "", note: "" }),
    });

    // Must remain on Antigravity (not jump back to Codex).
    expect(collectText(tree)).toContain("Antigravity 接入方式");
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({
      kind: "antigravity",
      antigravityMode: "google-oauth",
    });

    // Must show saving notice and saving button state.
    expect(collectText(tree)).toContain(zhCN.editor.savingNotice);
    const savingPrimaryBtn = findAll(
      tree,
      (el) => el.type === ActionButton && el.props.variant === "primary",
    )[0];
    expect(savingPrimaryBtn!.props.loading).toBe(true);
    expect(savingPrimaryBtn!.props.disabled).toBe(true);
    expect(savingPrimaryBtn!.props.loadingLabel).toBe(zhCN.editor.saving);

    // Cancel button and modal dismiss must be blocked while saving.
    const cancelBtn = findAll(
      tree,
      (el) => el.type === ActionButton && el.props.variant === "outline",
    )[0];
    expect(cancelBtn!.props.disabled).toBe(true);
    (cancelBtn!.props.onPress as () => void)();
    (tree.props.onOpenChange as (next: boolean) => void)(false);
    expect(onClose).not.toHaveBeenCalled();

    // Form fields wrapper must disable pointer events, and all controls must be locked.
    const lockedWrapper = findAll(
      tree,
      (el) => el.type === View && el.props.pointerEvents === "none",
    );
    expect(lockedWrapper.length).toBeGreaterThan(0);

    for (const pressable of findAll(tree, (el) => el.type === Pressable)) {
      expect(pressable.props.disabled).toBe(true);
    }
    for (const input of findAll(tree, (el) => el.type === TextInput)) {
      expect(input.props.editable).toBe(false);
    }
    for (const sw of findAll(tree, (el) => el.type === Switch)) {
      expect(sw.props.disabled).toBe(true);
    }

    // Attempting to click Codex tile while saving must not switch away from Antigravity.
    const codexTile = findAll(
      tree,
      (el) => el.type === Pressable && collectText(el).includes("Codex 官方账号"),
    )[0];
    (codexTile!.props.onPress as () => void)();
    tree = renderModal({ ...baseProps, saving: true });
    expect(collectText(tree)).toContain("Antigravity 接入方式");

    resolveSubmit();
    await savePromise;
  });

  it("preserves Antigravity selection and error message when saving fails, and resets only after reopening", async () => {
    const onSubmit = vi.fn(async () => {
      throw new Error("Remote host unreachable");
    });
    const baseProps = makeProps({ onSubmit });

    let tree = renderModal(baseProps);
    const antigravityTile = findAll(
      tree,
      (el) => el.type === Pressable && collectText(el).includes("Antigravity 账号"),
    )[0];
    (antigravityTile!.props.onPress as () => void)();
    tree = renderModal(baseProps);

    const saveButton = findAll(
      tree,
      (el) => el.type === ActionButton && el.props.variant === "primary",
    )[0];
    await (saveButton!.props.onPress as () => Promise<void>)();

    // Parent finishes saving=false with a new inline callback reference.
    tree = renderModal({
      ...baseProps,
      saving: false,
      onDiscoverModels: async () => ({ models: [], sourceUrl: "", note: "" }),
    });

    expect(collectText(tree)).toContain("Antigravity 接入方式");
    expect(collectText(tree)).toContain("Remote host unreachable");

    // Closing and reopening resets cleanly to initialKind (Codex).
    renderModal({ ...baseProps, open: false, saving: false });
    tree = renderModal({ ...baseProps, open: true, saving: false });
    expect(collectText(tree)).not.toContain("Antigravity 接入方式");
    expect(collectText(tree)).not.toContain("Remote host unreachable");
  });

  it("shows cross-host Codex sharing notice and submits all online hosts when creating a new Codex official account with Select All", async () => {
    const onSubmit = vi.fn<EditAccountModalProps["onSubmit"]>(async () => {});
    const multiHostProps = makeProps({
      onSubmit,
      hosts: [
        { serverId: "srv_idc", label: "IDC美国服务器", status: "online" },
        { serverId: "srv_mac", label: "Mac Mini", status: "online" },
        { serverId: "srv_win", label: "windows-dev", status: "online" },
      ] as EditAccountModalProps["hosts"],
      activeHostId: "srv_idc",
      targetHostLabel: "IDC美国服务器",
    });

    let tree = renderModal(multiHostProps);

    const windowsTarget = () =>
      findAll(tree, (el) => el.type === Pressable && collectText(el) === "windows-dev")[0];
    expect(windowsTarget()?.props.accessibilityState).toMatchObject({ selected: false });

    // Fill account label.
    const labelInput = findAll(
      tree,
      (el) => el.type === TextInput && typeof el.props.value === "string" && el.props.onChangeText != null,
    )[0];
    expect(labelInput).toBeDefined();
    (labelInput!.props.onChangeText as (v: string) => void)("Codex zhangjian");
    tree = renderModal(multiHostProps);

    // Click "全选全部 (3)" to deploy to all hosts.
    const selectAllBtn = findAll(
      tree,
      (el) => el.type === Pressable && collectText(el).includes("全选全部 (3)"),
    )[0];
    expect(selectAllBtn).toBeDefined();
    (selectAllBtn!.props.onPress as () => void)();
    tree = renderModal(multiHostProps);

    expect(windowsTarget()?.props.accessibilityState).toMatchObject({ selected: true });

    // Modal should show cross-host Codex sharing banner for IDC美国服务器.
    expect(collectText(tree)).toContain("Codex 免 VPN 跨主机下发（模型来源：IDC美国服务器）");

    const [fallback] = findAll(tree, (el) =>
      el.type === Switch && el.props.accessibilityLabel === "模型繁忙时临时切换",
    );
    expect(fallback?.props.value).toBe(true);
    (fallback!.props.onValueChange as (value: boolean) => void)(false);
    tree = renderModal(multiHostProps);

    // Submit.
    const saveButton = findAll(
      tree,
      (el) => el.type === ActionButton && el.props.variant === "primary",
    )[0];
    expect(saveButton).toBeDefined();
    await (saveButton!.props.onPress as () => Promise<void>)();

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({
      mode: "create",
      kind: "codex-official",
      codexCapacityFallback: false,
      label: "Codex zhangjian",
    });
    expect(onSubmit.mock.calls[0]?.[1]).toMatchObject({
      targetServerIds: ["srv_idc", "srv_mac", "srv_win"],
      postCreateLogin: "device",
    });
  });

  it("scopes Codex pairing to the selected targets and keeps credentials out of the account", async () => {
    const onSubmit = vi.fn<EditAccountModalProps["onSubmit"]>(async () => {});
    const props = makeProps({
      onSubmit,
      hosts: [
        { serverId: "srv_idc", label: "IDC", status: "online" },
        { serverId: "srv_mac", label: "Mac", status: "online" },
        { serverId: "srv_win", label: "Windows", status: "online" },
      ],
    });
    let tree = renderModal(props);
    const select = (name: string) => {
      const [host] = findAll(tree, (el) => el.type === Pressable && collectText(el) === name);
      (host!.props.onPress as () => void)();
      tree = renderModal(props);
    };
    const pairing = () => findAll(tree, (el) =>
      el.type === Switch && el.props.accessibilityLabel === lookupZh("editor.codexPair"),
    )[0]!;
    const enable = (value: boolean) => {
      (pairing().props.onValueChange as (value: boolean) => void)(value);
      tree = renderModal(props);
    };
    const field = (name: string) => findAll(tree, (el) =>
      el.type === TextInput && el.props.placeholder === lookupZh(name),
    )[0];
    const submit = async () => {
      const [button] = findAll(tree, (el) => el.type === ActionButton && el.props.variant === "primary");
      await (button!.props.onPress as () => Promise<void>)();
      tree = renderModal(props);
    };

    const [label] = findAll(tree, (el) => el.type === TextInput);
    (label!.props.onChangeText as (value: string) => void)("Shared Codex");
    select("Mac");
    expect(pairing()?.props.value).toBe(false);
    expect(field("editor.codexPairLink")).toBeUndefined();
    onSubmit.mockRejectedValueOnce(new CodexPairingRequired());
    await submit();
    expect(onSubmit.mock.calls[0]?.[1].codexPairing).toBeUndefined();
    expect(pairing().props.value).toBe(true);
    expect(collectText(tree)).toContain(lookupZh("diagnostics.codexBridgeUnavailable"));
    onSubmit.mockClear();
    await submit();
    expect(onSubmit.mock.calls[0]?.[1].codexPairing).toEqual({ link: "", password: "" });
    onSubmit.mockClear();

    const link = "relay://test.invalid:443/srv_idc?key=public";
    const password = " secret ";
    for (const [key, value] of [["editor.codexPairLink", link], ["editor.codexPairPassword", password]]) {
      const input = field(key)!;
      expect(input.props.secureTextEntry).toBe(true);
      (input.props.onChangeText as (value: string) => void)(value);
      tree = renderModal(props);
    }
    await submit();
    const [account, options] = onSubmit.mock.calls[0]!;
    expect(options.codexPairing).toEqual({ link, password });
    expect(JSON.stringify(account)).not.toContain(password);
    expect(JSON.stringify(account)).not.toContain(link);

    select("Windows");
    expect(pairing().props.value).toBe(false);
    enable(true);
    expect(field("editor.codexPairPassword")?.props.value).toBe("");
    expect(field("editor.codexPairLink")?.props.value).toBe("");
    enable(false);
    await submit();
    expect(onSubmit.mock.calls[1]?.[1].codexPairing).toBeUndefined();
  });

  it.each(["qoder", "qoder-cn", "workbuddy", "minimax-code"] as const)(
    "requests source credentials for %s even if discovery returned no models",
    async (preset) => {
      const onSubmit = vi.fn(async () => {});
      const tree = renderModal(makeProps({
        deployMode: true,
        onSubmit,
        editing: {
          id: preset,
          label: preset,
          kind: "domestic-acp",
          domesticPreset: preset,
          isBuiltin: false,
          enabled: true,
          authState: "unknown",
          description: "",
          extendsProvider: "acp",
          canDelete: true,
          canLogin: true,
          canLogout: true,
          supportsDeviceLogin: false,
          authSummary: "",
          accountEmail: null,
          planType: null,
          isolatedDir: null,
          baseUrl: null,
          hasApiKey: false,
          maskedApiKey: null,
          proxyUrl: null,
          noProxy: null,
          disableWebSearch: false,
          models: [],
          providerStatus: "error",
          providerError: "No models available for this ACP session",
        },
        hosts: [
          { serverId: "srv_idc", label: "IDC", status: "online" },
          { serverId: "srv_mac", label: "Mac", status: "online" },
        ] as EditAccountModalProps["hosts"],
      }));
      const [submit] = findAll(tree, (el) => el.type === ActionButton && el.props.variant === "primary");
      await (submit!.props.onPress as () => Promise<void>)();
      expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ id: preset }), expect.objectContaining({
        targetServerIds: ["srv_mac"],
        deployModelKey: true,
      }));
    },
  );

  it("requests the selected Antigravity login even when the cached provider status is unknown", async () => {
    const onSubmit = vi.fn(async () => {});
    const tree = renderModal(makeProps({
      deployMode: true,
      onSubmit,
      editing: {
        id: "antigravity",
        label: "Antigravity",
        kind: "antigravity",
        antigravityMode: "google-oauth",
        isBuiltin: true,
        enabled: true,
        authState: "unknown",
        description: "",
        extendsProvider: null,
        canDelete: false,
        canLogin: true,
        canLogout: true,
        supportsDeviceLogin: false,
        authSummary: "",
        accountEmail: null,
        planType: null,
        isolatedDir: null,
        baseUrl: null,
        hasApiKey: false,
        maskedApiKey: null,
        proxyUrl: null,
        noProxy: null,
        disableWebSearch: false,
        models: [],
        providerStatus: "unavailable",
        providerError: null,
      },
      hosts: [
        { serverId: "srv_idc", label: "IDC", status: "online" },
        { serverId: "srv_mac", label: "Mac", status: "online" },
      ] as EditAccountModalProps["hosts"],
    }));
    const [submit] = findAll(tree, (el) => el.type === ActionButton && el.props.variant === "primary");
    await (submit!.props.onPress as () => Promise<void>)();
    expect(onSubmit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      targetServerIds: ["srv_mac"],
      syncAntigravityAuth: true,
    }));
  });

  function codexDeployProps() {
    return makeProps({
      deployMode: true,
      editing: {
        id: "codex-official-2",
        label: "Codex zhangjian",
        description: "Isolated official Codex account (/home/paseo/.codex-official-2)",
        kind: "codex-official",
        extendsProvider: "codex",
        enabled: true,
        isBuiltin: false,
        canDelete: true,
        canLogin: true,
        supportsDeviceLogin: true,
        canLogout: true,
        authState: "logged_in",
        authSummary: "zhangjian@wisdomisp.com",
        accountEmail: "zhangjian@wisdomisp.com",
        planType: "self_serve_business_prolite",
        isolatedDir: "/home/paseo/.codex-official-2",
        baseUrl: null,
        hasApiKey: false,
        maskedApiKey: null,
        proxyUrl: null,
        noProxy: null,
        disableWebSearch: false,
        models: [],
        providerStatus: "ready",
        providerError: null,
      },
      hosts: [
        { serverId: "srv_idc", label: "IDC美国服务器", status: "online" },
        { serverId: "srv_mac", label: "Mac Mini", status: "online" },
        { serverId: "srv_win", label: "windows-dev", status: "online" },
      ] as EditAccountModalProps["hosts"],
      activeHostId: "srv_idc",
      targetHostLabel: "IDC美国服务器",
    });
  }

  async function windowsDeployment(connected: boolean, origin?: string, targetReady = () => true) {
    const props = codexDeployProps();
    const add = vi.fn();
    const pairingInfo = vi.fn();
    const peers = connected
      ? [
          {
            serverId: "srv_idc",
            enabled: true,
            status: "online",
            targetDescription: "tcp://source",
          },
        ]
      : [];
    vi.mocked(getPaseoClient).mockImplementation(
      (serverId) =>
        ({
          config: {
            get: async () => ({
              config: {
                relay: { enabled: false },
                hostnames: ["source.example"],
                app: { baseUrl: origin },
                pluginsEnabled: serverId !== "srv_win" || targetReady(),
                plugins:
                  serverId !== "srv_win" || targetReady()
                    ? { "provider-accounts": { path: "/installed" } }
                    : {},
              },
            }),
          },
          hosts: {
            list: async () => ({ self: { serverId }, hosts: serverId === "srv_idc" ? [] : peers }),
            add,
            pairingInfo,
          },
        }) as unknown as ReturnType<typeof getPaseoClient>,
    );
    const tree = renderModal(props);
    const [mac] = findAll(tree, (el) => el.type === Pressable && collectText(el) === "Mac Mini");
    (mac!.props.onPress as () => void)();
    const checking = renderModal(props);
    const [pending] = findAll(
      checking,
      (el) => el.type === ActionButton && el.props.variant === "primary",
    );
    expect(pending!.props.disabled).toBe(true);
    (pending!.props.onPress as () => void)();
    await new Promise((resolve) => setTimeout(resolve, 0));
    return { props, modal: renderModal(props), add, pairingInfo };
  }

  it("shows the plugin source before asking for a password and rechecks the selected host", async () => {
    let ready = false;
    const { props, modal, add, pairingInfo } = await windowsDeployment(
      false,
      "https://source.example",
      () => ready,
    );
    const primary = (tree: typeof modal) =>
      findAll(tree, (el) => el.type === ActionButton && el.props.variant === "primary")[0]!;
    expect(collectText(modal)).toContain(lookupZh("diagnostics.codexTargetPluginMissing"));
    expect(collectText(modal)).toContain(
      "https://github.com/donglianyou/paseo-provider-accounts.git",
    );
    expect(
      findAll(
        modal,
        (el) =>
          el.type === TextInput && el.props.placeholder === lookupZh("editor.codexPairPassword"),
      ),
    ).toHaveLength(0);
    expect(primary(modal).props.disabled).toBe(true);
    (primary(modal).props.onPress as () => void)();
    expect(props.onSubmit).not.toHaveBeenCalled();
    ready = true;
    const [recheck] = findAll(
      modal,
      (el) => el.type === ActionButton && el.props.label === lookupZh("editor.codexPluginRecheck"),
    );
    (recheck!.props.onPress as () => void)();
    renderModal(props);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const retry = renderModal(props);
    expect(collectText(retry)).not.toContain(lookupZh("diagnostics.codexTargetPluginMissing"));
    expect(primary(retry).props.disabled).toBe(false);
    expect(primary(retry).props.label).toBe(lookupZh("editor.codexPairSubmit", { count: 1 }));
    expect(add).not.toHaveBeenCalled();
    expect(pairingInfo).not.toHaveBeenCalled();
    expect(props.onSubmit).not.toHaveBeenCalled();
  });

  it("offers pairing before the first deployment to an independent Windows host", async () => {
    const { props, modal, add, pairingInfo } = await windowsDeployment(false);
    const [button] = findAll(modal, (el) => el.type === ActionButton && el.props.variant === "primary");
    expect(button!.props.label).toBe(lookupZh("editor.codexPairSubmit", { count: 1 }));
    expect(collectText(modal)).not.toContain(lookupZh("diagnostics.codexBridgeUnavailable"));
    expect(props.onSubmit).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
    expect(pairingInfo).not.toHaveBeenCalled();
    (button!.props.onPress as () => void)();
    expect(props.onSubmit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      targetServerIds: ["srv_win"], codexPairing: { link: "", password: "" },
    }));
  });

  it("shows the configured HTTPS destination before confirmation and submits the reviewed address", async () => {
    const origin = "https://source.example:8443";
    const { props, modal, add } = await windowsDeployment(false, origin);
    const [link] = findAll(modal, (el) => el.type === TextInput && el.props.value === origin);
    expect(link!.props.secureTextEntry).toBe(false);
    expect(add).not.toHaveBeenCalled();
    const [button] = findAll(modal, (el) => el.type === ActionButton && el.props.variant === "primary");
    (button!.props.onPress as () => void)();
    expect(vi.mocked(props.onSubmit).mock.calls[0]?.[1].codexPairing).toEqual({ link: origin, password: "" });
  });

  it("clears the password when changing the proposed destination or toggling pairing", async () => {
    const origin = "https://source.example";
    const { props, modal } = await windowsDeployment(false, origin);
    let tree = modal;
    const field = (key: string) => findAll(tree, (el) =>
      el.type === TextInput && el.props.placeholder === lookupZh(key),
    )[0]!;
    const enter = (key: string, text: string) => {
      (field(key).props.onChangeText as (value: string) => void)(text);
      tree = renderModal(props);
    };
    const toggle = (enabled: boolean) => {
      const [control] = findAll(tree, (el) =>
        el.type === Switch && el.props.accessibilityLabel === lookupZh("editor.codexPair"),
      );
      (control!.props.onValueChange as (value: boolean) => void)(enabled);
      tree = renderModal(props);
    };
    enter("editor.codexPairPassword", "test-password");
    enter("editor.codexPairLink", "https://manual.example/#offer=private");
    expect(field("editor.codexPairPassword").props.value).toBe("");
    expect(field("editor.codexPairLink").props.secureTextEntry).toBe(true);
    enter("editor.codexPairPassword", "test-password");
    toggle(false);
    toggle(true);
    expect(field("editor.codexPairLink").props.value).toBe(origin);
    expect(field("editor.codexPairPassword").props.value).toBe("");
  });

  it("asks for confirmation without a deployment error if a previously available route disappears", async () => {
    const { props, modal } = await windowsDeployment(true);
    const primary = (tree: typeof modal) =>
      findAll(tree, (el) => el.type === ActionButton && el.props.variant === "primary")[0]!;
    expect(primary(modal).props.label).toBe(lookupZh("editor.sendToSelectedHosts", { count: 1 }));
    vi.mocked(props.onSubmit).mockRejectedValueOnce(new CodexPairingRequired());
    (primary(modal).props.onPress as () => void)();
    await Promise.resolve();
    const retry = renderModal(props);
    expect(primary(retry).props.label).toBe(lookupZh("editor.codexPairSubmit", { count: 1 }));
    expect(collectText(retry)).not.toContain(lookupZh("diagnostics.codexBridgeUnavailable"));
    expect(vi.mocked(props.onSubmit).mock.calls[0]?.[1].codexPairing).toBeUndefined();
  });

  it("keeps the source out of deploy targets even if every other host disconnects", async () => {
    const deployProps = codexDeployProps();
    const onSubmit = vi
      .fn<EditAccountModalProps["onSubmit"]>()
      .mockRejectedValueOnce(new DeploymentError("windows-dev offline", ["srv_win"]))
      .mockResolvedValue(undefined);
    deployProps.onSubmit = onSubmit;
    const ready = async () => {
      renderModal(deployProps);
      await new Promise((resolve) => setTimeout(resolve, 0));
      return renderModal(deployProps);
    };
    const tree = await ready();
    const text = collectText(tree);
    expect(text).toContain("下发到其他主机是让别的主机直接使用当前主机「IDC美国服务器」的登录信息");
    expect(text).toContain("Codex 免 VPN 跨主机下发（模型来源：IDC美国服务器）");

    expect(
      findAll(tree, (el) => el.type === Pressable && collectText(el) === "IDC美国服务器"),
    ).toHaveLength(0);
    const send = async (modal: ReturnType<typeof renderModal>) => {
      const [button] = findAll(
        modal,
        (el) => el.type === ActionButton && el.props.variant === "primary",
      );
      await (button!.props.onPress as () => Promise<void>)();
    };
    await send(tree);
    expect(onSubmit.mock.calls[0]?.[1].targetServerIds).toEqual(["srv_mac", "srv_win"]);
    const retry = await ready();
    expect(collectText(retry)).toContain("windows-dev offline");
    await send(retry);
    expect(onSubmit.mock.calls[1]?.[1].targetServerIds).toEqual(["srv_win"]);
    onSubmit.mockClear();
    onSubmit.mockRejectedValueOnce(new DeploymentError("missing route", ["srv_win"], true));
    await send(renderModal(deployProps));
    const prompt = renderModal(deployProps);
    const [confirm] = findAll(prompt, (el) => el.type === ActionButton && el.props.variant === "primary");
    expect(confirm!.props.label).toBe(lookupZh("editor.codexPairSubmit", { count: 1 }));
    expect(onSubmit.mock.calls[0]?.[1].codexPairing).toBeUndefined();
    await send(prompt);
    expect(onSubmit.mock.calls[1]?.[1]).toMatchObject({
      targetServerIds: ["srv_win"], codexPairing: { link: "", password: "" },
    });
    onSubmit.mockClear();
    const disconnected = renderModal({ ...deployProps, hosts: deployProps.hosts.slice(0, 1) });
    const [submit] = findAll(
      disconnected,
      (el) => el.type === ActionButton && el.props.variant === "primary",
    );
    await (submit!.props.onPress as () => Promise<void>)();
    expect(deployProps.onSubmit).not.toHaveBeenCalled();
  });
});

describe("ModelModal", () => {
  it("discovers without saving, removes one model, adds upstream and manual IDs, and sets a default", async () => {
    const account = {
      id: "custom", label: "Custom", enabled: true, kind: "other-custom",
      models: [{ id: "old", label: "Old" }, { id: "keep", label: "Keep" }],
    } as NonNullable<EditAccountModalProps["editing"]>;
    vi.mocked(fetchAccountModels).mockResolvedValue({
      models: [{ id: "new", label: "New" }], pinned: false,
    });
    const props = {
      theme, account, serverId: "target", pluginHostId: "home", hostLabel: "Target",
      discover: vi.fn(), onClose: vi.fn(), onSaved: vi.fn(),
    };
    function render() {
      hookState.cursor = 0;
      const tree = ModelModal(props);
      for (const effect of hookState.pendingEffects.splice(0)) effect();
      return tree;
    }
    function press(label: string) {
      const [match] = findAll(render(), el =>
        el.props.accessibilityLabel === label || el.props.label === label ||
        (el.type === Pressable && collectText(el) === label));
      expect(match, label).toBeDefined();
      (match.props.onPress as () => void)();
    }
    render();
    await Promise.resolve();
    expect(fetchAccountModels).toHaveBeenCalledTimes(1);
    expect(saveAccountModels).not.toHaveBeenCalled();
    press("× old");
    press("＋ new · New");
    const input = findAll(render(), el => el.type === TextInput).at(-1)!;
    (input.props.onChangeText as (s: string) => void)("manual | Manual");
    press(zhCN.editor.add);
    press("manual");
    press(zhCN.editor.saveChanges);
    await Promise.resolve();
    expect(saveAccountModels).toHaveBeenCalledWith("target", account, [
      expect.objectContaining({ id: "manual", label: "Manual" }),
      expect.objectContaining({ id: "keep" }), expect.objectContaining({ id: "new" }),
    ]);
    expect(props.onSaved).toHaveBeenCalledOnce();
  });
});
