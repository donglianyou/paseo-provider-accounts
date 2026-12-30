import { homedir } from "node:os";
import path from "node:path";
import { readdirSync, lstatSync } from "node:fs";

// The launcher also runs on hosts without a plugin installation. Resolve paths
// from that host's environment, never from the machine building the bundle.
export function windowsPaseoRoots(
  home = homedir(),
  env = process.env,
  includeProfileRoots = false,
) {
  const roots = new Map();
  function add(candidate) {
    if (!candidate || !path.isAbsolute(candidate)) return;
    const dir = path.normalize(candidate);
    const key = dir.toLowerCase();
    if (!roots.has(key)) roots.set(key, dir);
  }
  add(env.PASEO_INSTALL_DIR?.trim());
  const local = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  if (!path.isAbsolute(local)) return [...roots.values()];
  add(path.join(local, "Paseo"));
  const profile = env.PASEO_HOME?.trim();
  if (profile && path.isAbsolute(profile)) {
    const parent = path.dirname(profile);
    if (includeProfileRoots) {
      add(profile);
      add(parent);
    }
    add(path.join(parent, "Paseo"));
  }

  try {
    for (const entry of readdirSync(local, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const candidate = path.join(local, entry.name, "Paseo");
      try {
        if (lstatSync(candidate, { throwIfNoEntry: false })?.isDirectory()) add(candidate);
      } catch {
        /* Missing or inaccessible installation. */
      }
    }
  } catch {
    /* The explicit root can still be used. */
  }
  return [...roots.values()];
}

export function windowsPaseoBins() {
  return windowsPaseoRoots().map((root) => path.join(root, "npm-global"));
}
