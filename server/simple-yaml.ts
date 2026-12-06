const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function unquoteScalar(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return "";

  if (trimmed.startsWith('"')) {
    // Strip trailing comment after closing double quote if present.
    let end = -1;
    for (let i = 1; i < trimmed.length; i += 1) {
      if (trimmed[i] === "\\") {
        i += 1;
        continue;
      }
      if (trimmed[i] === '"') {
        end = i;
        break;
      }
    }
    if (end !== -1) {
      const literal = trimmed.slice(0, end + 1);
      try {
        return JSON.parse(literal);
      } catch {
        return trimmed.slice(1, end);
      }
    }
  }

  if (trimmed.startsWith("'")) {
    let end = -1;
    for (let i = 1; i < trimmed.length; i += 1) {
      if (trimmed[i] === "'" && trimmed[i + 1] === "'") {
        i += 1;
        continue;
      }
      if (trimmed[i] === "'") {
        end = i;
        break;
      }
    }
    if (end !== -1) {
      return trimmed.slice(1, end).replaceAll("''", "'");
    }
  }

  // Strip unquoted trailing comments (` # ...`).
  const commentIdx = trimmed.search(/\s+#/);
  const bare = (commentIdx >= 0 ? trimmed.slice(0, commentIdx) : trimmed).trim();
  if (!bare) return "";

  // Reject YAML aliases/anchors for safety (equivalent to maxAliasCount: 0).
  if (/^[&*]/.test(bare)) {
    throw new Error("YAML anchors and aliases are not supported.");
  }

  if (bare === "null" || bare === "~") return null;
  if (bare === "true") return true;
  if (bare === "false") return false;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(bare)) {
    const num = Number(bare);
    if (Number.isFinite(num)) return num;
  }
  if ((bare.startsWith("{") && bare.endsWith("}")) || (bare.startsWith("[") && bare.endsWith("]"))) {
    try {
      return JSON.parse(bare);
    } catch {
      return bare;
    }
  }
  return bare;
}

function unquoteKey(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    const parsed = unquoteScalar(trimmed);
    return typeof parsed === "string" ? parsed : trimmed.slice(1, -1);
  }
  return trimmed;
}

function findKeyValueSeparator(line: string): number {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote === '"') {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'" && line[i + 1] === "'") {
        i += 1;
        continue;
      }
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ":" && (i + 1 === line.length || /\s/.test(line[i + 1] ?? ""))) {
      return i;
    }
  }
  return -1;
}

/**
 * Lightweight zero-dependency YAML subset parser for flat/nested config maps
 * (such as `~/.dsh/.credentials.yaml` and `~/.minimax/config.yaml`).
 * Rejects YAML aliases/anchors and prototype-polluting keys.
 */
export function parseSimpleYaml(raw: string): unknown {
  const text = raw.replace(/^\uFEFF/, "").trim();
  if (!text) return null;
  if (text.startsWith("{") || text.startsWith("[")) {
    return JSON.parse(text);
  }

  const root: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  const stack: Array<{ indent: number; obj: Record<string, unknown> }> = [{ indent: -1, obj: root }];

  for (const rawLine of raw.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    const trimmedStart = rawLine.trimStart();
    if (trimmedStart.startsWith("#") || trimmedStart === "---" || trimmedStart === "...") continue;

    const indent = rawLine.length - trimmedStart.length;
    if (rawLine.slice(0, indent).includes("\t")) {
      throw new Error("Tabs are not allowed for YAML indentation.");
    }
    if (trimmedStart.startsWith("- ")) {
      // Ignore sequence lines in unrelated sections without crashing map extraction.
      continue;
    }

    const sep = findKeyValueSeparator(trimmedStart);
    if (sep <= 0) continue;

    const key = unquoteKey(trimmedStart.slice(0, sep));
    if (!key || FORBIDDEN_KEYS.has(key)) continue;
    const rest = trimmedStart.slice(sep + 1).trim();

    while (stack.length > 1 && indent <= stack[stack.length - 1]!.indent) {
      stack.pop();
    }
    const parent = stack[stack.length - 1]!.obj;

    if (!rest || rest.startsWith("#")) {
      const child: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      parent[key] = child;
      stack.push({ indent, obj: child });
    } else {
      parent[key] = unquoteScalar(rest);
    }
  }

  return structuredPlain(root);
}

function structuredPlain(value: unknown): unknown {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(structuredPlain);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    out[k] = structuredPlain(v);
  }
  return out;
}
