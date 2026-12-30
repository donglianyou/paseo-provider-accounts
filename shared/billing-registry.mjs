// Pure lookup shared with remote hosts. Never use a caller-supplied URL as
// the destination for an account balance check.
export function createBillingResolver(endpoints, profiles) {
  const byOrigin = new Map();
  const get = (name) => name.split(".").reduce((target, key) => target[key], endpoints);
  for (const profile of profiles) {
    const { kind, region, currency, path } = profile;
    if (
      !["zhipu", "minimax", "kimi", "deepseek", "moonshot", "openrouter", "siliconflow"].includes(
        kind,
      )
    )
      throw Error("Unknown balance parser");
    if (kind === "zhipu" ? !["cn", "intl"].includes(region) : !path?.startsWith("/"))
      throw Error("Invalid billing destination");
    if (
      ["openrouter", "moonshot", "siliconflow"].includes(kind) &&
      !["CNY", "USD"].includes(currency)
    )
      throw Error("Missing balance currency");
    const api = new URL(get(profile.api));
    const page = new URL(get(profile.usage));
    const endpoint = new URL(profile.path ?? "/", api);
    if (
      api.protocol !== "https:" ||
      page.protocol !== "https:" ||
      api.origin !== endpoint.origin ||
      api.username ||
      api.password ||
      endpoint.username ||
      endpoint.password ||
      byOrigin.has(api.origin)
    )
      throw Error("Invalid billing profile for " + profile.kind);
    byOrigin.set(api.origin, { ...profile, endpoint: endpoint.href, usageUrl: page.href });
  }
  return (baseUrl, key) => {
    if (!baseUrl || !key) return null;
    let url;
    try {
      url = new URL(baseUrl);
    } catch {
      return null;
    }
    if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
    const profile = byOrigin.get(url.origin);
    if (!profile) return null;
    if (profile.keyPrefix && !key.startsWith(profile.keyPrefix)) return null;
    const path = profile.basePath;
    if (path && url.pathname !== path && !url.pathname.startsWith(path + "/")) return null;
    return profile;
  };
}
