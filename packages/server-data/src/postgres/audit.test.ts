import assert from "node:assert/strict";
import test from "node:test";
import { createPostgresPool } from "./connection";
import { runDrizzleMigrations } from "./migrations";
import {
  createPostgresAuditLogPort,
  parseAuditJson,
  sha256Hex,
  verifyAuditChainRows,
  verifyPostgresAuditChain,
} from "./audit";

const databaseUrl =
  process.env.BILLME_TEST_DATABASE_URL ?? process.env.DATABASE_URL;

test(
  "createPostgresAuditLogPort persists and verifies a real Postgres chain",
  { skip: !databaseUrl },
  async () => {
    const pool = createPostgresPool(databaseUrl!);
    const tenantId = `audit-test-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const now = new Date().toISOString();
    await runDrizzleMigrations(pool);
    const client = await pool.connect();
    try {
      // Keep the append-only audit rows inside a rolled-back transaction. A
      // direct DELETE is intentionally rejected by the production trigger.
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO tenants (id, slug, display_name, product, deployment_mode, status, created_at, updated_at)
         VALUES ($1, $2, $3, 'lite', 'single-tenant', 'active', $4, $4)`,
        [tenantId, tenantId, "Audit integration test", now],
      );
      const auditLog = createPostgresAuditLogPort(client);
      const scope = {
        tenantId,
        product: "lite",
        deploymentMode: "single-tenant",
      } as const;
      const entry = {
        occurredAt: now,
        action: "client.create",
        reason: "Regression test",
        actor: { type: "system", displayName: "test-runner" },
        subject: {
          entityType: "client",
          entityId: "client-1",
        },
        change: {
          before: null,
          after: { id: "client-1" },
        },
      } as const;
      const appended = await auditLog.append(scope, entry);
      assert.equal(appended.sequence, 1);

      const listed = await auditLog.listBySubject(scope, entry.subject);
      assert.equal(listed.length, 1);
      assert.equal(listed[0]?.hash, appended.hash);

      const verified = await verifyPostgresAuditChain(client, tenantId);
      assert.equal(verified.ok, true);
      assert.equal(verified.count, 1);
      assert.equal(verified.headHash, appended.hash);
    } finally {
      await client.query("ROLLBACK");
      client.release();
      await pool.end();
    }
  },
);

/** A row as the desktop up to v0.4.0 stored and hashed it: undefined values as a bare `undefined`, which is not JSON. */
const legacyRow = (afterJson: string) => {
  const row = { sequence: 1, ts: '2026-02-01T10:00:00.000Z', entity_type: 'invoice', entity_id: 'i-1', action: 'invoice.create', reason: 'Rechnung', before_json: null, after_json: afterJson, prev_hash: null, actor: 'local' };
  const payload = `{"action":"invoice.create","actor":"local","after":${afterJson},"before":null,"entityId":"i-1","entityType":"invoice","prevHash":null,"reason":"Rechnung","sequence":1,"ts":"2026-02-01T10:00:00.000Z"}`;
  return { ...row, hash: sha256Hex(`:${payload}`) };
};
const legacyAfter = '{"items":[{"articleId":undefined,"description":"steht undefined im Text"}],"number":"RE-1","projectId":undefined}';

test('audit rows of v0.4.0 with bare undefined values verify against the text they were hashed from', () => {
  assert.deepEqual(verifyAuditChainRows([legacyRow(legacyAfter)]).errors, []);
});

test('a changed audit row of v0.4.0 is still reported', () => {
  const row = legacyRow(legacyAfter);
  assert.equal(verifyAuditChainRows([{ ...row, after_json: legacyAfter.replace('RE-1', 'RE-2') }]).ok, false);
  assert.equal(verifyAuditChainRows([{ ...row, reason: 'anders' }]).ok, false);
});

test('audit JSON of v0.4.0 is readable: undefined reads as null, text stays text', () => {
  assert.deepEqual(parseAuditJson(legacyAfter), { items: [{ articleId: null, description: 'steht undefined im Text' }], number: 'RE-1', projectId: null });
  assert.equal(parseAuditJson('{kaputt'), null);
  assert.equal(parseAuditJson(null), null);
});
