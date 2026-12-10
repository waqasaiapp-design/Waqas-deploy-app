import assert from 'assert';
import { decryptSecret, encryptSecret, hashPassword, verifyPassword } from '../src/server/crypto.ts';
import { dbExecute, dbQueryOne, initDatabase } from '../src/server/db.ts';
import { getFullInfraStatus } from '../src/server/infraProbe.ts';

async function runTests() {
  console.log('1. Testing password hashing (scrypt + timingSafeEqual)...');
  const hash = hashPassword('WaqasCloud!2026');
  assert.ok(hash.includes(':'), 'Hash should include salt separator');
  assert.strictEqual(verifyPassword('WaqasCloud!2026', hash), true);
  assert.strictEqual(verifyPassword('WrongPassword', hash), false);

  console.log('2. Testing AES-256-GCM secret encryption...');
  const secret = 'postgres://user:supersecret@localhost:5432/db';
  const encrypted = encryptSecret(secret);
  assert.notStrictEqual(encrypted, secret);
  assert.strictEqual(decryptSecret(encrypted), secret);

  console.log('3. Testing database initialization & parameterized queries...');
  await initDatabase();
  const setting = await dbQueryOne<{ key: string; value: string }>(
    'SELECT key, value FROM platform_settings WHERE key = $1',
    ['max_projects_per_user']
  );
  assert.ok(setting && Number(setting.value) > 0, 'Default platform settings should be seeded');

  console.log('4. Testing real infrastructure probe...');
  const infra = await getFullInfraStatus();
  assert.ok(typeof infra.hostTelemetry.cpuCores === 'number' && infra.hostTelemetry.cpuCores > 0);
  assert.ok(typeof infra.docker.available === 'boolean');
  assert.ok(typeof infra.redis.available === 'boolean');

  console.log('5. Testing audit log persistence...');
  const testId = `aud_test_${Date.now()}`;
  await dbExecute(
    `INSERT INTO audit_logs (id, user_email, action, resource_type) VALUES ($1, $2, $3, $4)`,
    [testId, 'test@waqascloud.local', 'test.run', 'system']
  );
  const logRow = await dbQueryOne<{ id: string }>('SELECT id FROM audit_logs WHERE id = $1', [testId]);
  assert.strictEqual(logRow?.id, testId);
  await dbExecute('DELETE FROM audit_logs WHERE id = $1', [testId]);

  console.log('All WAQAS CLOUD backend & security verification checks passed.');
}

runTests().catch((err) => {
  console.error('Test suite failed:', err);
  process.exit(1);
});
