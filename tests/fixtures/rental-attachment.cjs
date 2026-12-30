'use strict';
/** 隔离恢复演练的合成取件凭证。只有传输端使用临时文件，附件归属、订单范围、上传收据和冻结摘要沿正式出口核对。 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { fileStorageLocationHash } = require('@rental-os/platform-contracts/file-content-binding');
const { readWorkspaceFrozenFileContent } = require('@rental-os/platform-server/files');
const identity = require('@rental-os/platform-server/request-identity');
const { RentalFileBusinessAccessService } = require('@rental-os/rental-core/file-access');
const { RentalCoreFactRepository } = require('@rental-os/rental-core/postgres-core-facts');
const { resolveScopeWorkspaceId } = require('@rental-os/rental-core/postgres-workspace-scope');
const { relativeFile, read } = require('../../scripts/ops/platform-doctor-files.cjs');

const binding = { businessModule: 'rental-core', businessType: 'rental_order', uploadScene: 'pickup-evidence' };
const fileAssetId = 'restore-pickup', mimeType = 'image/png';
const original = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const contentHash = createHash('sha256').update(original).digest('hex');
const configuration = { capability: 'file', provider: 's3', id: 'test-store', settings: { bucket: 'isolated' } };

async function seed(db, root, { tenantId, workspaceId, orderId }) {
  const stagingStorageKey = 'tenant-files/' + tenantId + '/' + fileAssetId + '/blob';
  const storageKey = stagingStorageKey + '.committed/' + randomUUID() + '/' + contentHash;
  const destination = relativeFile(root, storageKey);
  fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
  fs.writeFileSync(destination, original, { flag: 'wx', mode: 0o600 });
  const user = await db.user.create({ data: { tenantId, account: 'attachment-reader', displayName: '演练经办人', passwordHash: 'test-not-for-login' } });
  await db.fileAsset.create({ data: { ...binding, tenantId, businessId: orderId, id: fileAssetId, mimeType,
    uploadedBy: user.id, fileName: 'pickup.png', sizeBytes: original.length, checksum: contentHash,
    storageKey, storageProvider: configuration.provider, metadata: { workspaceId, fileUploadVersion: 2, fileContentVersion: 1,
      contentHash, stagingStorageKey, storageLocationHash: fileStorageLocationHash(configuration) } } });
  await db.fileUploadSession.create({ data: { tenantId, fileAssetId, storageKey, provider: configuration.provider,
    status: 'completed', completedAt: new Date(), expiresAt: new Date(Date.now() + 3600000), idempotencyKey: 'restore-pickup-session' } });
}

async function verify(db, root, { tenantId, workspaceId, orderId }) {
  const order = await db.rentalOrder.findFirstOrThrow({ where: { id: orderId, tenantId, workspaceId }, select: { fulfillmentLocationId: true } });
  const user = await db.user.findFirstOrThrow({ where: { tenantId, account: 'attachment-reader', isActive: true } });
  const actor = { tenantId, workspaceId, userId: user.id, audience: 'operator', permissions: ['rental-os:order:view'],
    dataScope: 'all', locationScope: { mode: 'selected', locationIds: [order.fulfillmentLocationId] } };
  const facts = new RentalCoreFactRepository(db, { ...identity, resolveWorkspaceId: resolveScopeWorkspaceId });
  const access = new RentalFileBusinessAccessService(db, facts);
  let opens = 0;
  const readAs = overrides => identity.runWithRequestIdentity({ ...actor, ...overrides }, () =>
    readWorkspaceFrozenFileContent({ tenantId, workspaceId, ...binding, fileAssetId, businessId: orderId }, 1024, {
      async observe() {
        const { uploadSession: session, ...asset } = await db.fileAsset.findFirstOrThrow({ where: { id: fileAssetId, tenantId }, include: { uploadSession: true } });
        await access.assertRead(tenantId, asset);
        return { asset, session, configuration, bindingRevision: access.authorityKey(tenantId) };
      },
      async open(_configuration, key) {
        opens++;
        const bytes = read(relativeFile(root, key), 1024);
        return new Response(bytes, { headers: { 'Content-Length': String(bytes.length), 'Content-Type': mimeType } });
      }
    }));
  const result = await readAs({});
  assert.equal(result.contentHash, contentHash);
  assert.deepEqual(result.bytes, original);
  for (const denied of [{ tenantId: 'other' }, { workspaceId: 'other' }, { permissions: [] },
    { locationScope: { mode: 'selected', locationIds: ['other'] } }, { audience: 'client' }]) {
    await assert.rejects(readAs(denied), error => [403, 404].includes(error.getStatus?.()));
  }
  assert.equal(opens, 1, '拒绝时不得读取附件正文');
}
module.exports = { seed, verify };
