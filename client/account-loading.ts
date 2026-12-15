import type { RpcInput } from "@getpaseo/plugin";
import { queryOptions } from "@tanstack/react-query";
import type { listAccountsRpc, ListAccountsOutput } from "../shared/contracts";
import { isTransientHostError } from "./remote-exec";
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
  modelsFailed?: boolean;
}

export type LoadReason = "open" | "changed" | "retry" | "manual" | "scheduled";

export function accountLoadErrorKey(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  if (message.startsWith("Could not repair the remote account setup."))
    return "diagnostics.remoteRepairFailed";
  if (/timed?\s*out|deadline exceeded|ETIMEDOUT/i.test(message)) return "manager.configTimedOut";
  if (
    /permission|forbidden|unauthorized|not authorized|access denied|EACCES|EPERM/i.test(message)
  ) {
    return "manager.configDenied";
  }
  if (isTransientHostError(error) || /unknown paseo host|disconnected/i.test(message)) {
    return "manager.configDisconnected";
  }
  return "manager.configUnavailable";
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

export function accountListOptions(source: AccountSource, reason: LoadReason = "open") {
  const { pluginHostId, serverId, listLocal, ensureRuntime } = source;
  const queryKey = ["accounts", pluginHostId, serverId] as const;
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
      query.state.data?.list.remoteCapability !== "config-only"
        ? 10_000
        : 0,
    queryFn: async ({ client, signal }): Promise<AccountPage> => {
      const previous = client.getQueryData<AccountPage>(queryKey)?.list;
      const local = serverId === pluginHostId;
      const manual = reason === "manual";
      const checkModels = manual || reason === "scheduled";
      if (local && (!previous || reason === "changed")) {
        const list = await readSettings(listLocal({ quick: true }));
        if (signal.aborted) return { list };
        client.setQueryData<AccountPage>(queryKey, { list, preview: true });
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
