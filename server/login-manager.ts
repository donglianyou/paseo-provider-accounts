import operations from "../shared/operations.json";
import { accountTimer } from "./operations";
import { detachSyncedAntigravity } from "./antigravity-auth-sync";
import { randomUUID } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnProcess, terminateProcess, type PluginHandlerContext } from "@getpaseo/plugin/server";
type PaseoApi = PluginHandlerContext["paseo"];
import {
  DOMESTIC_ACP_PRESETS,
  ISOLATED_DIR_ENV_KEYS,
  classifyProviderMeta,
  domesticActionCommand,
  isQoderEntryDispatcherPath,
  isQoderPreset,
  readCodexSourceBinding,
  readProxySourceBinding,
  type LoginJobSnapshot,
  type LoginJobStatus,
  type LoginMethod,
} from "../shared/contracts";
import {
  LOAD_SSH_PROXY_LAUNCHER,
  asStringRecord,
  ensureAntigravityCommandHealed,
  ensureProviderIsolatedDirsOnDisk,
  expandUserPath,
  findInstalledQoderCnExecutable,
  findInstalledQoderExecutable,
  inspectCodexCliLogin,
  refreshLocalUsageCache,
  resolveExecutableForProvider,
  type RawProviderConfig,
} from "./accounts";

import {
  detectAwaitingAuthCode,
  extractAuthUrl,
  extractDeviceCode,
  normalizeSubmittedAuthCode,
  stripAnsi,
} from "../shared/login-parse";

export {
  detectAwaitingAuthCode,
  extractAuthUrl,
  extractDeviceCode,
  normalizeSubmittedAuthCode,
  stripAnsi,
};

const INVALID_AUTH_CODE_PATTERN =
  /invalid_grant|malformed auth code|wasn't accepted|invalid code|expired/i;
const NETWORK_PROXY_ERROR_PATTERN =
  /SSH\s*(?:exit\s+(?:tunnel|proxy)|\u51fa\u53e3\u96a7\u9053)|SOCKS5|502 Bad Gateway|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|fetch failed|timed out|proxy/i;
const MAX_OUTPUT_CHARS = operations.login.outputChars;
const loginMinutes = accountTimer("loginMinutes");
const JOB_TIMEOUT_MS = loginMinutes * 60_000;
const FINISHED_RETENTION_MS = operations.login.retentionMinutes * 60_000;
const SUBMIT_WAIT_MS = operations.login.submitWaitMs;

export async function prepareLoginChildEnv(
  providerId: string,
  cfg: RawProviderConfig,
): Promise<NodeJS.ProcessEnv> {
  await ensureProviderIsolatedDirsOnDisk(providerId, cfg);
  const providerEnv = asStringRecord(cfg.env);
  const normalizedEnv: Record<string, string> = { ...providerEnv };

  for (const envKey of ISOLATED_DIR_ENV_KEYS) {
    const raw = normalizedEnv[envKey];
    if (!raw || !raw.trim()) continue;
    const expanded = expandUserPath(raw);
    await mkdir(expanded, { recursive: true, mode: 0o700 });
    normalizedEnv[envKey] = expanded;
  }

  const meta = classifyProviderMeta(providerId, cfg);
  if (meta.kind === "codex-official" && !normalizedEnv.CODEX_HOME) {
    const defaultCodex = expandUserPath(
      process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
    );
    await mkdir(defaultCodex, { recursive: true, mode: 0o700 });
    normalizedEnv.CODEX_HOME = defaultCodex;
  } else if (meta.kind === "claude-official" && !normalizedEnv.CLAUDE_CONFIG_DIR) {
    const defaultClaude = path.join(os.homedir(), ".claude");
    await mkdir(defaultClaude, { recursive: true, mode: 0o700 });
    normalizedEnv.CLAUDE_CONFIG_DIR = defaultClaude;
  }

  return { ...process.env, ...normalizedEnv };
}

interface ActiveLoginJob {
  jobId: string;
  providerId: string;
  status: LoginJobStatus;
  authUrl: string | null;
  deviceCode: string | null;
  awaitingAuthCode: boolean;
  authCodeSubmitted: boolean;
  message: string;
  outputTail: string;
  child: ChildProcess | null;
  timeout: ReturnType<typeof setTimeout> | null;
  finishedAt: number | null;
  waiters: Set<() => void>;
}

export class LoginManager {
  private readonly jobs = new Map<string, ActiveLoginJob>();

  private pruneOldJobs(): void {
    const now = Date.now();
    for (const [id, job] of this.jobs.entries()) {
      if (job.finishedAt !== null && now - job.finishedAt > FINISHED_RETENTION_MS) {
        this.jobs.delete(id);
      }
    }
  }

  private toSnapshot(job: ActiveLoginJob): LoginJobSnapshot {
    return {
      jobId: job.jobId,
      providerId: job.providerId,
      status: job.status,
      authUrl: job.authUrl,
      deviceCode: job.deviceCode,
      awaitingAuthCode: job.awaitingAuthCode,
      authCodeSubmitted: job.authCodeSubmitted,
      message: job.message,
      outputTail: job.outputTail,
    };
  }

  private notifyWaiters(job: ActiveLoginJob): void {
    const callbacks = [...job.waiters];
    job.waiters.clear();
    for (const resolve of callbacks) resolve();
  }

  async startLogin(
    paseo: PaseoApi,
    providerId: string,
    method: LoginMethod,
  ): Promise<LoginJobSnapshot> {
    this.pruneOldJobs();

    for (const existing of this.jobs.values()) {
      if (existing.providerId === providerId && existing.status === "running") {
        await this.cancelJob(existing.jobId);
      }
    }

    const { config } = await paseo.config.get();
    const rawProviders = (config.providers ?? {}) as Record<string, RawProviderConfig>;
    const cfg: RawProviderConfig = rawProviders[providerId] ?? {};
    const meta = classifyProviderMeta(providerId, cfg);
    const providerEnv = asStringRecord(cfg.env);
    if (readCodexSourceBinding(providerEnv)) {
      throw new Error("Manage sign-in on the selected Codex source host.");
    }
    const childEnv = await prepareLoginChildEnv(providerId, cfg);
    const proxySource = readProxySourceBinding(providerEnv);
    let binary = resolveExecutableForProvider(providerId, cfg);

    let args: string[];
    let initialMessage: string;

    if (meta.kind === "codex-official") {
      const useDevice = method === "device" || method === "relogin-device";
      args = useDevice ? ["login", "--device-auth"] : ["login"];
      initialMessage = useDevice
        ? "Requesting an OpenAI device login code..."
        : "Starting browser sign-in. Complete authorization in the opened page...";
    } else if (meta.kind === "antigravity" && meta.antigravityMode === "google-oauth") {
      args = ["acp", "--login"];
      initialMessage = proxySource
        ? `Starting Antigravity Google sign-in via "${proxySource.hostLabel}" SSH proxy tunnel...`
        : "Starting Antigravity Google sign-in. Complete authorization in the opened browser...";
    } else if (meta.kind === "claude-official") {
      args = ["auth", "login"];
      initialMessage = proxySource
        ? `Starting official Claude sign-in via "${proxySource.hostLabel}" SSH proxy tunnel...`
        : "Starting official Claude sign-in. Complete authorization in the opened browser...";
    } else if (meta.kind === "domestic-acp" && meta.domesticPreset) {
      const preset = meta.domesticPreset;
      if (preset === "trae") {
        if (childEnv.TRAECLI_PERSONAL_ACCESS_TOKEN && method === "device") {
          args = ["login", "--with-trae-pat"];
          if (childEnv.TRAECLI_HOST) {
            args.push("--base-url", childEnv.TRAECLI_HOST);
          }
          initialMessage = "Exchanging Personal Access Token (PAT) for TRAE isolated directory credentials...";
        } else {
          args = ["login"];
          initialMessage = "Starting TRAE browser SSO sign-in. Complete authorization in the opened page...";
        }
      } else if (isQoderPreset(preset)) {
        const isCn = preset === "qoder-cn";
        const needsManagedLogin =
          path.basename(binary).toLowerCase() === "npx" ||
          (!binary.includes("/") && !binary.includes("\\")) ||
          isQoderEntryDispatcherPath(binary, preset);
        if (needsManagedLogin) {
          const installed = isCn
            ? findInstalledQoderCnExecutable()
            : findInstalledQoderExecutable();
          if (installed) {
            binary = installed;
            args = ["login"];
          } else {
            const loginCmd = domesticActionCommand(preset, "login", {
              isWindows: process.platform === "win32",
            });
            binary = loginCmd[0]!;
            args = loginCmd.slice(1);
          }
        } else {
          args = ["login"];
        }
        initialMessage = isCn
          ? "Starting Qoder CN (qoder.cn) browser sign-in (for headless cross-host setups, set QODERCN_PERSONAL_ACCESS_TOKEN in Edit)..."
          : "Starting Qoder International (qoder.com) browser sign-in (for headless cross-host setups, set QODER_PERSONAL_ACCESS_TOKEN in Edit)...";
      } else if (preset === "kimi") {
        binary = binary || "kimi";
        args = ["login"];
        initialMessage = "Starting Kimi Code sign-in. Follow the authorization link below...";
      } else if (preset === "minimax-code") {
        const loginCmd = domesticActionCommand("minimax-code", "login", {
          isWindows: process.platform === "win32",
        });
        binary = loginCmd[0]!;
        args = loginCmd.slice(1);
        initialMessage =
          "Starting MiniMax Code sign-in. Open the authorization link below and confirm the device code...";
      } else {
        const presetTitle = DOMESTIC_ACP_PRESETS[preset].title;
        throw new Error(
          `${presetTitle} requires entering an API key in Edit, or copying the terminal login command to run interactive sign-in on the target host.`,
        );
      }
    } else {
      throw new Error(
        "This provider type does not use browser OAuth sign-in. Edit it to configure an API key or switch to official mode.",
      );
    }

    const jobId = randomUUID();
    const job: ActiveLoginJob = {
      jobId,
      providerId,
      status: "running",
      authUrl: null,
      deviceCode: null,
      awaitingAuthCode: false,
      authCodeSubmitted: false,
      message: initialMessage,
      outputTail: "",
      child: null,
      timeout: null,
      finishedAt: null,
      waiters: new Set(),
    };
    this.jobs.set(jobId, job);

    // If this provider uses an SSH exit proxy source (e.g. a local machine routing through a remote host without VPN),
    // route the OAuth login CLI itself through ssh-proxy-launcher so browser/CLI token exchange succeeds without VPN.
    let spawnBin = binary;
    let spawnArgs = args;
    const spawnEnv: NodeJS.ProcessEnv = { ...childEnv };
    if (proxySource) {
      spawnBin = process.platform === "win32" ? "node.exe" : "node";
      const agentArg =
        meta.kind === "codex-official"
          ? "codex"
          : meta.kind === "claude-official"
            ? "claude"
            : "antigravity";
      spawnArgs = [
        "--input-type=module",
        "-e",
        LOAD_SSH_PROXY_LAUNCHER,
        "--",
        `--paseo-agent=${agentArg}`,
        ...args,
      ];
      spawnEnv.PASEO_PROXY_SOURCE_TARGET_CMD = JSON.stringify([binary]);
    } else if (
      meta.kind === "antigravity" &&
      meta.antigravityMode === "google-oauth" &&
      childEnv.ANTIGRAVITY_HOME?.trim()
    ) {
      const isolatedHome = childEnv.ANTIGRAVITY_HOME.trim();
      spawnEnv.HOME = isolatedHome;
      spawnEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "true";
      if (process.platform === "win32") {
        spawnEnv.USERPROFILE = isolatedHome;
        delete spawnEnv.HOMEDRIVE;
        delete spawnEnv.HOMEPATH;
      }
      if (!spawnEnv.SSH_CONNECTION && !spawnEnv.SSH_CLIENT && !spawnEnv.SSH_TTY) {
        spawnEnv.SSH_CONNECTION = "127.0.0.1 1 127.0.0.1 22";
      }
    }

    const child = spawnProcess(spawnBin, spawnArgs, {
      env: spawnEnv,
      stdio: "pipe",
    });
    child.stdin?.on("error", () => undefined);
    job.child = child;

    let submittedOutputSuffix = "";
    let invalidSubmittedCode = false;
    let networkProxyFailedAfterSubmit = false;
    const appendOutput = (chunk: Buffer | string) => {
      const text = stripAnsi(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
      // A CLI may echo stdin, even in fragments. Only expose known safe diagnostics after submission.
      if (job.authCodeSubmitted) {
        const diagnostic = submittedOutputSuffix + text;
        invalidSubmittedCode ||= INVALID_AUTH_CODE_PATTERN.test(diagnostic);
        networkProxyFailedAfterSubmit ||= NETWORK_PROXY_ERROR_PATTERN.test(diagnostic);
        submittedOutputSuffix = diagnostic.slice(-64);
        return;
      }
      job.outputTail = (job.outputTail + text).slice(-MAX_OUTPUT_CHARS);

      const url = extractAuthUrl(job.outputTail);
      if (url && !job.authUrl) job.authUrl = url;
      const code = extractDeviceCode(job.outputTail);
      if (code && !job.deviceCode) job.deviceCode = code;
      job.awaitingAuthCode =
        !job.deviceCode &&
        (job.awaitingAuthCode ||
          detectAwaitingAuthCode(job.outputTail, job.authUrl, job.deviceCode));

      if (job.status === "running") {
        if (job.deviceCode) {
          job.message = "Copy the device code below and complete verification in your browser.";
          this.notifyWaiters(job);
        } else if (job.authCodeSubmitted) {
          job.message = "Authorization code submitted. Verifying and exchanging credentials...";
          this.notifyWaiters(job);
        } else if (job.awaitingAuthCode) {
          job.message =
            "Browser sign-in started. After authorizing in your browser, paste the authorization code or full callback URL below.";
          this.notifyWaiters(job);
        } else if (job.authUrl) {
          job.message = "Browser sign-in started. If it did not open automatically, use the link below.";
          this.notifyWaiters(job);
        }
      }
    };

    child.stdout?.on("data", appendOutput);
    child.stderr?.on("data", appendOutput);

    child.on("error", (err: Error) => {
      if (job.status !== "running") return;
      if (job.timeout) clearTimeout(job.timeout);
      job.timeout = null;
      job.child = null;
      job.status = "failed";
      job.finishedAt = Date.now();
      job.message = `Failed to start login process (${binary}): ${err.message}`;
      this.notifyWaiters(job);
    });

    child.on("close", async (code, signal) => {
      if (job.timeout) clearTimeout(job.timeout);
      job.timeout = null;
      job.child = null;
      if (job.status !== "running") return;
      if (code === 0) {
        const stored =
          meta.kind !== "codex-official" ||
          (await inspectCodexCliLogin(binary, childEnv, true)) === "logged_in";
        if (job.status !== "running") return;
        if (stored && meta.kind === "antigravity") {
          try {
            await detachSyncedAntigravity(paseo, providerId);
          } catch {
            job.status = "failed";
            job.message = "Sign-in completed, but clearing the previous Antigravity sync binding failed.";
            job.finishedAt = Date.now();
            this.notifyWaiters(job);
            return;
          }
        }
        job.status = stored ? "succeeded" : "failed";
        job.message = stored
          ? "Sign-in succeeded. Refreshing Paseo provider status..."
          : "Authorization completed, but a newly launched Codex process could not read the saved login. Check local credential storage and try again.";
        if (stored) {
          void (async () => {
            if (providerId === "antigravity" || meta.kind === "antigravity") {
              await ensureAntigravityCommandHealed(paseo).catch(() => undefined);
            }
            await paseo.providers.refresh({ providers: [providerId] }).catch(() => undefined);
            await refreshLocalUsageCache();
          })();
        }
      } else {
        job.status = "failed";
        if (job.authCodeSubmitted && invalidSubmittedCode) {
          job.message = "The authorization code is invalid or expired. Click Sign In Again to request a fresh link.";
        } else if (job.authCodeSubmitted && networkProxyFailedAfterSubmit) {
          job.message =
            "Authorization code submitted, but the network or proxy tunnel failed during token exchange. Check your proxy or SSH route and try again.";
        } else {
          const reason = signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`;
          job.message = `Sign-in did not complete (${reason}). Check the CLI output below.`;
        }
      }
      job.finishedAt = Date.now();
      this.notifyWaiters(job);
    });

    job.timeout = setTimeout(() => {
      if (job.status !== "running") return;
      job.status = "failed";
      job.finishedAt = Date.now();
      job.message = `Sign-in timed out after ${loginMinutes} minutes. Please try again.`;
      const running = job.child;
      job.child = null;
      if (running) void terminateProcess(running).catch(() => undefined);
      this.notifyWaiters(job);
    }, JOB_TIMEOUT_MS);

    await new Promise<void>((resolve) => {
      if (job.status !== "running" || job.authUrl || job.deviceCode || job.awaitingAuthCode) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        job.waiters.delete(done);
        resolve();
      }, 2200);
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      job.waiters.add(done);
    });

    return this.toSnapshot(job);
  }

  async submitInput(jobId: string, rawCode: string): Promise<LoginJobSnapshot> {
    const cleaned = normalizeSubmittedAuthCode(rawCode);
    if (!cleaned) {
      throw new Error("Paste the authorization code or full callback URL first.");
    }
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new Error("The login job has expired or does not exist. Start sign-in again.");
    }
    if (job.status !== "running") {
      throw new Error("This login job has already ended. Start sign-in again.");
    }
    if (job.authCodeSubmitted) return this.toSnapshot(job);
    if (job.deviceCode) throw new Error("Enter the device code in your browser.");
    const stdin = job.child?.stdin;
    if (!stdin || !stdin.writable || stdin.destroyed) {
      throw new Error("The login process input stream is closed. Start sign-in again.");
    }

    job.authCodeSubmitted = true;
    job.message = "Authorization code submitted. Verifying and exchanging credentials...";

    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        job.waiters.delete(onNotify);
        resolve();
      };
      const onNotify = () => {
        if (job.status === "running") job.waiters.add(onNotify);
        else finish();
      };
      const timer = setTimeout(finish, SUBMIT_WAIT_MS);
      job.waiters.add(onNotify);
      const writeFailed = () => {
        if (job.status !== "running") return;
        job.status = "failed";
        job.finishedAt = Date.now();
        job.message = "Failed to send authorization code. Please sign in again.";
        if (job.child) void terminateProcess(job.child).catch(() => undefined);
        this.notifyWaiters(job);
      };
      try {
        stdin.write(`${cleaned}\n`, "utf8", (err) => {
          if (err) writeFailed();
        });
      } catch {
        writeFailed();
      }
    });

    return this.toSnapshot(job);
  }

  pollJob(jobId: string): LoginJobSnapshot {
    const job = this.jobs.get(jobId);
    if (!job) {
      return {
        jobId,
        providerId: "",
        status: "failed",
        authUrl: null,
        deviceCode: null,
        awaitingAuthCode: false,
        authCodeSubmitted: false,
        message: "The login job has expired or does not exist. Start sign-in again.",
        outputTail: "",
      };
    }
    return this.toSnapshot(job);
  }

  async cancelJob(jobId: string): Promise<void> {
    const job = this.jobs.get(jobId);
    if (!job) return;
    if (job.timeout) clearTimeout(job.timeout);
    job.timeout = null;
    if (job.status === "running") {
      job.status = "canceled";
      job.finishedAt = Date.now();
      job.message = "Sign-in canceled.";
    }
    const child = job.child;
    job.child = null;
    if (child) {
      await terminateProcess(child).catch(() => undefined);
    }
    this.notifyWaiters(job);
  }

  async disposeAll(): Promise<void> {
    const ids = [...this.jobs.keys()];
    await Promise.all(ids.map((id) => this.cancelJob(id)));
    this.jobs.clear();
  }
}
