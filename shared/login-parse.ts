const ANSI_PATTERN = /\u001B\[[0-?]*[ -/]*[@-~]/g;
const AUTH_URL_PATTERN = /https:\/\/[^\s"'<>)\]]+/gi;
const PREFERRED_AUTH_HOST_PATTERN =
  /openai\.com|chatgpt\.com|anthropic\.com|claude\.ai|google\.com|googleapis\.com|trae\.cn|trae\.ai|marscode|qoder\.com(?:\.cn)?|qoder\.cn|aliyun|workbuddy\.cn|codebuddy\.cn|qq\.com|weixin|kimi\.com|moonshot\.cn|bigmodel\.cn|z\.ai|minimax\.cn|minimax\.io|minimaxi\.com/i;
const DEVICE_CODE_CONTEXT_PATTERN =
  /(?:user_code=|code|enter|one-time)[^\nA-Z0-9]{0,24}([A-Z0-9]{4,5}-[A-Z0-9]{4,5})\b/i;
const DEVICE_CODE_STANDALONE_PATTERN = /\b([A-Z0-9]{4}-[A-Z0-9]{5})\b/;
const AUTH_CODE_PROMPT_PATTERN =
  /paste\s+(?:the\s+)?(?:authorization\s+code|auth\s+code|code|callback\s+url)|paste\s+code\s+here|authorization\s+code[\s\S]{0,80}press\s+enter|enter\s+(?:the\s+)?(?:authorization\s+code|auth\s+code|verification\s+code)|\u7c98\u8d34\u6388\u6743\u7801|\u8f93\u5165\u6388\u6743\u7801|\u7c98\u8d34\u56de\u8c03/i;
const AUTH_CODE_REDIRECT_URI_PATTERN =
  /(?:^|\/\/)(?:antigravity\.google\/oauth-callback|platform\.claude\.com\/oauth\/code\/callback|console\.anthropic\.com\/oauth\/code\/callback)|^urn:ietf:wg:oauth:2\.0:oob$/i;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "");
}

export function extractAuthUrl(text: string): string | null {
  const clean = stripAnsi(text);
  const matches = clean.match(AUTH_URL_PATTERN);
  if (!matches) return null;
  for (const raw of matches) {
    const trimmed = raw.replace(/[.,;:!?]+$/, "");
    if (PREFERRED_AUTH_HOST_PATTERN.test(trimmed)) {
      return trimmed;
    }
  }
  return matches[0]?.replace(/[.,;:!?]+$/, "") ?? null;
}

export function extractDeviceCode(text: string): string | null {
  const clean = stripAnsi(text);
  const ctxMatch = clean.match(DEVICE_CODE_CONTEXT_PATTERN);
  if (ctxMatch?.[1]) return ctxMatch[1].toUpperCase();
  const standalone = clean.match(DEVICE_CODE_STANDALONE_PATTERN);
  if (standalone?.[1]) return standalone[1].toUpperCase();
  return null;
}

export function detectAwaitingAuthCode(
  outputTail: string,
  authUrl: string | null,
  deviceCode: string | null,
): boolean {
  if (deviceCode && deviceCode.trim()) return false;
  const clean = stripAnsi(outputTail);
  if (AUTH_CODE_PROMPT_PATTERN.test(clean)) return true;
  if (authUrl && authUrl.trim()) {
    try {
      const parsed = new URL(authUrl);
      const redirectUri = parsed.searchParams.get("redirect_uri");
      if (redirectUri && AUTH_CODE_REDIRECT_URI_PATTERN.test(redirectUri)) {
        return true;
      }
    } catch {
      // Ignore malformed URLs.
    }
  }
  return false;
}

export function normalizeSubmittedAuthCode(raw: string): string {
  return raw.replace(/[\r\n]+/g, "").trim();
}
