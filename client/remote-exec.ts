import { getPaseoClient } from "@getpaseo/plugin/client";
import {
  stageRuntimeBundle,
  withTransientHostRetry,
  type HostPaseoClient,
  type HostRetryOptions,
} from "../shared/remote-exec";

export * from "../shared/remote-exec";
export const stageRuntimeBundleViaPaseoClient = stageRuntimeBundle.bind(null, getPaseoClient);

export async function withFreshPaseoClient<T>(
  serverId: string,
  fn: (client: HostPaseoClient) => Promise<T>,
  options?: HostRetryOptions,
): Promise<T> {
  return withTransientHostRetry(() => fn(getPaseoClient(serverId)), options);
}
