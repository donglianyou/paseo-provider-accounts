import { accountTimer } from "./operations";
import { createHash } from "node:crypto";
import { readFile, readdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { ResetTargetSchema, type ResetTarget, type ResetRequest } from "../shared/contracts";
import { remoteReset } from "../shared/remote-node";
import { writeFileAtomic } from "./account-storage";
import { runReset } from "./reset-cards.mjs";
import { z } from "zod";

type Paseo = PluginHandlerContext["paseo"];
const schedule = ResetTargetSchema.extend({ identity: z.string().regex(/^[a-f0-9]{64}$/) });

export class ResetMonitor {
  readonly intervalMinutes = accountTimer("resetMinutes");
  private readonly root = path.join(
    process.env.PASEO_HOME || homedir() + "/.paseo",
    "plugin-data",
    "provider-accounts",
    "reset-schedules",
  );
  private readonly failed = new Set<string>();
  private readonly busy = new Set<string>();
  private checking = false;
  private timer?: ReturnType<typeof setInterval>;
  private paseo?: Paseo;

  start(paseo?: Paseo) {
    if (paseo) this.paseo = paseo;
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.intervalMinutes * 60_000);
    this.timer.unref();
  }

  dispose() {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private file({ provider, serverId }: ResetTarget) {
    const name = createHash("sha256")
      .update(JSON.stringify([serverId, provider]))
      .digest("hex");
    return path.join(this.root, name + ".json");
  }

  private async execute(serverId: string | null, input: ResetRequest) {
    if (!serverId) return runReset(input);
    if (!this.paseo) throw new Error("Host directory unavailable");
    const client = await this.paseo.hosts.client(serverId);
    try {
      return await remoteReset(client, input);
    } finally {
      await client.dispose();
    }
  }

  async settings({
    provider,
    serverId,
    enabled,
    identity,
  }: ResetTarget & { enabled?: boolean; identity?: string }) {
    const file = this.file({ provider, serverId });
    if (enabled === undefined) {
      const data = await readFile(file, "utf8").catch((error) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      return {
        identity: data ? schedule.parse(JSON.parse(data)).identity : null,
        failed: this.failed.has(file),
      };
    }
    if (this.busy.has(file)) throw new Error("Reset check in progress");
    this.busy.add(file);
    try {
      if (enabled) {
        const entry = schedule.parse({ provider, serverId, identity });
        const view = await this.execute(serverId, { provider, action: "read" });
        if (view?.identity !== entry.identity) throw new Error("Account changed");
        await writeFileAtomic(file, JSON.stringify(entry));
      } else {
        await rm(file, { force: true });
      }
      this.failed.delete(file);
      return { identity: enabled ? identity! : null, failed: false };
    } finally {
      this.busy.delete(file);
    }
  }

  async tick() {
    if (this.checking) return;
    this.checking = true;
    try {
      await this.checkSchedules();
    } finally {
      this.checking = false;
    }
  }

  private async checkSchedules() {
    const files = await readdir(this.root).catch(() => []);
    const checked = new Set<string>();
    for (const name of files) {
      if (!this.timer) return;
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      const file = path.join(this.root, name);
      if (this.busy.has(file)) continue;
      this.busy.add(file);
      try {
        const target = schedule.parse(JSON.parse(await readFile(file, "utf8")));
        if (this.file(target) !== file) throw new Error("Invalid reset schedule");
        // A copied login can appear on several hosts. A dropped reply might
        // already have consumed a card, so never fail over within this poll.
        if (checked.has(target.identity)) continue;
        checked.add(target.identity);
        await this.execute(target.serverId, {
          provider: target.provider,
          identity: target.identity,
          action: "auto",
        });
        this.failed.delete(file);
      } catch {
        this.failed.add(file);
      } finally {
        this.busy.delete(file);
      }
    }
  }
}
