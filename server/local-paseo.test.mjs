import { expect, test, vi } from "vitest";
import { createHostClient } from "@getpaseo/client/node";
import { createPaseoApi } from "@getpaseo/client";
import { withChatWorkspaces } from "./local-paseo.mjs";

vi.mock("node:fs", () => ({ readFileSync: () => "local-host" }));
vi.mock("./local-endpoint.mjs", () => ({
  localPaseoConnection: () => ({ address: "/local.sock" }),
}));
vi.mock("@getpaseo/client/node", () => ({ createHostClient: vi.fn() }));
vi.mock("@getpaseo/client", () => ({ createPaseoApi: vi.fn() }));

test("chat opts in to projectless workspaces and releases the session on failure", async () => {
  const close = vi.fn();
  const dispose = vi.fn();
  const workspaces = {};
  createHostClient.mockReturnValue({
    connect: async () => {},
    getLastServerInfoMessage: () => ({ serverId: "local-host" }),
    close,
  });
  createPaseoApi.mockReturnValue({ workspaces, dispose });
  await expect(withChatWorkspaces("/home", async (session) => {
    expect(session).toBe(workspaces);
    expect(close).not.toHaveBeenCalled();
    throw new Error("launch failed");
  })).rejects.toThrow("launch failed");
  expect(createHostClient).toHaveBeenCalledWith("/local.sock", expect.objectContaining({
    capabilities: expect.objectContaining({ projectless_workspaces: true }),
  }));
  expect(dispose).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
});

test("a different local host cannot receive the chat", async () => {
  const close = vi.fn();
  createHostClient.mockReturnValue({
    connect: async () => {},
    getLastServerInfoMessage: () => ({ serverId: "other-host" }),
    close,
  });
  const run = vi.fn();
  await expect(withChatWorkspaces("/home", run)).rejects.toThrow("Unexpected host");
  expect(run).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});
