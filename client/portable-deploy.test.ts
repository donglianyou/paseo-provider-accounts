import { MutableDaemonConfigSchema } from "@getpaseo/protocol/messages";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { withTransientHostRetry } from "../shared/remote-exec";
import { portableHostRetry, verifyPortableProvider } from "./portable-deploy";
import { replaceProvidersForHost } from "./remote-host-adapter";

const resolveHost = vi.hoisted(() => vi.fn());
vi.mock("@getpaseo/plugin/client", () => ({ getPaseoClient: resolveHost }));

const timeout = new Error("Liveness check timed out (15000ms)");
const retry = { ...portableHostRetry, delaysMs: [0, 0] };
const ready = {
  provider: "workbuddy",
  status: "ready",
  models: [{ id: "model" }],
};
const host = {
  config: { get: vi.fn(), patch: vi.fn() },
  providers: { refresh: vi.fn(), snapshot: vi.fn() },
};
const verify = () => verifyPortableProvider("shanghai", "workbuddy", retry);

beforeEach(() => {
  vi.resetAllMocks();
  resolveHost.mockReturnValue(host);
  host.providers.snapshot.mockResolvedValue({ entries: [ready] });
});

afterEach(() => vi.useRealTimers());

test("reacquires a dropped connection during refresh", async () => {
  const refresh = vi.fn().mockRejectedValueOnce(timeout);
  resolveHost.mockReturnValueOnce({ providers: { refresh } });
  await verify();
  expect(resolveHost.mock.calls).toEqual([["shanghai"], ["shanghai"]]);
  expect(host.providers.refresh).toHaveBeenCalledWith({
    providers: ["workbuddy"],
  });
});

test("a snapshot disconnect does not restart a completed installation", async () => {
  host.providers.snapshot.mockRejectedValueOnce(
    Object.assign(new Error("wrapped"), { cause: timeout })
  );
  await verify();
  expect(host.providers.refresh).toHaveBeenCalledTimes(1);
  expect(host.providers.snapshot).toHaveBeenCalledTimes(2);
});

test("refreshes after liveness failure inside a compact provider snapshot", async () => {
  host.providers.snapshot.mockResolvedValueOnce({
    entries: [],
    compactSnapshot: {
      entries: [
        { provider: "workbuddy", status: "error", error: timeout.message },
      ],
    },
  });
  await verify();
  expect(host.providers.refresh).toHaveBeenCalledTimes(2);
});

test("never reports a disconnected target as ready", async () => {
  host.providers.refresh.mockRejectedValue(timeout);
  await expect(verify()).rejects.toThrow(timeout.message);
  expect(host.providers.refresh).toHaveBeenCalledTimes(3);
  expect(host.providers.snapshot).not.toHaveBeenCalled();
});

test("only retry the interrupted step of an existing provider replacement", async () => {
  const config = MutableDaemonConfigSchema.parse({
    mcp: { injectIntoAgents: false },
    providers: { workbuddy: { enabled: true } },
  });
  const providers = { workbuddy: { enabled: true, label: "updated" } };
  host.config.patch
    .mockResolvedValueOnce({})
    .mockRejectedValueOnce(timeout)
    .mockResolvedValueOnce({});
  await replaceProvidersForHost(
    "shanghai",
    config,
    ["workbuddy"],
    providers,
    retry
  );
  expect(host.config.patch.mock.calls).toEqual([
    [{ removeProviders: ["workbuddy"] }],
    [{ providers }],
    [{ providers }],
  ]);
});

test("other remote operations do not gain liveness retries", async () => {
  const action = vi.fn().mockRejectedValue(timeout);
  await expect(
    withTransientHostRetry(action, { delaysMs: [0] })
  ).rejects.toThrow(timeout.message);
  expect(action).toHaveBeenCalledTimes(1);
});

test.each([
  { ...ready, status: "error", error: "npm E401" },
  { ...ready, status: "error", error: "connection closed by upstream" },
  { ...ready, models: [] },
  { ...ready, provider: "other" },
])(
  "rejects failed or missing models without retrying the provider",
  async (entry) => {
    host.providers.snapshot.mockResolvedValue({ entries: [entry] });
    await expect(verify()).rejects.toThrow(
      "error" in entry ? entry.error : "No available models"
    );
    expect(host.providers.refresh).toHaveBeenCalledTimes(1);
  }
);

test("allows one extra probe for a slow cold install", async () => {
  vi.useFakeTimers();
  host.providers.refresh.mockRejectedValueOnce(
    new Error(
      "No response to refresh_providers_snapshot_request after 120000ms"
    )
  );
  const pending = verify();
  await vi.advanceTimersByTimeAsync(2_000);
  await pending;
  expect(host.providers.refresh).toHaveBeenCalledTimes(2);
  expect(host.config.patch).not.toHaveBeenCalled();
});

test("stops after the second discovery deadline", async () => {
  vi.useFakeTimers();
  const error =
    "Timed out refreshing WorkBuddy after 120000ms; pending: availability";
  host.providers.snapshot.mockResolvedValue({
    entries: [{ ...ready, status: "error", error }],
  });
  const pending = expect(verify()).rejects.toThrow(error);
  await vi.advanceTimersByTimeAsync(2_000);
  await pending;
  expect(host.providers.refresh).toHaveBeenCalledTimes(2);
});
