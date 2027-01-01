import type { RpcInput } from "@getpaseo/plugin";
import { queryOptions } from "@tanstack/react-query";
import type { listAccountsRpc, ListAccountsOutput } from "../shared/contracts";
import { errorTextWithCause, isTransientHostError } from "./remote-exec";
import {
  listAccountsViaPaseoClient,
  refreshAccountModels,
  withNewRemoteModels,
} from "./remote-host-adapter";

interface AccountSource {
  pluginHostId: string;
  serverId: string;
  listLocal: (input: RpcInput<typeof listAccountsRpc>) => Promise<ListAccountsOutput>;
  ensureRuntime?: () => Promise<void>;
}

interface AccountPage {
  list: ListAccountsOutput;
  preview?: boolean;
  localFallback?: boolean;
  modelsFailed?: boolean;
}

export type LoadReason = "open" | "changed" | "retry" | "manual" | "scheduled";

export function accountLoadErrorKey(error: unknown) {
  const message = errorTextWithCause(error);
  if (message.startsWith("Could not repair the remote account setup."))
    return "diagnostics.remoteRepairFailed";
  if (
    /permission|forbidden|unauthorized|not authorized|access denied|EACCES|EPERM|\b(?:401|403)\b/i.test(
      message,
    )
  ) {
    return "manager.configDenied";
  }
  if (/timed?\s*out|deadline exceeded|ETIMEDOUT/i.test(message)) return "manager.configTimedOut";
  if (isTransientHostError(error) || /unknown paseo host|disconnected/i.test(message)) {
    return "manager.configDisconnected";
  }
  return "manager.configUnavailable";
}

function canReadHostDirectly(error: unknown) {
  const key = accountLoadErrorKey(error);
  if (key === "manager.configDenied") return false;
  return (
    key === "manager.configTimedOut" ||
    isTransientHostError(error) ||
    (error instanceof Error && error.name === "ZodError") ||
    /plugin is not available|does not contribute RPC|plugin has stopped/i.test(
      errorTextWithCause(error),
    )
  );
}

// The SDK has a longer connection deadline. Only stop waiting early for read-only requests.
async function readSettings<T>(pending: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Reading account settings timed out")), 12_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function localPreview(source: AccountSource, signal: AbortSignal): Promise<AccountPage> {
  try {
    return { list: await readSettings(source.listLocal({ quick: true })), preview: true };
  } catch (error) {
    if (signal.aborted || !canReadHostDirectly(error)) throw error;
    // A surface can outlive its worker during an upgrade. Read the same daemon
    // without attempting repairs or probing login files through the client.
    const list = await readSettings(listAccountsViaPaseoClient(source.serverId));
    return { list, localFallback: true };
  }
}

export function accountPageNotice(page: AccountPage | undefined, refreshing: boolean) {
  if (!page) return null;
  if (page.localFallback) return "manager.localFallback";
  if (page.preview && refreshing) return "manager.detailsPending";
  if (page.list.remoteCapability === "config-only") return "manager.configOnly";
  if (page.modelsFailed) return "manager.modelsFailed";
  return null;
}

export function accountListOptions(source: AccountSource, reason: LoadReason = "open") {
  const { pluginHostId, serverId, listLocal, ensureRuntime } = source;
  const queryKey = ["accounts", pluginHostId, serverId] as const;
  const local = serverId === pluginHostId;
  const manual = reason === "manual";
  const checkModels = manual || reason === "scheduled";
  return queryOptions<AccountPage>({
    queryKey,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    gcTime: 120_000,
    staleTime: (query) =>
      reason === "open" &&
      query.state.status === "success" &&
      !query.state.data?.preview &&
      !query.state.data?.localFallback &&
      query.state.data?.list.remoteCapability !== "config-only"
        ? 10_000
        : 0,
    queryFn: async ({ client, signal }): Promise<AccountPage> => {
      const cached = client.getQueryData<AccountPage>(queryKey);
      const previous = cached?.localFallback ? undefined : cached?.list;
      if (local && (!previous || reason === "changed")) {
        const page = await localPreview(source, signal);
        if (signal.aborted || page.localFallback) return page;
        client.setQueryData<AccountPage>(queryKey, page);
      }
      let modelsFailed = false;
      if (checkModels && previous) {
        try {
          await refreshAccountModels(serverId, previous.accounts);
        } catch {
          modelsFailed = true;
        }
        if (signal.aborted) return { list: previous };
      }
      let list: ListAccountsOutput;
      if (local) {
        list = await listLocal(manual ? { refreshExpiry: true } : {});
      } else if (manual && previous) {
        list = await listAccountsViaPaseoClient(serverId, { repair: true, ensureRuntime });
      } else {
        list = await readSettings(listAccountsViaPaseoClient(serverId));
      }
      return {
        list: checkModels && previous && !modelsFailed ? withNewRemoteModels(previous, list) : list,
        modelsFailed,
      };
    },
  });
}
