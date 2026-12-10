import crypto from 'crypto';
import { Request } from 'express';
import { decryptSecret } from './crypto.ts';
import { dbQuery, dbQueryOne } from './db.ts';

export type GitHubIntegrationMode = 'github_app' | 'oauth_app' | 'unconfigured';

export interface GitHubConfigSummary {
  mode: GitHubIntegrationMode;
  configured: boolean;
  appId: string;
  appSlug: string;
  clientId: string;
  hasClientSecret: boolean;
  hasPrivateKey: boolean;
  hasWebhookSecret: boolean;
  homepageUrl: string;
  callbackUrl: string;
  setupUrl: string;
  webhookUrl: string;
  missingVars: string[];
}

const installationTokenCache = new Map<string, { token: string; expiresAtMs: number }>();

function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

export function getAppBaseUrl(req?: Request): string {
  const configured = process.env.APP_URL?.trim();
  if (configured) {
    return configured.replace(/\/$/, '');
  }
  if (req) {
    const proto =
      String(req.headers['x-forwarded-proto'] || '')
        .split(',')[0]
        .trim() || (req.secure ? 'https' : 'http');
    const host =
      String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim() ||
      `localhost:${process.env.PORT || 3000}`;
    return `${proto}://${host}`;
  }
  return `http://localhost:${process.env.PORT || 3000}`;
}

export function getGitHubConfig(req?: Request): GitHubConfigSummary {
  const appId = process.env.GITHUB_APP_ID?.trim() || '';
  const appSlug = process.env.GITHUB_APP_SLUG?.trim() || '';
  const clientId = process.env.GITHUB_CLIENT_ID?.trim() || '';
  const clientSecret = process.env.GITHUB_CLIENT_SECRET?.trim() || '';
  const privateKey = process.env.GITHUB_PRIVATE_KEY?.trim() || '';
  const webhookSecret = process.env.GITHUB_WEBHOOK_SECRET?.trim() || '';
  const baseUrl = getAppBaseUrl(req);
  const homepageUrl = baseUrl;
  const callbackUrl = (process.env.GITHUB_CALLBACK_URL?.trim() || `${baseUrl}/api/github/callback`).replace(
    /\/$/,
    ''
  );
  const setupUrl = `${baseUrl}/api/github/setup`;
  const webhookUrl = `${baseUrl}/api/github/webhook`;

  const hasAppCreds = Boolean(appId && appSlug && clientId && clientSecret && privateKey);
  const hasOAuthCreds = Boolean(clientId && clientSecret);

  const missingVars: string[] = [];
  if (!appId) missingVars.push('GITHUB_APP_ID');
  if (!appSlug) missingVars.push('GITHUB_APP_SLUG');
  if (!clientId) missingVars.push('GITHUB_CLIENT_ID');
  if (!clientSecret) missingVars.push('GITHUB_CLIENT_SECRET');
  if (!privateKey) missingVars.push('GITHUB_PRIVATE_KEY');
  if (!webhookSecret) missingVars.push('GITHUB_WEBHOOK_SECRET');

  const mode: GitHubIntegrationMode = hasAppCreds
    ? 'github_app'
    : hasOAuthCreds
    ? 'oauth_app'
    : 'unconfigured';

  return {
    mode,
    configured: mode !== 'unconfigured',
    appId,
    appSlug,
    clientId,
    hasClientSecret: Boolean(clientSecret),
    hasPrivateKey: Boolean(privateKey),
    hasWebhookSecret: Boolean(webhookSecret),
    homepageUrl,
    callbackUrl,
    setupUrl,
    webhookUrl,
    missingVars,
  };
}

export function normalizePrivateKey(raw: string): string {
  return raw.replace(/\\n/g, '\n').trim();
}

export function createGitHubAppJwt(): string {
  const appId = process.env.GITHUB_APP_ID?.trim();
  const rawKey = process.env.GITHUB_PRIVATE_KEY?.trim();
  if (!appId || !rawKey) {
    throw new Error('GitHub App ID or private key is not configured.');
  }

  const now = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64UrlEncode(
    JSON.stringify({
      iat: now - 60,
      exp: now + 9 * 60,
      iss: appId,
    })
  );
  const signingInput = `${header}.${payload}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = signer.sign(normalizePrivateKey(rawKey));
  return `${signingInput}.${base64UrlEncode(signature)}`;
}

export async function mintInstallationAccessToken(installationId: string): Promise<string> {
  const cached = installationTokenCache.get(installationId);
  if (cached && cached.expiresAtMs - Date.now() > 5 * 60 * 1000) {
    return cached.token;
  }

  const jwt = createGitHubAppJwt();
  const res = await fetch(
    `https://api.github.com/app/installations/${encodeURIComponent(installationId)}/access_tokens`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'WaqasCloud/1.0',
      },
    }
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`GitHub installation token error (${res.status}): ${errText.slice(0, 160)}`);
  }
  const data = (await res.json()) as { token?: string; expires_at?: string };
  if (!data.token) {
    throw new Error('GitHub did not return an installation access token.');
  }
  const expiresAtMs = data.expires_at
    ? new Date(data.expires_at).getTime()
    : Date.now() + 55 * 60 * 1000;
  installationTokenCache.set(installationId, { token: data.token, expiresAtMs });
  return data.token;
}

export function clearCachedInstallationToken(installationId?: string) {
  if (installationId) {
    installationTokenCache.delete(installationId);
  } else {
    installationTokenCache.clear();
  }
}

export async function fetchGitHubInstallationById(installationId: string): Promise<{
  id: number;
  account: { id: number; login: string; type: string; avatar_url?: string };
  repository_selection: string;
  permissions: Record<string, string>;
  suspended_at: string | null;
}> {
  const jwt = createGitHubAppJwt();
  const res = await fetch(
    `https://api.github.com/app/installations/${encodeURIComponent(installationId)}`,
    {
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'WaqasCloud/1.0',
      },
    }
  );
  if (!res.ok) {
    throw new Error(`Unable to verify GitHub App installation ${installationId} (${res.status}).`);
  }
  return (await res.json()) as any;
}

export async function fetchUserAccessibleInstallations(userAccessToken: string): Promise<
  Array<{
    id: number;
    account: { id: number; login: string; type: string; avatar_url?: string };
    repository_selection: string;
    permissions: Record<string, string>;
    suspended_at: string | null;
  }>
> {
  const res = await fetch('https://api.github.com/user/installations?per_page=100', {
    headers: {
      Authorization: `Bearer ${userAccessToken}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'WaqasCloud/1.0',
    },
  });
  if (!res.ok) {
    return [];
  }
  const json = (await res.json()) as { installations?: Array<any> };
  return Array.isArray(json.installations) ? json.installations : [];
}

export async function getCloneTokenForUserRepo(
  userId: string,
  repoFullName: string
): Promise<string | null> {
  const owner = repoFullName.split('/')[0]?.toLowerCase() || '';
  const cfg = getGitHubConfig();

  if (cfg.mode === 'github_app') {
    const installations = await dbQuery<{ installation_id: string; account_login: string }>(
      "SELECT installation_id, account_login FROM github_installations WHERE user_id = $1 AND status = 'active'",
      [userId]
    );
    const preferred = installations.find((i) => i.account_login.toLowerCase() === owner) || installations[0];
    if (preferred) {
      try {
        return await mintInstallationAccessToken(preferred.installation_id);
      } catch {
        // Fall through to user OAuth token if installation token unavailable
      }
    }
  }

  const conn = await dbQueryOne<{ access_token_encrypted: string }>(
    'SELECT access_token_encrypted FROM github_connections WHERE user_id = $1',
    [userId]
  );
  if (!conn?.access_token_encrypted) return null;
  try {
    return decryptSecret(conn.access_token_encrypted);
  } catch {
    return null;
  }
}

export async function inspectRepositoryStack(
  token: string,
  owner: string,
  repo: string,
  branch: string
): Promise<{
  detectedFramework: string;
  runtimeType: 'nodejs' | 'react' | 'nextjs' | 'python' | 'static' | 'dockerfile';
  hasDockerfile: boolean;
  hasPackageJson: boolean;
  hasRequirementsTxt: boolean;
  suggestedBuildCommand: string;
  suggestedStartCommand: string;
  suggestedPort: number;
}> {
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'WaqasCloud/1.0',
  };

  let files: string[] = [];
  try {
    const rootRes = await fetch(
      `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents?ref=${encodeURIComponent(branch)}`,
      { headers }
    );
    if (rootRes.ok) {
      const items = (await rootRes.json()) as Array<{ name?: string; type?: string }>;
      if (Array.isArray(items)) {
        files = items.map((i) => String(i.name || ''));
      }
    }
  } catch {
    // ignore inspection failures
  }

  const lowerFiles = new Set(files.map((f) => f.toLowerCase()));
  const hasDockerfile = lowerFiles.has('dockerfile');
  const hasPackageJson = lowerFiles.has('package.json');
  const hasRequirementsTxt = lowerFiles.has('requirements.txt') || lowerFiles.has('pyproject.toml');
  const hasIndexHtml = lowerFiles.has('index.html');

  let runtimeType: 'nodejs' | 'react' | 'nextjs' | 'python' | 'static' | 'dockerfile' = 'nodejs';
  let detectedFramework = 'Node.js';
  let suggestedBuildCommand = '';
  let suggestedStartCommand = '';
  let suggestedPort = 3000;

  if (hasPackageJson) {
    try {
      const pkgRes = await fetch(
        `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/package.json?ref=${encodeURIComponent(branch)}`,
        { headers }
      );
      if (pkgRes.ok) {
        const pkgFile = (await pkgRes.json()) as { content?: string; encoding?: string };
        const raw =
          pkgFile.content && pkgFile.encoding === 'base64'
            ? Buffer.from(pkgFile.content, 'base64').toString('utf8')
            : '';
        const pkg = raw ? JSON.parse(raw) : {};
        const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
        const scripts = pkg.scripts || {};

        if (deps.next) {
          runtimeType = 'nextjs';
          detectedFramework = 'Next.js';
          suggestedBuildCommand = scripts.build ? 'npm run build' : 'npx next build';
          suggestedStartCommand = scripts.start ? 'npm start' : 'npx next start';
          suggestedPort = 3000;
        } else if (deps.vite || deps['react-scripts'] || deps.react) {
          if (deps.express || deps.fastify || deps.koa || scripts.start?.includes('server') || scripts.start?.includes('tsx')) {
            runtimeType = 'nodejs';
            detectedFramework = 'Full-Stack Node.js + React';
            suggestedBuildCommand = scripts.build ? 'npm run build' : '';
            suggestedStartCommand = scripts.start ? 'npm start' : 'node server.js';
            suggestedPort = 3000;
          } else {
            runtimeType = 'react';
            detectedFramework = deps.vite ? 'React (Vite)' : 'React';
            suggestedBuildCommand = scripts.build ? 'npm run build' : 'npx vite build';
            suggestedStartCommand = '';
            suggestedPort = 80;
          }
        } else {
          runtimeType = 'nodejs';
          detectedFramework = 'Node.js';
          suggestedBuildCommand = scripts.build ? 'npm run build' : '';
          suggestedStartCommand = scripts.start ? 'npm start' : 'node index.js';
          suggestedPort = 3000;
        }
      }
    } catch {
      // keep defaults
    }
  } else if (hasDockerfile) {
    runtimeType = 'dockerfile';
    detectedFramework = 'Dockerfile';
    suggestedPort = 3000;
  } else if (hasRequirementsTxt) {
    runtimeType = 'python';
    detectedFramework = 'Python';
    suggestedBuildCommand = 'pip install -r requirements.txt';
    suggestedStartCommand = 'python app.py';
    suggestedPort = 8000;
  } else if (hasIndexHtml) {
    runtimeType = 'static';
    detectedFramework = 'Static Website';
    suggestedPort = 80;
  }

  return {
    detectedFramework,
    runtimeType,
    hasDockerfile,
    hasPackageJson,
    hasRequirementsTxt,
    suggestedBuildCommand,
    suggestedStartCommand,
    suggestedPort,
  };
}
