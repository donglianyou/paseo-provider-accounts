import { describe, expect, it } from "vitest";
import { parseSimpleYaml } from "./simple-yaml";

describe("parseSimpleYaml", () => {
  it("parses nested MiniMax config.yaml structures with URLs and quoted values", () => {
    const raw = [
      "# MiniMax CLI config",
      "defaultModel: minimax/M3",
      "provider:",
      "  minimax:",
      "    options:",
      "      baseURL: https://api.minimaxi.com/anthropic # cn endpoint",
      '      apiKey: "sk-cp-test:123"',
    ].join("\n");
    expect(parseSimpleYaml(raw)).toEqual({
      defaultModel: "minimax/M3",
      provider: {
        minimax: {
          options: {
            baseURL: "https://api.minimaxi.com/anthropic",
            apiKey: "sk-cp-test:123",
          },
        },
      },
    });
  });

  it("parses DeepSeek .credentials.yaml and empty JSON objects", () => {
    expect(parseSimpleYaml("{}")).toEqual({});
    expect(
      parseSimpleYaml("version: 1\nrefs:\n  DEEPSEEK_API_KEY: 'sk-saved''key'\n"),
    ).toEqual({
      version: 1,
      refs: {
        DEEPSEEK_API_KEY: "sk-saved'key",
      },
    });
  });

  it("rejects YAML anchors and aliases and strips prototype-polluting keys", () => {
    expect(() => parseSimpleYaml("a: &x foo\nb: *x\n")).toThrow(/anchors and aliases/i);
    const parsed = parseSimpleYaml("__proto__: polluted\nversion: 1\n") as Record<string, unknown>;
    expect(parsed.version).toBe(1);
    expect(Object.prototype.hasOwnProperty.call(parsed, "__proto__")).toBe(false);
  });
});
