import dns from 'dns/promises';
import { Router } from 'express';
import { z } from 'zod';
import { generateId, generateOpaqueToken } from '../crypto.ts';
import { dbExecute, dbQuery, dbQueryOne } from '../db.ts';
import { AuthRequest, recordAuditLog, requireAuth, requireWriteRole } from '../middleware.ts';

const router = Router();
router.use(requireAuth);

const addDomainSchema = z.object({
  serviceId: z.string().min(1),
  domainName: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^(?!-)[a-z0-9-]+(\.[a-z0-9-]+)+$/, 'Enter a valid domain name (e.g. app.example.com)'),
});

router.get('/', async (req: AuthRequest, res) => {
  try {
    const isAdmin = req.user!.role === 'super_admin';
    const domains = isAdmin
      ? await dbQuery(
          `SELECT dm.*, s.name AS service_name, p.name AS project_name
           FROM domains dm
           JOIN services s ON s.id = dm.service_id
           JOIN projects p ON p.id = s.project_id
           ORDER BY dm.created_at DESC`
        )
      : await dbQuery(
          `SELECT dm.*, s.name AS service_name, p.name AS project_name
           FROM domains dm
           JOIN services s ON s.id = dm.service_id
           JOIN projects p ON p.id = s.project_id
           WHERE p.user_id = $1
           ORDER BY dm.created_at DESC`,
          [req.user!.id]
        );
    res.json({ domains });
  } catch (err) {
    console.error('List domains error:', err);
    res.status(500).json({ error: 'Failed to list domains.' });
  }
});

router.post('/', requireWriteRole, async (req: AuthRequest, res) => {
  const parsed = addDomainSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid domain.' });
  }

  try {
    const service = await dbQueryOne<{ id: string; user_id: string }>(
      `SELECT s.id, p.user_id FROM services s JOIN projects p ON p.id = s.project_id WHERE s.id = $1`,
      [parsed.data.serviceId]
    );
    if (!service) return res.status(404).json({ error: 'Service not found.' });
    if (service.user_id !== req.user!.id && req.user!.role !== 'super_admin') {
      return res.status(403).json({ error: 'Access denied.' });
    }

    const existing = await dbQueryOne('SELECT id FROM domains WHERE domain_name = $1', [
      parsed.data.domainName,
    ]);
    if (existing) {
      return res.status(409).json({ error: 'This domain is already configured.' });
    }

    const id = generateId('dom');
    const verificationToken = `waqas-verify=${generateOpaqueToken(12)}`;
    const certbotEnabled = process.env.CERTBOT_ENABLED === 'true';

    await dbExecute(
      `INSERT INTO domains (id, service_id, domain_name, dns_verified, verification_token, ssl_status, ssl_provider)
       VALUES ($1, $2, $3, $4, $5, $6, 'letsencrypt')`,
      [id, service.id, parsed.data.domainName, false, verificationToken, certbotEnabled ? 'pending' : 'unsupported']
    );

    await recordAuditLog({
      userId: req.user!.id,
      userEmail: req.user!.email,
      action: 'domain.added',
      resourceType: 'domain',
      resourceId: id,
      details: { domainName: parsed.data.domainName, serviceId: service.id },
      ipAddress: req.ip,
    });

    const domain = await dbQueryOne('SELECT * FROM domains WHERE id = $1', [id]);
    res.status(201).json({ domain });
  } catch (err) {
    console.error('Add domain error:', err);
    res.status(500).json({ error: 'Failed to add custom domain.' });
  }
});

router.post('/:id/verify', requireWriteRole, async (req: AuthRequest, res) => {
  try {
    const domain = await dbQueryOne<Record<string, any>>(
      `SELECT dm.*, p.user_id AS owner_id
       FROM domains dm
       JOIN services s ON s.id = dm.service_id
       JOIN projects p ON p.id = s.project_id
       WHERE dm.id = $1`,
      [req.params.id]
    );
    if (!domain) return res.status(404).json({ error: 'Domain not found.' });
    if (domain.owner_id !== req.user!.id && req.user!.role !== 'super_admin') {
      return res.status(403).json({ error: 'Access denied.' });
    }

    let dnsVerified = false;
    let lookupDetails = '';

    try {
      const txtRecords = await dns.resolveTxt(`_waqas-verify.${domain.domain_name}`);
      const flattened = txtRecords.map((parts) => parts.join(''));
      if (flattened.includes(domain.verification_token)) {
        dnsVerified = true;
        lookupDetails = `Matched TXT record on _waqas-verify.${domain.domain_name}`;
      } else {
        lookupDetails = `TXT records found (${flattened.join(', ') || 'none'}) did not match expected verification token.`;
      }
    } catch (err: any) {
      lookupDetails = `DNS lookup failed for _waqas-verify.${domain.domain_name}: ${err?.code || err?.message}`;
    }

    const certbotEnabled = process.env.CERTBOT_ENABLED === 'true';
    const sslStatus = !dnsVerified
      ? certbotEnabled
        ? 'pending'
        : 'unsupported'
      : certbotEnabled
      ? 'pending'
      : 'unsupported';

    await dbExecute(
      `UPDATE domains SET dns_verified = $1, ssl_status = $2, last_checked_at = NOW() WHERE id = $3`,
      [dnsVerified, sslStatus, domain.id]
    );

    await recordAuditLog({
      userId: req.user!.id,
      userEmail: req.user!.email,
      action: 'domain.dns_checked',
      resourceType: 'domain',
      resourceId: domain.id,
      details: { domainName: domain.domain_name, dnsVerified, lookupDetails },
      ipAddress: req.ip,
    });

    const updated = await dbQueryOne('SELECT * FROM domains WHERE id = $1', [domain.id]);
    res.json({
      domain: updated,
      dnsVerified,
      lookupDetails,
      sslNote: certbotEnabled
        ? 'Let’s Encrypt ACME enabled. Certificate issuance runs once DNS is verified.'
        : 'Let’s Encrypt / Certbot is not enabled in this Local Development runtime (CERTBOT_ENABLED != true).',
    });
  } catch (err) {
    console.error('Verify DNS error:', err);
    res.status(500).json({ error: 'DNS verification failed.' });
  }
});

router.delete('/:id', requireWriteRole, async (req: AuthRequest, res) => {
  try {
    const domain = await dbQueryOne<{ id: string; owner_id: string; domain_name: string }>(
      `SELECT dm.id, dm.domain_name, p.user_id AS owner_id
       FROM domains dm
       JOIN services s ON s.id = dm.service_id
       JOIN projects p ON p.id = s.project_id
       WHERE dm.id = $1`,
      [req.params.id]
    );
    if (!domain) return res.status(404).json({ error: 'Domain not found.' });
    if (domain.owner_id !== req.user!.id && req.user!.role !== 'super_admin') {
      return res.status(403).json({ error: 'Access denied.' });
    }

    await dbExecute('DELETE FROM domains WHERE id = $1', [domain.id]);
    await recordAuditLog({
      userId: req.user!.id,
      userEmail: req.user!.email,
      action: 'domain.deleted',
      resourceType: 'domain',
      resourceId: domain.id,
      details: { domainName: domain.domain_name },
      ipAddress: req.ip,
    });

    res.json({ ok: true });
  } catch (err) {
    console.error('Delete domain error:', err);
    res.status(500).json({ error: 'Failed to remove domain.' });
  }
});

export default router;
