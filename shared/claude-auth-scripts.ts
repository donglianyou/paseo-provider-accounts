const CLAUDE_AUTH_PATHS = String.raw`
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const crypto = require('node:crypto');
const home = os.homedir();
const rawDir = String(payload.configDir || '').trim();
const expanded = rawDir === '~' ? home : /^~[\\/]/.test(rawDir) ? path.join(home, rawDir.slice(2)) : rawDir;
const dir = path.resolve(expanded || path.join(home, '.claude'));
const settingsPath = path.join(dir, 'settings.json');
const credentialsPath = path.join(dir, '.credentials.json');
const suffix = crypto.createHash('sha256').update(dir).digest('hex').slice(0, 8);
const service = 'Claude Code-credentials';
const services = [service + '-' + suffix];
if (dir === path.join(home, '.claude')) services.push(service);
const security = (args) => require('node:child_process').execFileSync('/usr/bin/security', args, {
  timeout: 2000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
});
const readSettings = () => {
  let raw;
  try { raw = fs.readFileSync(settingsPath, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
  const value = JSON.parse(raw);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid Claude settings.');
  return value;
};
const parseCredentials = (raw) => {
  if (Buffer.byteLength(raw) > 65536) return null;
  const value = JSON.parse(raw);
  const token = value?.claudeAiOauth?.accessToken;
  return typeof token === 'string' && token.trim() && !token.includes(String.fromCharCode(0))
    ? { kind: 'credentials', credentialsJson: JSON.stringify(value), accessToken: token.trim() } : null;
};
`;

export const CLAUDE_AUTH_EXPORT_SCRIPT = CLAUDE_AUTH_PATHS + String.raw`
const envAuth = (env) => {
  const token = typeof env?.CLAUDE_CODE_OAUTH_TOKEN === 'string' && env.CLAUDE_CODE_OAUTH_TOKEN.trim();
  if (token) return { kind: 'oauth-token', token };
  const apiKey = typeof env?.ANTHROPIC_API_KEY === 'string' && env.ANTHROPIC_API_KEY.trim();
  if (apiKey && !env.ANTHROPIC_BASE_URL) return { kind: 'api-key', apiKey };
  return null;
};
let settingsEnv;
try { settingsEnv = readSettings().env; } catch {}
const configured = envAuth(payload.env) || envAuth(settingsEnv) || (payload.builtin && envAuth(process.env));
if (configured) return configured;
if (process.platform === 'darwin') {
  for (const name of services) {
    try {
      const auth = parseCredentials(security(['find-generic-password', '-s', name, '-w']));
      if (auth) return auth;
    } catch {}
  }
}
try {
  const auth = parseCredentials(fs.readFileSync(credentialsPath, 'utf8'));
  if (auth) return auth;
} catch {}
throw new Error('No portable Claude sign-in was found on the source host.');
`;

export const CLAUDE_AUTH_HYDRATE_SCRIPT = CLAUDE_AUTH_PATHS + String.raw`
const auth = payload.auth;
const credentials = auth.kind === 'credentials' ? parseCredentials(auth.credentialsJson) : null;
if (auth.kind === 'credentials' && !credentials) throw new Error('Invalid Claude OAuth credentials.');
const settings = readSettings();
const env = { ...settings.env };
for (const key of [
  'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL', 'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
]) delete env[key];
delete settings.apiKeyHelper;
settings.env = env;
if (auth.kind === 'api-key') env.ANTHROPIC_API_KEY = auth.apiKey;
if (auth.kind === 'oauth-token') env.CLAUDE_CODE_OAUTH_TOKEN = auth.token;
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
const write = (file, value) => {
  const tmp = file + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
  try {
    fs.writeFileSync(tmp, value + '\n', { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
};
if (credentials) write(credentialsPath, credentials.credentialsJson);
else fs.rmSync(credentialsPath, { force: true });
if (process.platform === 'darwin') {
  for (const name of services) {
    try { security(['delete-generic-password', '-s', name]); } catch {}
  }
}
write(settingsPath, JSON.stringify(settings, null, 2));
return { ok: true };
`;
