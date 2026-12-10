import crypto from 'crypto';
import { Request, Response, Router } from 'express';
import { z } from 'zod';
import { decryptSecret, encryptSecret, generateId, generateOpaqueToken, hashToken } from '../crypto.ts';
import { dbExecute, dbQuery, dbQueryOne } from '../db.ts';
import {
  clearCachedInstallationToken,
  fetchGitHubInstallationById,
  fetchUserAccessibleInstallations,
  getCloneTokenForUserRepo,
  getGitHubConfig,
  inspectRepositoryStack,
  mintInstallationAccessToken,
} from '../githubApp.ts';
import { AuthRequest, extractSessionToken, recordAuditLog, requireAuth, requireWriteRole } from '../middleware.ts';
import { enqueueDeployment } from '../queue.ts';

const router = Router();

function sanitizeReturnTo(raw: unknown): string {
  if (typeof raw !== 'string') return '/?github=connected';
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) {
    return '/?github=connected';
  }
  return trimmed;
}

function renderCallbackPage(opts: {
  ok: boolean;
  title: string;
  message: string;
  username?: string;
  redirectPath: string;
}) {
  const safeMsg = JSON.stringify(opts.message);
  const safeUsername = JSON.stringify(opts.username || '');
  const safeRedirect = JSON.stringify(opts.redirectPath);
  const payload = opts.ok
    ? `{ type: 'OAUTH_AUTH_SUCCESS', provider: 'github', username: ${safeUsername} }`
    : `{ type: 'OAUTH_AUTH_ERROR', provider: 'github', error: ${safeMsg} }`;

  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${opts.title} — WAQAS CLOUD</title>
  </head>
  <body style="font-family:system-ui,-apple-system,sans-serif;background:#0B0F17;color:#F8FAFC;padding:32px;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;">
    <div style="max-width:440px;width:100%;background:#111622;border:1px solid #1E293B;border-radius:12px;padding:24px;">
      <h3 style="margin:0 0 8px 0;font-size:16px;">${opts.title}</h3>
      <p style="margin:0 0 16px 0;font-size:13px;color:#94A3B8;line-height:1.5;">${opts.message}</p>
      <a href=${safeRedirect} style="display:inline-block;padding:8px 14px;background:#7C3AED;color:#fff;text-decoration:none;border-radius:8px;font-size:13px;font-weight:600;">Return to WAQAS CLOUD</a>
    </div>
    <script>
      (function () {
        var msg = ${payload};
        if (window.opener && !window.opener.closed) {
          try {
            window.opener.postMessage(msg, '*');
          } catch (e) {}
          ${opts.ok ? 'setTimeout(function(){ window.close(); }, 350);' : ''}
        } else {
          setTimeout(function() {
            window.location.replace(${safeRedirect});
          }, ${opts.ok ? 400 : 1800});
        }
      })();
    </script>
  </body>
</html>`;
}

async function upsertUserInstallation(
  userId: string,
  inst: {
    id: number | string;
    account: { id: number | string; login: string; type: string; avatar_url?: string };
    repository_selection?: string;
    permissions?: Record<string, string>;
    suspended_at?: string | null;
  }
) {
  const status = inst.suspended_at ? 'suspended' : 'active';
  await dbExecute(
    `INSERT INTO github_installations (
      id, user_id, installation_id, account_id, account_login, account_type,
      account_avatar_url, repository_selection, permissions_json, status, suspended_at, updated_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW())
    ON CONFLICT (user_id, installation_id) DO UPDATE SET
      account_id = EXCLUDED.account_id,
      account_login = EXCLUDED.account_login,
      account_type = EXCLUDED.account_type,
      account_avatar_url = EXCLUDED.account_avatar_url,
      repository_selection = EXCLUDED.repository_selection,
      permissions_json = EXCLUDED.permissions_json,
      status = EXCLUDED.status,
      suspended_at = EXCLUDED.suspended_at,
      updated_at = NOW()`,
    [
      generateId('ghi'),
      userId,
      String(inst.id),
      String(inst.account.id),
      inst.account.login,
      inst.account.type || 'User',
      inst.account.avatar_url || null,
      inst.repository_selection || 'selected',
      JSON.stringify(inst.permissions || {}),
      status,
      inst.suspended_at || null,
    ]
  );
}

async function getAuthorizedUserToken(userId: string): Promise<string | null> {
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

router.get('/status', requireAuth, async (req: AuthRequest, res) => {
  try {
    const cfg = getGitHubConfig(req);
    const [conn, installations] = await Promise.all([
      dbQueryOne<{
        github_user_id: string;
        github_username: string;
        avatar_url: string | null;
        scopes: string | null;
        connected_at: string;
      }>(
        'SELECT github_user_id, github_username, avatar_url, scopes, connected_at FROM github_connections WHERE user_id = $1',
        [req.user!.id]
      ),
      dbQuery<{
        installation_id: string;
        account_id: string;
        account_login: string;
        account_type: string;
        account_avatar_url: string | null;
        repository_selection: string;
        status: string;
        suspended_at: string | null;
        updated_at: string;
      }>(
        'SELECT installation_id, account_id, account_login, account_type, account_avatar_url, repository_selection, status, suspended_at, updated_at FROM github_installations WHERE user_id = $1 ORDER BY updated_at DESC',
        [req.user!.id]
      ),
    ]);

    const isSuperAdmin = req.user!.role === 'super_admin';

    res.json({
      mode: cfg.mode,
      configured: cfg.configured,
      oauthConfigured: cfg.configured,
      appSlug: cfg.appSlug || null,
      homepageUrl: cfg.homepageUrl,
      callbackUrl: cfg.callbackUrl,
      setupUrl: cfg.setupUrl,
      webhookUrl: cfg.webhookUrl,
      missingVars: isSuperAdmin ? cfg.missingVars : [],
      connected: Boolean(conn),
      connection: conn || null,
      installations,
    });
  } catch (err) {
    console.error('GitHub status error:', err);
    res.status(500).json({ error: 'Failed to load GitHub integration status.' });
  }
});

router.get('/auth/url', requireAuth, async (req: AuthRequest, res) => {
  const cfg = getGitHubConfig(req);
  if (!cfg.configured) {
    return res.status(503).json({
      error: 'GitHub App integration has not been configured by the platform administrator yet.',
      mode: cfg.mode,
      callbackUrl: cfg.callbackUrl,
      webhookUrl: cfg.webhookUrl,
      missingVars: req.user!.role === 'super_admin' ? cfg.missingVars : [],
    });
  }

  try {
    await dbExecute('DELETE FROM oauth_states WHERE expires_at <= $1', [new Date().toISOString()]);
    const state = generateOpaqueToken(24);
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    const returnTo = sanitizeReturnTo(req.query.returnTo);

    await dbExecute(
      `INSERT INTO oauth_states (state, user_id, provider, return_to, expires_at)
       VALUES ($1, $2, 'github', $3, $4)`,
      [state, req.user!.id, returnTo, expiresAt]
    );

    const requestedAction = req.query.action === 'oauth' ? 'oauth' : 'install';
    let url = '';

    if (cfg.mode === 'github_app' && requestedAction === 'install') {
      url = `https://github.com/apps/${encodeURIComponent(cfg.appSlug)}/installations/new?state=${encodeURIComponent(state)}`;
    } else {
      const params = new URLSearchParams({
        client_id: cfg.clientId,
        redirect_uri: cfg.callbackUrl,
        state,
      });
      if (cfg.mode === 'oauth_app') {
        params.set('scope', 'repo read:user user:email');
      }
      url = `https://github.com/login/oauth/authorize?${params.toString()}`;
    }

    res.json({
      url,
      mode: cfg.mode,
      callbackUrl: cfg.callbackUrl,
      stateExpiresAt: expiresAt,
    });
  } catch (err) {
    console.error('GitHub auth URL error:', err);
    res.status(500).json({ error: 'Failed to initiate GitHub authorization.' });
  }
});

async function handleGithubCallback(req: Request, res: Response) {
  const ghError = typeof req.query.error === 'string' ? req.query.error : '';
  const ghErrorDesc = typeof req.query.error_description === 'string' ? req.query.error_description : '';
  const code = typeof req.query.code === 'string' ? req.query.code : '';
  const state = typeof req.query.state === 'string' ? req.query.state : '';
  const installationIdParam =
    typeof req.query.installation_id === 'string' ? req.query.installation_id.trim() : '';

  if (ghError) {
    if (state) {
      await dbExecute('DELETE FROM oauth_states WHERE state = $1', [state]).catch(() => undefined);
    }
    return res.status(400).send(
      renderCallbackPage({
        ok: false,
        title: 'GitHub Authorization Cancelled',
        message: ghErrorDesc || `GitHub returned: ${ghError}`,
        redirectPath: '/?github=failed',
      })
    );
  }

  if (!state) {
    return res.status(400).send(
      renderCallbackPage({
        ok: false,
        title: 'GitHub Connection Failed',
        message: 'Missing authorization state parameter. Please close this window and retry.',
        redirectPath: '/?github=failed',
      })
    );
  }

  try {
    const entry = await dbQueryOne<{
      state: string;
      user_id: string;
      return_to: string | null;
      expires_at: string | Date;
    }>(
      "SELECT state, user_id, return_to, expires_at FROM oauth_states WHERE state = $1 AND provider = 'github'",
      [state]
    );

    await dbExecute('DELETE FROM oauth_states WHERE state = $1', [state]);

    if (!entry || new Date(entry.expires_at).getTime() <= Date.now()) {
      return res.status(400).send(
        renderCallbackPage({
          ok: false,
          title: 'GitHub Authorization Expired',
          message: 'Invalid or expired authorization state. Please close this window and retry.',
          redirectPath: '/?github=failed',
        })
      );
    }

    const cfg = getGitHubConfig(req);
    if (!cfg.configured) {
      return res.status(503).send(
        renderCallbackPage({
          ok: false,
          title: 'GitHub App Not Configured',
          message: 'Platform GitHub App credentials are missing on the server.',
          redirectPath: '/?github=failed',
        })
      );
    }

    let ghUsername = '';

    if (code) {
      const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          client_id: cfg.clientId,
          client_secret: process.env.GITHUB_CLIENT_SECRET!.trim(),
          code,
          redirect_uri: cfg.callbackUrl,
        }),
      });

      const tokenJson = (await tokenRes.json()) as {
        access_token?: string;
        scope?: string;
        error?: string;
        error_description?: string;
      };
      if (!tokenRes.ok || !tokenJson.access_token) {
        throw new Error(tokenJson.error_description || tokenJson.error || 'GitHub did not return an access token.');
      }

      const userRes = await fetch('https://api.github.com/user', {
        headers: {
          Authorization: `Bearer ${tokenJson.access_token}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'WaqasCloud/1.0',
        },
      });
      if (!userRes.ok) {
        throw new Error(`GitHub user profile request failed (${userRes.status}).`);
      }
      const ghUser = (await userRes.json()) as { id?: number; login?: string; avatar_url?: string };
      if (!ghUser.id || !ghUser.login) {
        throw new Error('GitHub user profile payload was incomplete.');
      }
      ghUsername = ghUser.login;

      const encryptedToken = encryptSecret(tokenJson.access_token);
      await dbExecute(
        `INSERT INTO github_connections (id, user_id, github_user_id, github_username, avatar_url, access_token_encrypted, scopes)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (user_id) DO UPDATE SET
           github_user_id = EXCLUDED.github_user_id,
           github_username = EXCLUDED.github_username,
           avatar_url = EXCLUDED.avatar_url,
           access_token_encrypted = EXCLUDED.access_token_encrypted,
           scopes = EXCLUDED.scopes,
           connected_at = NOW()`,
        [
          generateId('ghc'),
          entry.user_id,
          String(ghUser.id),
          ghUser.login,
          ghUser.avatar_url || null,
          encryptedToken,
          tokenJson.scope || (cfg.mode === 'github_app' ? 'github_app' : 'repo'),
        ]
      );

      if (cfg.mode === 'github_app') {
        const userInstalls = await fetchUserAccessibleInstallations(tokenJson.access_token);
        for (const inst of userInstalls) {
          await upsertUserInstallation(entry.user_id, inst);
        }
      }
    }

    if (cfg.mode === 'github_app' && installationIdParam) {
      const verifiedInst = await fetchGitHubInstallationById(installationIdParam);
      await upsertUserInstallation(entry.user_id, verifiedInst);
      clearCachedInstallationToken(installationIdParam);

      if (!ghUsername) {
        const existingConn = await dbQueryOne<{ github_username: string }>(
          'SELECT github_username FROM github_connections WHERE user_id = $1',
          [entry.user_id]
        );
        if (existingConn?.github_username) {
          ghUsername = existingConn.github_username;
        } else {
          ghUsername = verifiedInst.account.login;
          // Create connection record backed by installation even if GitHub didn't pass an OAuth user code
          await dbExecute(
            `INSERT INTO github_connections (id, user_id, github_user_id, github_username, avatar_url, access_token_encrypted, scopes)
             VALUES ($1, $2, $3, $4, $5, $6, 'github_app_installation')
             ON CONFLICT (user_id) DO NOTHING`,
            [
              generateId('ghc'),
              entry.user_id,
              String(verifiedInst.account.id),
              verifiedInst.account.login,
              verifiedInst.account.avatar_url || null,
              encryptSecret('installation-only'),
            ]
          );
        }
      }
    }

    if (!code && !installationIdParam) {
      throw new Error('Missing authorization code or installation_id from GitHub.');
    }

    await recordAuditLog({
      userId: entry.user_id,
      userEmail: ghUsername || 'github',
      action: 'github.connected',
      resourceType: 'github_connection',
      details: {
        githubUsername: ghUsername,
        installationId: installationIdParam || null,
        mode: cfg.mode,
      },
    });

    return res.send(
      renderCallbackPage({
        ok: true,
        title: 'GitHub Connected',
        message: `Connected${ghUsername ? ` as @${ghUsername}` : ''}. Returning to WAQAS CLOUD...`,
        username: ghUsername,
        redirectPath: sanitizeReturnTo(entry.return_to),
      })
    );
  } catch (err: any) {
    console.error('GitHub callback error:', err?.message || err);
    return res.status(500).send(
      renderCallbackPage({
        ok: false,
        title: 'GitHub Connection Error',
        message: err?.message || 'Could not complete GitHub authorization. Please close this window and retry.',
        redirectPath: '/?github=failed',
      })
    );
  }
}

router.get(['/callback', '/callback/'], handleGithubCallback);

async function handleGithubSetup(req: Request, res: Response) {
  const code = typeof req.query.code === 'string' ? req.query.code : '';
  const state = typeof req.query.state === 'string' ? req.query.state : '';
  const installationId =
    typeof req.query.installation_id === 'string' ? req.query.installation_id.trim() : '';
  const setupAction =
    typeof req.query.setup_action === 'string' ? req.query.setup_action.trim() : 'install';

  // If GitHub included OAuth code + state, process via the full OAuth state-verified callback
  if (code && state) {
    return handleGithubCallback(req, res);
  }

  const cfg = getGitHubConfig(req);
  const sessionToken = extractSessionToken(req);

  if (sessionToken && installationId && cfg.mode === 'github_app') {
    try {
      const session = await dbQueryOne<{ user_id: string; email: string; expires_at: string | Date }>(
        `SELECT s.user_id, u.email, s.expires_at
         FROM sessions s
         JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = $1 AND u.status = 'active'`,
        [hashToken(sessionToken)]
      );

      if (session && new Date(session.expires_at).getTime() > Date.now()) {
        const verifiedInst = await fetchGitHubInstallationById(installationId);
        await upsertUserInstallation(session.user_id, verifiedInst);
        clearCachedInstallationToken(installationId);

        await recordAuditLog({
          userId: session.user_id,
          userEmail: session.email,
          action: 'github.installation_updated',
          resourceType: 'github_installation',
          resourceId: installationId,
          details: { setupAction, accountLogin: verifiedInst.account.login },
        });

        return res.send(
          renderCallbackPage({
            ok: true,
            title: 'GitHub App Installation Updated',
            message: `Repository permissions updated for ${verifiedInst.account.login}. Returning to WAQAS CLOUD...`,
            username: verifiedInst.account.login,
            redirectPath: '/?github=connected',
          })
        );
      }
    } catch (err: any) {
      console.error('GitHub setup sync error:', err?.message || err);
    }
  }

  return res.send(
    renderCallbackPage({
      ok: true,
      title: 'GitHub App Setup Complete',
      message: `GitHub setup (${setupAction}) completed. Returning to WAQAS CLOUD...`,
      redirectPath: '/?github=connected',
    })
  );
}

router.get(['/setup', '/setup/'], handleGithubSetup);

router.post('/refresh', requireAuth, async (req: AuthRequest, res) => {
  try {
    const cfg = getGitHubConfig(req);
    const userToken = await getAuthorizedUserToken(req.user!.id);

    if (cfg.mode === 'github_app') {
      if (userToken && userToken !== 'installation-only') {
        const accessible = await fetchUserAccessibleInstallations(userToken);
        const accessibleIds = new Set(accessible.map((i) => String(i.id)));
        for (const inst of accessible) {
          await upsertUserInstallation(req.user!.id, inst);
          clearCachedInstallationToken(String(inst.id));
        }

        const existing = await dbQuery<{ installation_id: string }>(
          'SELECT installation_id FROM github_installations WHERE user_id = $1',
          [req.user!.id]
        );
        for (const row of existing) {
          if (!accessibleIds.has(row.installation_id)) {
            await dbExecute(
              "UPDATE github_installations SET status = 'removed', updated_at = NOW() WHERE user_id = $1 AND installation_id = $2",
              [req.user!.id, row.installation_id]
            );
            clearCachedInstallationToken(row.installation_id);
          }
        }
      } else {
        const existing = await dbQuery<{ installation_id: string }>(
          'SELECT installation_id FROM github_installations WHERE user_id = $1',
          [req.user!.id]
        );
        for (const row of existing) {
          try {
            const inst = await fetchGitHubInstallationById(row.installation_id);
            await upsertUserInstallation(req.user!.id, inst);
            clearCachedInstallationToken(row.installation_id);
          } catch {
            await dbExecute(
              "UPDATE github_installations SET status = 'removed', updated_at = NOW() WHERE user_id = $1 AND installation_id = $2",
              [req.user!.id, row.installation_id]
            );
          }
        }
      }
    }

    const installations = await dbQuery(
      'SELECT installation_id, account_id, account_login, account_type, account_avatar_url, repository_selection, status, suspended_at, updated_at FROM github_installations WHERE user_id = $1 ORDER BY updated_at DESC',
      [req.user!.id]
    );
    res.json({ ok: true, installations });
  } catch (err: any) {
    console.error('GitHub refresh permissions error:', err);
    res.status(500).json({ error: err?.message || 'Failed to refresh GitHub permissions.' });
  }
});

router.get('/repos', requireAuth, async (req: AuthRequest, res) => {
  try {
    const cfg = getGitHubConfig(req);
    const searchQ = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
    const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';

    const repoMap = new Map<number, any>();

    const mapRepo = (r: Record<string, any>, inst?: { installation_id: string; account_login: string; account_type: string }) => ({
      id: r.id,
      full_name: r.full_name,
      name: r.name,
      description: r.description || '',
      private: Boolean(r.private),
      html_url: r.html_url,
      clone_url: r.clone_url,
      default_branch: r.default_branch,
      language: r.language,
      stargazers_count: r.stargazers_count ?? 0,
      forks_count: r.forks_count ?? 0,
      open_issues_count: r.open_issues_count ?? 0,
      updated_at: r.updated_at,
      pushed_at: r.pushed_at,
      owner_login: r.owner?.login || '',
      owner_avatar_url: r.owner?.avatar_url || null,
      installation_id: inst?.installation_id || null,
      account_login: inst?.account_login || r.owner?.login || '',
      account_type: inst?.account_type || r.owner?.type || 'User',
      permissions: r.permissions || undefined,
    });

    if (cfg.mode === 'github_app') {
      const installations = await dbQuery<{
        installation_id: string;
        account_login: string;
        account_type: string;
        status: string;
      }>(
        "SELECT installation_id, account_login, account_type, status FROM github_installations WHERE user_id = $1 AND status = 'active'",
        [req.user!.id]
      );

      for (const inst of installations) {
        if (forceRefresh) clearCachedInstallationToken(inst.installation_id);
        try {
          const instToken = await mintInstallationAccessToken(inst.installation_id);
          const ghRes = await fetch('https://api.github.com/installation/repositories?per_page=100', {
            headers: {
              Authorization: `Bearer ${instToken}`,
              Accept: 'application/vnd.github+json',
              'User-Agent': 'WaqasCloud/1.0',
            },
          });
          if (ghRes.ok) {
            const payload = (await ghRes.json()) as { repositories?: Array<Record<string, any>> };
            for (const r of payload.repositories || []) {
              repoMap.set(r.id, mapRepo(r, inst));
            }
          }
        } catch (err) {
          console.error(`Installation ${inst.installation_id} repo fetch failed:`, err);
        }
      }
    }

    // Fallback to OAuth user token if oauth_app mode or no active installation repos returned
    if (repoMap.size === 0) {
      const userToken = await getAuthorizedUserToken(req.user!.id);
      if (!userToken || userToken === 'installation-only') {
        const conn = await dbQueryOne('SELECT id FROM github_connections WHERE user_id = $1', [req.user!.id]);
        if (!conn) {
          return res.status(400).json({ error: 'GitHub account is not connected.' });
        }
        return res.json({ repos: [], total: 0 });
      }

      const ghRes = await fetch(
        'https://api.github.com/user/repos?sort=updated&per_page=100&affiliation=owner,collaborator,organization_member',
        {
          headers: {
            Authorization: `Bearer ${userToken}`,
            Accept: 'application/vnd.github+json',
            'User-Agent': 'WaqasCloud/1.0',
          },
        }
      );

      if (ghRes.status === 401) {
        return res.status(401).json({
          error: 'GitHub authorization expired or was revoked. Please reconnect GitHub.',
          code: 'GITHUB_TOKEN_INVALID',
        });
      }
      if (!ghRes.ok) {
        return res.status(502).json({ error: 'Failed to fetch repositories from GitHub API.' });
      }

      const repos = (await ghRes.json()) as Array<Record<string, any>>;
      for (const r of repos) {
        repoMap.set(r.id, mapRepo(r));
      }
    }

    const sanitized = Array.from(repoMap.values())
      .sort((a, b) => new Date(b.updated_at || 0).getTime() - new Date(a.updated_at || 0).getTime())
      .filter((r) => {
        if (!searchQ) return true;
        return (
          r.full_name.toLowerCase().includes(searchQ) ||
          r.description.toLowerCase().includes(searchQ) ||
          (r.language || '').toLowerCase().includes(searchQ) ||
          (r.account_login || '').toLowerCase().includes(searchQ)
        );
      });

    res.json({ repos: sanitized, total: sanitized.length });
  } catch (err) {
    console.error('GitHub repos error:', err);
    res.status(500).json({ error: 'Failed to list GitHub repositories.' });
  }
});

router.get('/repos/:owner/:repo', requireAuth, async (req: AuthRequest, res) => {
  const { owner, repo } = req.params;
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) {
    return res.status(400).json({ error: 'Invalid repository owner or name.' });
  }
  try {
    const token = await getCloneTokenForUserRepo(req.user!.id, `${owner}/${repo}`);
    if (!token || token === 'installation-only') {
      return res.status(400).json({ error: 'GitHub account or installation is not connected.' });
    }

    const ghRes = await fetch(`https://api.github.com/repos/${owner}/${repo}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'WaqasCloud/1.0',
      },
    });
    if (ghRes.status === 401) {
      return res.status(401).json({
        error: 'GitHub authorization expired or was revoked. Please reconnect GitHub.',
        code: 'GITHUB_TOKEN_INVALID',
      });
    }
    if (!ghRes.ok) {
      return res.status(ghRes.status === 404 ? 404 : 502).json({ error: 'Failed to load repository details.' });
    }

    const r = (await ghRes.json()) as Record<string, any>;
    res.json({
      repo: {
        id: r.id,
        full_name: r.full_name,
        name: r.name,
        description: r.description || '',
        private: Boolean(r.private),
        html_url: r.html_url,
        clone_url: r.clone_url,
        default_branch: r.default_branch,
        language: r.language,
        stargazers_count: r.stargazers_count ?? 0,
        forks_count: r.forks_count ?? 0,
        open_issues_count: r.open_issues_count ?? 0,
        size: r.size ?? 0,
        updated_at: r.updated_at,
        pushed_at: r.pushed_at,
        owner_login: r.owner?.login || '',
        owner_avatar_url: r.owner?.avatar_url || null,
        permissions: r.permissions || undefined,
      },
    });
  } catch (err) {
    console.error('GitHub repo detail error:', err);
    res.status(500).json({ error: 'Failed to load repository details.' });
  }
});

router.get('/repos/:owner/:repo/branches', requireAuth, async (req: AuthRequest, res) => {
  const { owner, repo } = req.params;
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) {
    return res.status(400).json({ error: 'Invalid repository owner or name.' });
  }
  try {
    const token = await getCloneTokenForUserRepo(req.user!.id, `${owner}/${repo}`);
    if (!token || token === 'installation-only') {
      return res.status(400).json({ error: 'GitHub account or installation is not connected.' });
    }

    const ghRes = await fetch(`https://api.github.com/repos/${owner}/${repo}/branches?per_page=100`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'WaqasCloud/1.0',
      },
    });
    if (ghRes.status === 401) {
      return res.status(401).json({
        error: 'GitHub authorization expired or was revoked. Please reconnect GitHub.',
        code: 'GITHUB_TOKEN_INVALID',
      });
    }
    if (!ghRes.ok) return res.status(502).json({ error: 'Failed to load repository branches.' });
    const branches = (await ghRes.json()) as Array<{ name: string; protected: boolean }>;
    res.json({ branches: branches.map((b) => ({ name: b.name, protected: b.protected })) });
  } catch (err) {
    console.error('GitHub branches error:', err);
    res.status(500).json({ error: 'Failed to load branches.' });
  }
});

router.get('/repos/:owner/:repo/inspect', requireAuth, async (req: AuthRequest, res) => {
  const { owner, repo } = req.params;
  const branch = typeof req.query.branch === 'string' && req.query.branch.trim() ? req.query.branch.trim() : 'main';
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) {
    return res.status(400).json({ error: 'Invalid repository owner or name.' });
  }
  try {
    const token = await getCloneTokenForUserRepo(req.user!.id, `${owner}/${repo}`);
    if (!token || token === 'installation-only') {
      return res.status(400).json({ error: 'GitHub account or installation is not connected.' });
    }
    const inspection = await inspectRepositoryStack(token, owner, repo, branch);
    res.json({ inspection });
  } catch (err) {
    console.error('GitHub inspect error:', err);
    res.status(500).json({ error: 'Failed to inspect repository stack.' });
  }
});

const importSchema = z.object({
  projectMode: z.enum(['existing', 'new']).default('existing'),
  projectId: z.string().optional().default(''),
  newProjectName: z.string().trim().max(80).optional().default(''),
  newProjectEnvironment: z.enum(['production', 'staging', 'development']).optional().default('production'),
  serviceName: z.string().trim().min(2).max(60),
  repoFullName: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
  branch: z.string().regex(/^[A-Za-z0-9._/-]{1,120}$/),
  runtimeType: z.enum(['nodejs', 'react', 'nextjs', 'python', 'static', 'dockerfile']),
  buildCommand: z.string().trim().max(240).optional().default(''),
  startCommand: z.string().trim().max(240).optional().default(''),
  dockerfilePath: z.string().trim().max(120).optional().default('Dockerfile'),
  port: z.number().int().min(1).max(65535).default(3000),
  autoDeploy: z.boolean().default(true),
  deployNow: z.boolean().default(true),
  envVars: z
    .array(
      z.object({
        key: z.string().trim().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/),
        value: z.string().max(8192),
        isSecret: z.boolean().optional().default(true),
      })
    )
    .optional()
    .default([]),
});

router.post('/import', requireAuth, requireWriteRole, async (req: AuthRequest, res) => {
  const parsed = importSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid import parameters.' });
  }

  const data = parsed.data;

  try {
    let targetProjectId = data.projectId;

    if (data.projectMode === 'new') {
      const name = data.newProjectName.trim() || data.repoFullName.split('/')[1] || 'new-project';
      if (name.length < 2) {
        return res.status(400).json({ error: 'New project name must be at least 2 characters.' });
      }
      const slugBase = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'project';
      const slug = `${slugBase}-${crypto.randomBytes(2).toString('hex')}`;
      targetProjectId = generateId('prj');
      await dbExecute(
        `INSERT INTO projects (id, user_id, name, slug, description, environment)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          targetProjectId,
          req.user!.id,
          name,
          slug,
          `Created from GitHub repository ${data.repoFullName}`,
          data.newProjectEnvironment,
        ]
      );
      await recordAuditLog({
        userId: req.user!.id,
        userEmail: req.user!.email,
        action: 'project.created',
        resourceType: 'project',
        resourceId: targetProjectId,
        details: { name, source: 'github_import', repo: data.repoFullName },
        ipAddress: req.ip,
      });
    } else {
      const project = await dbQueryOne<{ id: string; user_id: string }>(
        'SELECT id, user_id FROM projects WHERE id = $1',
        [targetProjectId]
      );
      if (!project) return res.status(404).json({ error: 'Project not found.' });
      if (project.user_id !== req.user!.id && req.user!.role !== 'super_admin') {
        return res.status(403).json({ error: 'Access denied.' });
      }
    }

    const id = generateId('svc');
    const repoUrl = `https://github.com/${data.repoFullName}.git`;
    await dbExecute(
      `INSERT INTO services (
        id, project_id, name, runtime_type, repo_url, repo_full_name, branch, auto_deploy,
        dockerfile_path, build_command, start_command, port, status
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'idle')`,
      [
        id,
        targetProjectId,
        data.serviceName,
        data.runtimeType,
        repoUrl,
        data.repoFullName,
        data.branch,
        data.autoDeploy,
        data.dockerfilePath || 'Dockerfile',
        data.buildCommand,
        data.startCommand,
        data.port,
      ]
    );

    for (const envItem of data.envVars) {
      await dbExecute(
        `INSERT INTO env_vars (id, service_id, key, value_encrypted, is_secret)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (service_id, key) DO UPDATE SET
           value_encrypted = EXCLUDED.value_encrypted,
           is_secret = EXCLUDED.is_secret,
           updated_at = NOW()`,
        [generateId('env'), id, envItem.key, encryptSecret(envItem.value), envItem.isSecret]
      );
    }

    let deployment = null;
    if (data.deployNow) {
      const deploymentId = generateId('dep');
      await dbExecute(
        `INSERT INTO deployments (id, service_id, trigger_type, source_type, source_label, build_status, status, build_logs)
         VALUES ($1, $2, 'github_import', 'git', $3, 'queued', 'queued', $4)`,
        [
          deploymentId,
          id,
          `${data.repoFullName}@${data.branch}`,
          `[${new Date().toISOString()}] Queued from GitHub deployment (${data.repoFullName}@${data.branch})\n`,
        ]
      );
      await dbExecute("UPDATE services SET status = 'queued' WHERE id = $1", [id]);
      await enqueueDeployment(deploymentId);
      deployment = await dbQueryOne('SELECT * FROM deployments WHERE id = $1', [deploymentId]);
    }

    await recordAuditLog({
      userId: req.user!.id,
      userEmail: req.user!.email,
      action: 'github.repo_imported',
      resourceType: 'service',
      resourceId: id,
      details: { repo: data.repoFullName, branch: data.branch, projectId: targetProjectId },
      ipAddress: req.ip,
    });

    const service = await dbQueryOne('SELECT * FROM services WHERE id = $1', [id]);
    res.status(201).json({ service, deployment, projectId: targetProjectId });
  } catch (err) {
    console.error('GitHub import error:', err);
    res.status(500).json({ error: 'Failed to import GitHub repository.' });
  }
});

router.delete('/disconnect', requireAuth, async (req: AuthRequest, res) => {
  try {
    const insts = await dbQuery<{ installation_id: string }>(
      'SELECT installation_id FROM github_installations WHERE user_id = $1',
      [req.user!.id]
    );
    for (const row of insts) {
      clearCachedInstallationToken(row.installation_id);
    }
    await dbExecute('DELETE FROM github_installations WHERE user_id = $1', [req.user!.id]);
    await dbExecute('DELETE FROM github_connections WHERE user_id = $1', [req.user!.id]);
    await dbExecute('DELETE FROM oauth_states WHERE user_id = $1', [req.user!.id]);

    await recordAuditLog({
      userId: req.user!.id,
      userEmail: req.user!.email,
      action: 'github.disconnected',
      resourceType: 'github_connection',
      ipAddress: req.ip,
    });
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: 'Failed to disconnect GitHub.' });
  }
});

router.post('/webhook', async (req: Request & { rawBody?: Buffer }, res: Response) => {
  const secret = process.env.GITHUB_WEBHOOK_SECRET?.trim();
  if (!secret) {
    return res.status(503).json({ error: 'GITHUB_WEBHOOK_SECRET not configured.' });
  }

  const sig = req.headers['x-hub-signature-256'];
  if (typeof sig !== 'string') {
    return res.status(401).json({ error: 'Missing webhook signature.' });
  }

  const rawPayload = req.rawBody ?? Buffer.from(JSON.stringify(req.body || {}), 'utf8');
  const expectedSig = 'sha256=' + crypto.createHmac('sha256', secret).update(rawPayload).digest('hex');

  const sigBuf = Buffer.from(sig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return res.status(401).json({ error: 'Invalid webhook signature.' });
  }

  const deliveryId = typeof req.headers['x-github-delivery'] === 'string' ? req.headers['x-github-delivery'].trim() : '';
  const eventType = typeof req.headers['x-github-event'] === 'string' ? req.headers['x-github-event'].trim() : 'unknown';
  const repoFullName = req.body?.repository?.full_name || null;

  if (deliveryId) {
    const existingDelivery = await dbQueryOne<{ delivery_id: string }>(
      'SELECT delivery_id FROM webhook_deliveries WHERE delivery_id = $1',
      [deliveryId]
    );
    if (existingDelivery) {
      return res.json({ ok: true, deduplicated: true });
    }
    await dbExecute(
      'INSERT INTO webhook_deliveries (delivery_id, event_type, repo_full_name) VALUES ($1, $2, $3)',
      [deliveryId, eventType, repoFullName]
    );
  }

  // Keep GitHub App installation status synchronized
  if (eventType === 'installation' && req.body?.installation?.id) {
    const instId = String(req.body.installation.id);
    const action = String(req.body.action || '');
    clearCachedInstallationToken(instId);

    if (action === 'deleted') {
      await dbExecute("UPDATE github_installations SET status = 'removed', updated_at = NOW() WHERE installation_id = $1", [instId]);
    } else if (action === 'suspend') {
      await dbExecute(
        "UPDATE github_installations SET status = 'suspended', suspended_at = NOW(), updated_at = NOW() WHERE installation_id = $1",
        [instId]
      );
    } else if (action === 'unsuspend') {
      await dbExecute(
        "UPDATE github_installations SET status = 'active', suspended_at = NULL, updated_at = NOW() WHERE installation_id = $1",
        [instId]
      );
    }
    return res.json({ ok: true, event: eventType, action });
  }

  if (eventType === 'installation_repositories' && req.body?.installation?.id) {
    const instId = String(req.body.installation.id);
    const selection = req.body.repository_selection;
    clearCachedInstallationToken(instId);
    if (typeof selection === 'string') {
      await dbExecute(
        'UPDATE github_installations SET repository_selection = $1, updated_at = NOW() WHERE installation_id = $2',
        [selection, instId]
      );
    }
    return res.json({ ok: true, event: eventType });
  }

  if (eventType === 'push' && repoFullName) {
    const ref = String(req.body?.ref || '');
    const branch = ref.replace('refs/heads/', '');
    const commitSha = String(req.body?.after || '').slice(0, 7);

    if (branch && !req.body?.deleted) {
      const services = await dbQuery<{ id: string }>(
        'SELECT id FROM services WHERE repo_full_name = $1 AND branch = $2 AND auto_deploy = $3',
        [repoFullName, branch, true]
      );

      let queuedCount = 0;
      for (const svc of services) {
        if (commitSha) {
          const activeSameCommit = await dbQueryOne<{ id: string }>(
            "SELECT id FROM deployments WHERE service_id = $1 AND commit_sha = $2 AND status IN ('queued', 'building')",
            [svc.id, commitSha]
          );
          if (activeSameCommit) continue;
        }

        const deploymentId = generateId('dep');
        await dbExecute(
          `INSERT INTO deployments (id, service_id, trigger_type, source_type, source_label, build_status, commit_sha, status, build_logs)
           VALUES ($1, $2, 'github_webhook', 'git', $3, 'queued', $4, 'queued', $5)`,
          [
            deploymentId,
            svc.id,
            `${repoFullName}@${branch}`,
            commitSha,
            `[${new Date().toISOString()}] Auto-deploy triggered by GitHub push to ${repoFullName}@${branch}\n`,
          ]
        );
        await dbExecute("UPDATE services SET status = 'queued', updated_at = NOW() WHERE id = $1", [svc.id]);
        await enqueueDeployment(deploymentId);
        queuedCount++;
      }
      return res.json({ ok: true, event: eventType, queued: queuedCount });
    }
  }

  res.json({ ok: true, event: eventType });
});

export default router;
