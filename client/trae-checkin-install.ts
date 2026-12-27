import { getPaseoClient } from "@getpaseo/plugin/client";
import { runRemoteNodeJson } from "../shared/remote-node";
import type { FleetCheckinHostCatalog } from "../shared/remote-checkin";

// Built with docker/online/trae-cn-bridge/package.ps1 in the Paseo repository.
const vsix = "UEsDBBQAAAAIABV1m11w/PO+mgAAABEBAAATAAAAW0NvbnRlbnRfVHlwZXNdLnhtbH2QMQ7CMBAEe15huYdDFBQoSQP8gA+crEviENun3BGZ3+OEDimUq9HsSls93kxichij1LZX5QuAuJ4CyiExxULaNAXUEqcOGN0TO4LT8XgGl6JS1L0uHbbZGVPdqMXXqOaeCxGfYm1n8Tlg9C2JWnP9OstsbZWyQlmwsCUPkuKPhMyjd6iFw4o3ZTfIPxdnFDd51qWhgvWJ5gNQSwMEFAAAAAgAFXWbXe4jwBKiAQAAHwMAABYAAABleHRlbnNpb24udnNpeG1hbmlmZXN0lVPBjhoxDL3zFVbuJMCprQYkxO4BtaxQoXus5J14mSwhiWLPFv6+mWGhcGnVU2zF8Xt+fqnWWO9xRysM7pVY4JkyuximaqJHeqTgePCBp6oRSV+M4bqhA7I+uDpHjq+i63gwlt7Jx0TZvPNxeK4xk9F4rGYDqFYkaFGwxFAtLQVxcoJvGHZtAZ4qCsMfGwVLO1WSkYZ1GFrivcSk/rAZ64keK1i3L95xQ3mqEjLFoY81emX63g+Ok8fTEx5otu5uYft9/giLp8rcXvWlxHV2SUrv2aKheg8ugDQ5trvm8krDhoIFBEHeg8Quyi0LWehR4VfMe05YE2CpyyRtDuCES5j8qXvRs9AF/gaug1/nTi1xxF16zU+9CKurts+OW/Qbaa2LehEt6cewc4GKLujbIt3Psf78qWzJ/G+bo1DohP3qgr12a92HkOaOX2VuNlgtAwt6j/0sd9kW847kX9gFojJ3TQbdOlKRmkJdEDsK1ZyZhGfnE7anRH8f6GLf4hCUpnjqMqBJZ3/rN45BwdzaTMz44qlzW3um84E2KIPf/4bZb1BLAwQUAAAACAAUdZtdBh0f5uMQAAAiMQAAFwAAAGV4dGVuc2lvbi9leHRlbnNpb24uY2pzxVrdcxzFEX/XXzHah2QvnNcCYoo6RahcMiROiO1CTuUBKNVqd0431t7uZWdXsiJUBVRkyxjxEYhJYoPjxFAugnECqYBtQH9MtHfyU/6FdM/Xzu6eLCt5iKugTvPR293TH7/umSCJeUa6nMyQlP4qZyl1nTgJaafLndb0RCCmY5o15mGsXDDws15jBQ6WS9ZJkFI/oz/xea9NUj8Ok/4vfnHyBNlobAzStUGWlFuTAY1hkbOapMuLNA56nh9kLIm9oOdnHgvyRerhGqfkd/Wsz5fH7pHLfTYHe+dZSBf91JOcnaKr85RzWGQIcfk3EpL7xBeXaDaXpymNM7X+ZGh2DNLkHA2yckdjsYcs8YEf0DOooOmJo0fJ2R7j5OwLx58lQdLvg25I4EcRJ1mPEhYfWWWgrVXiLwEVgrMpzfI05mQ9o+ezDY+cSsjJnxM/CJIcVgAtFq8k0QoNPSMI7EJ1nPcWUxYuUQ9HjsfhL32WvUD5AFZRI4Q6DtzxIiq2rTXa1hppa0HbgvTL0xMT3TwWGgbW4yRmIIAbsrRF1icI0WS5YArIdrkHOo/QRObX4sCL/YytULFhGtZL+fAbAXzPG0R+1k3SPpmZQRlY/OQTDpk19LwseT5Zpemcz6nbIh0zMT2xUbKVJknmGt3bfHWTKKQpuoCZLg/pOTmJXLEucSfLJYyfTXOegTyvvKJpzHoRjZfAGSaB08etiRenXvbylHk86NE+FdNOl0XUaSlhLbFLBdY2dzmaTKsiVtcHKqHbBz2BfUixFJ11wjM/y3kHPiVWOW2i1pGNCpEVP2KhC+ruD7IKCRd+EpKtDWjSJXJeHgLPUhYvOeR731PDHgz0QfvlgNLEj2bID6empnBiUs2wOIjykHLXeWnKacEnhEjCDyia2pEMvVe7Qt9f0ydKFinYARV+MYAx8Aeaki6LGe9RTvgqy4Ie8IW0uvAtsbCXgMJXGF0FP6ErsJ7ni32WkdUe6ISwjBs3h2gEvsMzFkUEPD1eAlLehM/BQonRFXx34EOsUuzxNlpRDK5AwzYJaeSvSQ36q+BaWgju0fM0yDM6J/92pVutk2VKB6fhd4dkaQ7HIsxfhb0IPeXhZBTnLWOehhe3pS1Lm4izt/PR8K2Pi6++GF65XXzz6r+/eXN47dPi7XcfvPrav1593RFEHv45FQYsJrtwCr1DsSlXCkW5jz8xNWURwxANh3xYoVFRYF1CX2CbiooaEZ62sLDyxALawcKCsDdSV42IvaiNravF/Xujy5+N/np59/794o0boJm9O18Vm1vFzd+M3rkwvPHmgw//vPv1G8V3m6Mbn+99fnP0x98Mr/5j+P5d0GdxYfvBxe29O78z+kT+pI6AH/kDOVIslwMVFnFKSYFzYtVYtos7d/fufAgnWmxdHG7/eeyJmmAgKbbFt4X7W0EEDJ2mA3DpzF3HwwA34X6mAz16/UYlLqiIYK9sxAV7UjA/a0EA1+E9/4ljT6njwH9ePghh1v3p/OlTnqTDumvui+PYebll7QvZEuWZ6/ToeUWuQ+I8ioSMNe+FiLhET6R+N7Mc2MR08OXVsOnQbZER4Rtt7f2hnT8yP10SCOlwZis4nVSbX3lFRlpFqmERzXnNiYfnqaZdM1g6QX1orLUpupM2XblehGfL9uoufKziwZDAD9SDQg41PViBS0tTz9jIHZyPERY/hnZWxRtqVaumMhx2H+2A9hf5cNG8TfwwPJsg0tQDYEXpWkebk2d8q+KokuM26YGfdCq+qfa12gRwHos65AQ4jBcnq6C0xwhGU0i0wrdrZh/0koRTjN0PyVuWmQMvqcpj5ojE2KyHXIHayyFP8EKesZmpzIsdaLLjRKkutez7MIclGG2Euk6FKAqVcxrqTIsq37Cx5oFpfYxeJZT430IJDvVpf5EqsAwsK3k0bB5Ea48QXeKwXTMsYVbyBFXAFrRmPSwbZCDQ8RqQ6qSYFHMKzOkYOzZZfnFjeO3S3s77xdWPhlcuDq99BtkHM+W1WzJHDq9/PLp2GcaHn92QqRQWPHhtp9jEHFnc3K7lqXGw1Y854HoBXJGtDilZVAcI3g+Qj7g0TZNU24FAQiaOyWPHSHH05wr9hgzOCPet+hzjR0AjkOwoA8qQSAStWU9Dak3VxDjMHuY8rIRiMpIxBzNSmkW5CMzD2qHNxAxJczF/arMxA8Z81EjLE6pwwftmnoH4EFJwN0hU02oelSJYL+UhxvLUzLQ1YR+5GSZEnn7x9pXhP7d271148MkVOF95lAiAvvoCbGD499eLv10o3roOhlHc+Gux+bE0ib3v3hO/L0hQNfzLq2Ake9uXRrd2infeAsshirg2DPKY9WWi+BfxpDKO0MIpPnl9+NG1vZ3fIwTSRmgY2717vXj7Dozvfn2z2Lrw4LfXiwubu/feAvuUIApt8u13R1e/Lt4BGLdZfH5XIb/LO7Bl77u7daOtcQDW6rTK0zGq3Jgo/6+UCpVPkLJF+izambS2tghKLRmTbGSmEVMcRnBKML1eCTHK0MgGfllWi/hL2A6YqNvnwhoAt5MzEBIYFMiuqqXEBKfZWdanSZ7pYSgReQsEsQEOJt2ZRlkquI0gWi/mHD/W9SNOcQyKr9MxJfT8IGIBy2QUJhB9sBqj5yE4mzKUxWKQ+1CinYHyPalCSij9JD3wYLEQsssRqPYyBgXrr8GpsVDUZZ1xah/EAjIwC6IRIJPkKUlWY0/xK/ixMq6M6a4JzMYZUYNCTeJw8EcZX1DoRoU1vH3zwY27o6ufD2//BWxtdPsSlAnKqK9+BOYjY+To1jba+4VKpUC0HvFj0xMSu5hUID+6PyKyTkfnAAGCNBrax7GlN0ued7/eLt68+2Bze7h1RZQRH+zuYOQeW1WooIXNNjg73kxP2PdSv11j21qOSd1h8vDk1lwXiUhLRWplg0CMt/blvvj2veLStlTw6NIWOPPom3vF394tdjb3PnkNKjNVIL377e79m/vKITSrlCa7hBKABz0aLDuNj1v5CZwzXIPkhBYL2zplI9M7Cie0DCbuneNJ7LQ8tUSmrVJ7uqdSy9wVZVW6M82q/s5Xu9/ujN6/RR4nexe/lM2W4vYHo88+AQWM7t2R2XnMyUEGWWFJLnu/yiWUnCkaoskhjW0i8ZRnfkhwqb9bOQCTrqVy5QmotlWrBtJqDB226NCfNAc7rvgQinh4ASJT0iMVIfhvXCF2CJArssp+jqCiztaVR+kIWPsVhpEo9v+LX4iBJybOVs1RzJYIZcMAHzk2Hgo+POmKlGX2g637UVRG3Hpek2lctk40NBe9mTkQA/uI+943vKDWYUBhsVo+Lwy9vGuI/QHvJdmBxH4MkbVKSO00pILIZ/0D6cyJVRVKjt3H1xpTS1x0TFrWhJPq72ZUFMote80wIkjIMD13CgkvZ8mARMkS5H9x2yHNB1lzZITU+l31Uww0p3JEqR7jz2H2p5IXvLdBrlsA/8T1Ev7RIZU5ONYOWd/QvQY1h+zQ8KSM8zK5jyk+IhHeF9TqBRaDTJ7nKaZqNGnsL0ZUlrnCqsZQjJOFwO8PfLYUO/X9IQvnmmztUxctRgmurOj4BATVAEobiAhrRPAMSIlErC8QmA8jodf4quJ6Un0PgURdRZNaImsSLQfKxnIEXAUSBefPwdfzdF++m5ahbcIwzDiAPMFxuKb5bRIaQLWLdWvtQJrIWRmvBtA6skkzFmAwj2MUxfLzBiy0slkNBcKk109C1VVjMR/AKtFRq84IjTnjbILFIr07GhgIqpKnR/OtcRpk4u5sKcXLM0O5lFQiTBxDDcjoL+GuFeukB4I2aZr5DO9Ax7Ah8gcQnUviLkv7ArXbDZYqhFVd/hUwEukshwONL1bDbbseMtuVwPeyxpZMHpr5bIkuYaaJLS0p85jng0GSgm6cOnDLklCWWKbAwvaXW2nIPU1+QJ58CptyUy0vS07On54X7Ra35XEojag71SaPT9VQmSQryLu1KXQKVJo0zFqifDiSqKrOKvTN1WwePUILu6rwZr9A0pnFy91QBASJ4yROlm6BC7xFys6BIk74az+ja2INig3zQvoZI78FA2bVXmuo04SotVMS0cmIhWzUdapuFGf2SXe1GkG69EzF2SEISiIaugqP1xHKOLFcUzHocZd1DScrRbIdtXTh8vIsoIOMHnxnaDtJG9KcfDWw0KdxXuJDqLkVaAGnon7KSS3Ee2TOHwDHsi4/eeLZ73MQ4RzVF0op1DIV/rpyHzkY9NaMrDVbTy81wbt4CTz+jFHNYn52XNJvuj5kE3lObXMMpV51kpxV8RyjwnicUJ6ZYMCmIFMp3v1JWWbH+0KTN8vu62HYmjJ5QUUa9RXdzERjNRlDHhfwpVOH59iB6ekpq59lBFLsmLxQBd810F1a7KyVSTqPltCUN+VxGbmNYptgfUwet/G6gQUR4xmN3RUegCe3ZZFWdroWfY4Wiu9SvHMJRAH9BIXGK97zp+eOP3/8zJkTx88eB8cR/Srg3MlSnx4JYse6B2PohuUjJ1dpMkuWxVMme8a6S2ciJwJLEzLglWwgX+2x16f61hQFqd6EQgJyVPdhQkbLOj3Z4RC4Fhgul5cs9QRukkxZ97cSTFV02BkPuOQaz+CukjRHCCvqE0ye8zRzTUMxiBJehSP6FVO6Ilw9ppl6tDUvhlxXUrNSoiLv+WGoJ6etCS8Bc3Qd8SUQXyZTvQdKV4pFhtxW3+cam7V3wSaepQnkrOp6q8N6DHDAAZtQehYPcvGAzKkTejYGZaJXO3nWfVoHa53BA6oeT0h4EPTyeLmCESThx+AwccqOUGJGP9h5hjx17NiTT5mMVGe1ksLkTutBD5iP/aTJ1ly36zpgq77T1twaWrIt+yv9pw0aResAxBLPAgaQiahkt+yw12IPOYjxjWpOn/WkW4oiCH8dKHnzaOsgroanpBvJUkKe/6SycXwVVf1M7cqmOas/DwCj/lZCflYb00bDcMdoX949l0U/44NEPKNTV5DaFUvAAekRrMvyYWztK9dp7aMzUXEKV/VkABbljRoR39Ar6y1v69jlo8HwOQiT+GjQxXgJQUz6QstjMsEi3IeVeRyxeNmsqzWJ1kVmgP8UC7ZXKxWIHRWewbrhn/fSSwM2oPB/jP9HRPB3IHiysF3B5Mi81J6xJ6PcpqjAcX85ZKlgWMRp+AO735J7fFwAp5anXNxrW2/FSpvL+gMMmZhEMJRLnqZL+qspy6hRHqxuk5r5rAshpDdsiG92I3+pg89GHetz4hyQt5LQOBWr1TWhN4zNGdClVtTeJIouqchsSYwXvnaallnFfjgsR8o3V42no5PW01EAQSovYVpPaT/J6Cm8gqpO5Cmbt55rmjRvNTdMxpJPfCuupEqu0pXkmlmvphH7jk10nBULZeN52t5vkvE4JFOriDakxsSVPmAxLHAGyBvoJQfOZMqxySicYs6ko0y6ybvuv9aZBVc6ga0sP16iv6w9otVVaOthW38M4CgzO8UT28o+ZTtKt2gyUJPlAA7peSzVuWhUaONpVyFLeyxIQcNrdD0rfWKDY8v253/5lsBujFXu4LBlLy7VzZX18Nqnexc/Ld64ZZ4Umjtz9QpRP1Aszf4o9s5UT0bm+0MzIq8u5WvHYvOfu/evmNcbeHUprjTt74/uvzf88Hr9uaH9cMBoT0UEqJ/EpcSV4rsPmpejxeZWU8h9n44okhCjhh/8afjl7+QDTknV5luSHP3hfvEtaPI1eV9S/PZN9UxAP+bcvXcZppCwMrWNif8AUEsDBBQAAAAIABR1m13O8eMOJQEAAB0CAAAWAAAAZXh0ZW5zaW9uL3BhY2thZ2UuanNvbpWQQUsDMRCF7/0VYc82Wk/qTUq9CEWs4EEUpsnYHTdNQjJZLaX/3SS7tb16G+Z7781j9hMhGgtbbO5EwwFwquxUY+zY+eaiQE3RG9gtR80TRHTi5fl+IebLQdFjiORsoTN5LWejD6MK5Hkk8xZVJ8gKboNLm/YYIcUKrRYgGGIn2JUppMiohXEKjPh2oYseFArIuoCcghXEMY/e7IqjVpLDVZ/WhmKLodz0BUxrzEC3QLWMvMQfRltaS/UVBwiKqYfSd9Gj5ZiFb3mfibMrhsDJP5At4brJ+/dq+st5JKtPjkRnErshiyVuP8A+KqfrMz9m8vZGXhXtoWoVeFiTIaZzQ7LjS16PvzjBjGPy3oWM8/ITTMQKamC5Rrk5mH9ZS5/JYfILUEsBAhQAFAAAAAgAFXWbXXD8876aAAAAEQEAABMAAAAAAAAAAAAAAAAAAAAAAFtDb250ZW50X1R5cGVzXS54bWxQSwECFAAUAAAACAAVdZtd7iPAEqIBAAAfAwAAFgAAAAAAAAAAAAAAAADLAAAAZXh0ZW5zaW9uLnZzaXhtYW5pZmVzdFBLAQIUABQAAAAIABR1m10GHR/m4xAAACIxAAAXAAAAAAAAAAAAAAAAAKECAABleHRlbnNpb24vZXh0ZW5zaW9uLmNqc1BLAQIUABQAAAAIABR1m13O8eMOJQEAAB0CAAAWAAAAAAAAAAAAAAAAALkTAABleHRlbnNpb24vcGFja2FnZS5qc29uUEsFBgAAAAAEAAQADgEAABIVAAAAAA==";

// Use TRAE's own CLI next to the running application, including custom installs.
// Do not close or reload a window while the user has work in progress.
export const installScript = String.raw`
if (process.platform !== "win32") return false;
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const home = process.env.PASEO_HOME?.trim() || path.join(os.homedir(), ".paseo");
const config = JSON.parse(await fs.readFile(path.join(home, "config.json"), "utf8"));
const account = (config.agents?.providers ?? config.providers)?.["desktop-trae-cn"];
if (!account || account.enabled === false || account.env?.TRAE_CN_STORAGE_PATH ||
    process.env.TRAE_CN_STORAGE_PATH || !process.env.LOCALAPPDATA) return false;
const run = require("node:util").promisify(require("node:child_process").execFile);
const { stdout } = await run(path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), [
  "-NoProfile", "-NonInteractive", "-Command",
  "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); [System.Diagnostics.Process]::GetProcessesByName('Trae CN') | Where-Object { $_.SessionId -eq [System.Diagnostics.Process]::GetCurrentProcess().SessionId -and $_.Path } | Select-Object -First 1 -ExpandProperty Path"
], { windowsHide: true, timeout: 8000 });
const exe = stdout.trim();
if (!path.isAbsolute(exe) || path.basename(exe).toLowerCase() !== "trae cn.exe") return false;
const cli = path.join(path.dirname(exe), "resources", "app", "out", "cli.js");
await fs.access(cli);
const opts = { windowsHide: true, timeout: 30000, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } };
const list = async () => (await run(exe, [cli, "--list-extensions", "--show-versions"], opts)).stdout;
const installed = async () => (await list()).split(/\r?\n/).some(line => {
  const match = /^paseo-local\.trae-cn-desktop@(\d+)\.(\d+)\.(\d+)$/.exec(line.trim());
  return match && (+match[1] > 1 || (+match[1] === 1 && (+match[2] > 2 || (+match[2] === 2 && +match[3] >= 1))));
});
if (!(await installed())) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-trae-"));
  const file = path.join(tmp, "trae-cn-desktop.vsix");
  try {
    await fs.writeFile(file, Buffer.from(payload.vsix, "base64"), { flag: "wx" });
    await run(exe, [cli, "--install-extension", file], opts);
    if (!(await installed())) return false;
  } finally {
    await fs.rm(file, { force: true });
    await fs.rmdir(tmp);
  }
}
if (!payload.activate) return true;

// A running window may still have the previous extension loaded. Probe the
// check-in pipe without sending a request. Ignore stale files after IDE crashes.
const net = require("node:net");
const dir = path.join(process.env.LOCALAPPDATA, "Paseo", "trae-cn", "checkin");
async function ready() {
  for (const file of await fs.readdir(dir).catch(() => [])) {
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.json$/i.test(file)) continue;
    const socket = net.createConnection("\\\\.\\pipe\\paseo-trae-" + file.slice(0, -5));
    const live = await new Promise((resolve) => {
      socket.once("connect", () => resolve(true));
      socket.once("error", () => resolve(false));
      socket.setTimeout(500, () => resolve(false));
    });
    socket.destroy();
    if (live) return true;
  }
  return false;
}
if (await ready()) return true;
await run(exe, [cli, "--new-window"], opts);
const deadline = Date.now() + 25000;
while (Date.now() < deadline) {
  await new Promise((resolve) => setTimeout(resolve, 500));
  if (await ready()) return true;
}
return false;
`;

export function desktopTargets(catalog: readonly FleetCheckinHostCatalog[]) {
  return catalog.filter((host) =>
    host.hostStatus === "online" && host.agents.some((agent) => agent.providerId === "desktop-trae-cn"),
  );
}

export function installDesktopCheckin(host: FleetCheckinHostCatalog): Promise<boolean> {
  return setupDesktopCheckin(host.serverId, false);
}

export function prepareDesktopCheckin(serverId: string): Promise<boolean> {
  return setupDesktopCheckin(serverId, true);
}

async function setupDesktopCheckin(serverId: string, activate: boolean): Promise<boolean> {
  try {
    return await runRemoteNodeJson<boolean>(getPaseoClient(serverId), {
      name: "provider-accounts-install-trae-checkin",
      script: installScript,
      payload: { vsix, activate },
      timeoutMs: 120000,
    }) === true;
  } catch {
    return false;
  }
}
