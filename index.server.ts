import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import {
  accountQuotaRpc,
  resetCardsRpc,
  resetScheduleRpc,
  cancelLoginRpc,
  codexPoolMembersRpc,
  codexQuotaRpc,
  deleteAccountRpc,
  deployAcpKeyRpc,
  deleteSshRouteRpc,
  discoverModelsRpc,
  exportAntigravityAuthRpc,
  exportClaudeAuthRpc,
  importClaudeAuthRpc,
  exportMiniMaxAuthRpc,
  exportQoderAuthRpc,
  exportWorkBuddyAuthRpc,
  getCheckinStateRpc,
  reserveRemoteCheckinRpc,
  beginFleetRunRpc,
  renewFleetRunRpc,
  connectedCheckinHostsRpc,
  pollFleetJobRpc,
  endFleetRunRpc,
  getRuntimeBundleRpc,
  importAntigravityAuthRpc,
  importMiniMaxAuthRpc,
  importQoderAuthRpc,
  importWorkBuddyAuthRpc,
  listAccountsRpc,
  listSshRoutesRpc,
  logoutAccountRpc,
  pollLoginRpc,
  RELAY_CHECKIN_TOKEN_ENV,
  RELAY_CHECKIN_USER_ENV,
  readProxySourceBinding,
  remoteRelayQuotaRpc,
  runCheckinRpc,
  saveAccountRpc,
  saveFleetCheckinRpc,
  saveSshRouteRpc,
  startLoginRpc,
  submitLoginCodeRpc,
  testProxyRpc,
  testSshRouteRpc,
  toggleAccountRpc,
  updateCheckinSettingsRpc,
} from "./shared/contracts";
import {
  asStringRecord,
  bootstrapHealIsolatedDirsFromDisk,
  deleteAccount,
  discoverRelayModels,
  ensureAntigravityCommandHealed,
  ensureProviderIsolatedDirsOnDisk,
  healMissingAccountDirs,
  listAccounts,
  logoutAccount,
  sanitizeAgentCreateConfigForThinking,
  sanitizeCodexCreateConfigForFlex,
  saveAccount,
  testProxyConnectivity,
  toggleAccount,
  type RawProviderConfig,
} from "./server/accounts";
import { runReset } from "./server/reset-cards.mjs";
import { ResetMonitor } from "./server/reset-monitor";
import { readAccountQuota } from "./server/account-quota";
import { readApiBalance, readRelayAccountQuota } from "./server/api-balance";
import { CheckinManager, loadLocalPaseo, requestCheckinContext } from "./server/checkin-manager";
import { CodexModelMonitor } from "./server/codex-model-monitor";
import { codexPoolMembers, readCodexQuota } from "./server/codex-quota";
import { deployAcpKey } from "./server/deploy-acp-key";
import { ensureSyncedAntigravityAuth } from "./server/antigravity-storage.mjs";
import { exportClaudeAuth, importClaudeAuth } from "./server/claude-auth-sync";
import { exportAntigravityAuth, importAntigravityAuth } from "./server/antigravity-auth-sync";
import { exportMiniMaxAuth, importMiniMaxAuth } from "./server/minimax-auth-sync";
import { exportQoderAuth, importQoderAuth } from "./server/qoder-auth-sync";
import { exportWorkBuddyAuth, importWorkBuddyAuth } from "./server/workbuddy-auth-sync";
import { LoginManager } from "./server/login-manager";
import { buildRuntimeBundle, ensureLocalStandaloneRuntime } from "./server/runtime-bundle";
import { deleteSshRoute, listSshRoutes, saveSshRoute, testSshRoute } from "./server/ssh-routes";
import { startCodexLinks } from "./server/codex-paseo-service";
import { SshTunnelManager } from "./server/ssh-tunnel-manager";

import { homedir } from "node:os";
import { join } from "node:path";
import { gatewayRpc } from "./shared/gateway";
import { Gateway } from "./server/gateway";
import { gatewayCatalog, peerCatalog } from "./server/gateway-catalog";

export default function contribute(server: PluginServerContext) {
  const home = process.env.PASEO_HOME?.trim() || join(homedir(), ".paseo");
  let gatewayPaseo: PluginHandlerContext["paseo"] | undefined;
  const gateway = new Gateway(
    join(home, "plugin-data", "provider-accounts", "gateway.json"),
    async (models, options) => {
      if (!gatewayPaseo) await requestCheckinContext(home);
      if (!gatewayPaseo) throw Error("Host unavailable");
      return gatewayCatalog(gatewayPaseo, models, options, async (run) => {
        const runtime = await loadLocalPaseo(home);
        if (!runtime) throw Error("Host unavailable");
        return runtime.withChatWorkspaces(home, run);
      });
    },
    async (hosts, options) => {
      if (!gatewayPaseo) await requestCheckinContext(home);
      if (!gatewayPaseo) throw Error("Host unavailable");
      return peerCatalog(gatewayPaseo, hosts, options);
    },
    process.env.PASEO_ACCOUNTS_KEY_FILE?.trim() ||
      join(home, "secrets", "provider-accounts", "gateway.key"),
  );
  void gateway.start();
  server.handle(gatewayRpc, (input, { paseo }) => {
    gatewayPaseo = paseo;
    return gateway.manage(input);
  });
  const stopLinks = startCodexLinks(server);
  const loginManager = new LoginManager();
  const tunnelManager = new SshTunnelManager();
  const checkinManager = new CheckinManager();
  const resets = new ResetMonitor();
  const modelMonitor = new CodexModelMonitor();
  void modelMonitor.start();
  let reconciledOnce = false;

  const ensureReconciledOnce = (paseo: PluginHandlerContext["paseo"]) => {
    gatewayPaseo = paseo;
    resets.start(paseo);
    checkinManager.attachPaseo(paseo);
    modelMonitor.attachPaseo(paseo);
    if (reconciledOnce) return;
    reconciledOnce = true;
    void ensureLocalStandaloneRuntime(paseo).catch(() => undefined);
    void healMissingAccountDirs(paseo).catch(() => {
      reconciledOnce = false;
    });
  };

  // Immediately ensure any configured isolated directories (CODEX_HOME, CLAUDE_CONFIG_DIR, TRAE_HOME, etc.)
  // exist on disk when the plugin starts on this host, pre-warm shared SSH proxy tunnels, and reconcile
  // per-model thinking capabilities (such as Gemini 4 Carbon Low/Medium/High vs Neon Low..Extra).
  void bootstrapHealIsolatedDirsFromDisk();
  void tunnelManager.warmFromConfig();
  const startupPaseo = (server as PluginServerContext & { paseo?: PluginHandlerContext["paseo"] })
    .paseo;
  if (startupPaseo) {
    ensureReconciledOnce(startupPaseo);
  }
  checkinManager.start(startupPaseo);
  resets.start(startupPaseo);
  server.handle(resetCardsRpc, (input) => runReset(input));
  server.handle(resetScheduleRpc, async (input, { paseo }) => {
    resets.start(paseo);
    return { ...(await resets.settings(input)), intervalMinutes: resets.intervalMinutes };
  });

  // Guard sessions against unsupported client-remembered `service_tier: "flex"` on ChatGPT OAuth Codex
  // and unsupported `thinkingOptionId` (e.g. `xhigh` remembered from Gemini 4 Neon when opening Carbon).
  const removeCreateHook = server.addHook("agent.create.before", async ({ request }, { paseo }) => {
    ensureReconciledOnce(paseo);
    try {
      const { config } = await paseo.config.get();
      const rawProviders = (config.providers ?? {}) as Record<string, RawProviderConfig>;
      void ensureAntigravityCommandHealed(paseo, rawProviders).catch(() => undefined);
      const tier = request.config.providerOptions?.service_tier;
      const rawTier = typeof tier === "string" ? tier : request.config.featureValues?.service_tier;
      const needsFlexCheck = typeof rawTier === "string" && rawTier.trim().toLowerCase() === "flex";
      const needsThinkingCheck = Boolean(
        typeof request.config.thinkingOptionId === "string" &&
          request.config.thinkingOptionId.trim(),
      );
      if (!needsFlexCheck && !needsThinkingCheck) return;

      let currentConfig = request.config;
      let changed = false;

      if (needsFlexCheck) {
        const flexSanitized = await sanitizeCodexCreateConfigForFlex(currentConfig, rawProviders);
        if (flexSanitized) {
          currentConfig = flexSanitized;
          changed = true;
        }
      }

      if (needsThinkingCheck) {
        const thinkingSanitized = sanitizeAgentCreateConfigForThinking(currentConfig, rawProviders);
        if (thinkingSanitized) {
          currentConfig = thinkingSanitized;
          changed = true;
        }
      }

      if (!changed) return;
      return {
        ...request,
        config: currentConfig,
      };
    } catch {
      // Never block agent creation if config inspection fails transiently.
    }
  });

  // Also ensure the target provider's isolated directory and shared SSH proxy tunnel are ready
  // right before any agent session opens.
  const removeOpenHook = server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    ensureReconciledOnce(paseo);
    const resolvedConfig = await paseo.config.get().catch(() => null);
    const providerEnv = asStringRecord(resolvedConfig?.config.providers?.[request.provider]?.env);
    await ensureSyncedAntigravityAuth(providerEnv);
    try {
      if (!resolvedConfig) return;
      const { config } = resolvedConfig;
      const rawProviders = (config.providers ?? {}) as Record<string, RawProviderConfig>;
      if (request.provider === "antigravity") {
        await ensureAntigravityCommandHealed(paseo, rawProviders).catch(() => undefined);
      } else {
        void ensureAntigravityCommandHealed(paseo, rawProviders).catch(() => undefined);
      }
      const cfg = rawProviders[request.provider];
      if (cfg) {
        await ensureProviderIsolatedDirsOnDisk(request.provider, cfg);
        const env = asStringRecord(cfg.env);
        const isDerivedRelay =
          env.PASEO_PROXY_SOURCE_BYPASS === "1" ||
          Boolean(env.ANTHROPIC_BASE_URL) ||
          Boolean(env.OPENAI_BASE_URL);
        if (!isDerivedRelay) {
          const proxySource = readProxySourceBinding(env);
          if (proxySource?.serverId && !proxySource.fixedProxyUrl) {
            await tunnelManager.ensureTunnel(proxySource.serverId, { waitMs: 5000 }).catch(() => undefined);
          }
        }
      }
    } catch {
      // Never block agent session open if config read or tunnel warm-up fails transiently.
    }
  });

  server.handle(codexPoolMembersRpc, async (_input, { paseo }) => {
    const { config } = await paseo.config.get();
    return { providers: await codexPoolMembers(config.providers ?? {}) };
  });

  server.handle(accountQuotaRpc, async ({ provider }, { paseo }) => {
    try {
      const { config } = await paseo.config.get();
      const rawProviders = (config.providers ?? {}) as Record<string, RawProviderConfig>;
      const env = asStringRecord(rawProviders[provider]?.env);
      const proxySource = readProxySourceBinding(env);
      if (proxySource?.serverId && !proxySource.fixedProxyUrl) {
        await tunnelManager.ensureTunnel(proxySource.serverId, { waitMs: 5000 }).catch(() => undefined);
      }
    } catch {
      // Non-fatal: quota reader falls back or reports proxy unavailability.
    }
    return readAccountQuota(paseo, provider);
  });

  server.handle(remoteRelayQuotaRpc, async (input) => {
    const account = {
      baseUrl: input.baseUrl,
      kind: input.kind,
      proxyUrl: input.proxyUrl ?? null,
    };
    const apiKey = input.apiKey.trim();
    if (apiKey) {
      const balance = await readApiBalance(account, apiKey);
      if (balance) return balance;
    }
    if (
      input.kind === "codex-relay" ||
      input.kind === "claude-relay" ||
      (input.kind === "antigravity" && input.antigravityMode === "relay") ||
      Boolean(input.relayCheckinToken?.trim())
    ) {
      const relayEnv: Record<string, string> = {};
      if (input.relayCheckinToken?.trim()) {
        relayEnv[RELAY_CHECKIN_TOKEN_ENV] = input.relayCheckinToken.trim();
      }
      if (input.relayCheckinUser?.trim()) {
        relayEnv[RELAY_CHECKIN_USER_ENV] = input.relayCheckinUser.trim();
      }
      return readRelayAccountQuota(account, apiKey || undefined, relayEnv);
    }
    return { status: "unsupported" as const, remainingPct: null, resetsAt: null };
  });

  server.handle(codexQuotaRpc, async ({ provider }, { paseo }) => {
    const { config } = await paseo.config.get();
    return readCodexQuota(provider, config.providers ?? {});
  });

  server.handle(listAccountsRpc, async (input, { paseo }) => {
    ensureReconciledOnce(paseo);
    return modelMonitor.withUpdates(
      await listAccounts(paseo, { quick: input.quick, refreshExpiry: input.refreshExpiry }),
    );
  });

  server.handle(getCheckinStateRpc, async (_input, { paseo }) => {
    gatewayPaseo = paseo;
    checkinManager.attachPaseo(paseo);
    return checkinManager.getState();
  });

  server.handle(connectedCheckinHostsRpc, (_, { paseo }) => checkinManager.connectedHosts(paseo));
  server.handle(pollFleetJobRpc, (input, { paseo }) => checkinManager.pollFleetJob(paseo, input));
  server.handle(beginFleetRunRpc, (input) => checkinManager.requestFleetRun(input));
  server.handle(renewFleetRunRpc, ({ runId }) => checkinManager.renewFleetRun(runId));
  server.handle(endFleetRunRpc, ({ runId }) => {
    checkinManager.endFleetRun(runId);
    return {};
  });

  server.handle(reserveRemoteCheckinRpc, ({ serverId, runId }, { paseo }) => {
    checkinManager.attachPaseo(paseo);
    return checkinManager.reserveRemoteCheckin(serverId, runId);
  });

  server.handle(updateCheckinSettingsRpc, async (input, { paseo }) => {
    checkinManager.attachPaseo(paseo);
    return checkinManager.updateSettings(input);
  });

  server.handle(runCheckinRpc, async (input, { paseo }) => {
    return checkinManager.runCheckin(paseo, input);
  });

  server.handle(saveFleetCheckinRpc, async (input, { paseo }) => {
    checkinManager.attachPaseo(paseo);
    return checkinManager.saveFleetSnapshot(input);
  });

  server.handle(getRuntimeBundleRpc, async (_input, { paseo }) => {
    ensureReconciledOnce(paseo);
    return buildRuntimeBundle(paseo);
  });

  server.handle(deployAcpKeyRpc, async ({ id, targetId, sourceServerId }, { paseo }) => {
    await deployAcpKey(paseo, id, targetId, sourceServerId);
    return {};
  });

  server.handle(exportQoderAuthRpc, async (input, { paseo }) => {
    return exportQoderAuth(paseo, input);
  });

  server.handle(importQoderAuthRpc, async (input, { paseo }) => {
    return importQoderAuth(paseo, input);
  });

  server.handle(exportWorkBuddyAuthRpc, async (input, { paseo }) => {
    return exportWorkBuddyAuth(paseo, input);
  });

  server.handle(importWorkBuddyAuthRpc, async (input, { paseo }) => {
    return importWorkBuddyAuth(paseo, input);
  });

  server.handle(exportMiniMaxAuthRpc, async (input, { paseo }) => {
    return exportMiniMaxAuth(paseo, input);
  });

  server.handle(importMiniMaxAuthRpc, async (input, { paseo }) => {
    return importMiniMaxAuth(paseo, input);
  });

  server.handle(exportClaudeAuthRpc, (input, { paseo }) => exportClaudeAuth(paseo, input));
  server.handle(importClaudeAuthRpc, (input, { paseo }) => importClaudeAuth(paseo, input));

  server.handle(exportAntigravityAuthRpc, async (input, { paseo }) => {
    return exportAntigravityAuth(paseo, input);
  });

  server.handle(importAntigravityAuthRpc, async (input, { paseo }) => {
    return importAntigravityAuth(paseo, input);
  });

  server.handle(saveAccountRpc, async (input, { paseo }) => {
    const result = await saveAccount(paseo, input);
    gateway.invalidate();
    if (result.account.enabled && result.account.proxySource?.serverId && !result.account.proxySource.fixedProxyUrl) {
      void tunnelManager.ensureTunnel(result.account.proxySource.serverId, { waitMs: 0 }).catch(() => undefined);
    }
    return result;
  });

  server.handle(toggleAccountRpc, async ({ id, enabled }, { paseo }) => {
    return toggleAccount(paseo, id, enabled).finally(() => gateway.invalidate());
  });

  server.handle(deleteAccountRpc, async ({ id, deleteCredentialsDir }, { paseo }) => {
    return deleteAccount(paseo, id, deleteCredentialsDir ?? false).finally(() => gateway.invalidate());
  });

  server.handle(logoutAccountRpc, async ({ id }, { paseo }) => {
    return logoutAccount(paseo, id).finally(() => gateway.invalidate());
  });

  server.handle(testProxyRpc, async ({ proxyUrl }) => {
    return testProxyConnectivity(proxyUrl);
  });

  server.handle(discoverModelsRpc, async (input, { paseo }) => {
    return discoverRelayModels(paseo, input);
  });

  server.handle(startLoginRpc, async ({ id, method }, { paseo }) => {
    try {
      const { config } = await paseo.config.get();
      const rawProviders = (config.providers ?? {}) as Record<string, RawProviderConfig>;
      const env = asStringRecord(rawProviders[id]?.env);
      const proxySource = readProxySourceBinding(env);
      if (proxySource?.serverId && !proxySource.fixedProxyUrl) {
        await tunnelManager.ensureTunnel(proxySource.serverId, { waitMs: 5000 }).catch(() => undefined);
      }
    } catch {
      // Non-fatal: launcher falls back to ephemeral tunnel.
    }
    return loginManager.startLogin(paseo, id, method);
  });

  server.handle(pollLoginRpc, async ({ jobId }) => {
    return loginManager.pollJob(jobId);
  });

  server.handle(submitLoginCodeRpc, async ({ jobId, code }) => {
    return loginManager.submitInput(jobId, code);
  });

  server.handle(cancelLoginRpc, async ({ jobId }) => {
    await loginManager.cancelJob(jobId);
    return { ok: true as const };
  });

  server.handle(listSshRoutesRpc, async () => {
    return listSshRoutes();
  });

  server.handle(saveSshRouteRpc, async (input) => {
    const result = await saveSshRoute(input);
    void tunnelManager.reconcileRoute(result.route).catch(() => undefined);
    return result;
  });

  server.handle(deleteSshRouteRpc, async ({ serverId }) => {
    const result = await deleteSshRoute(serverId);
    await tunnelManager.stopTunnel(serverId).catch(() => undefined);
    return result;
  });

  server.handle(testSshRouteRpc, async (input) => {
    return testSshRoute(input);
  });

  return async () => {
    removeCreateHook();
    removeOpenHook();
    resets.dispose();
    modelMonitor.dispose();
    await Promise.all([
      gateway.dispose(),
      stopLinks(),
      loginManager.disposeAll(),
      tunnelManager.disposeAll(),
      checkinManager.dispose(),
    ]);
  };
}
