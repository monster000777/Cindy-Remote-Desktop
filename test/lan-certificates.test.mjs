import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, createPrivateKey, randomBytes, X509Certificate } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSecureContext } from 'node:tls';
import test from 'node:test';
import { issueLanCertificate } from '../lib/lan-certificates.mjs';

const encryptionKey = randomBytes(32);
const protection = {
  isEncryptionAvailable: () => true,
  encryptString(value) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', encryptionKey, nonce);
    const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]);
  },
  decryptString(value) {
    const decipher = createDecipheriv('aes-256-gcm', encryptionKey, value.subarray(0, 12));
    decipher.setAuthTag(value.subarray(12, 28));
    return Buffer.concat([decipher.update(value.subarray(28)), decipher.final()]).toString('utf8');
  },
};

test('one protected root survives concurrent generation, IP changes and leaf renewal', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'cindy-lan-test-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'identity.json');
  const now = Math.floor(Date.now() / 1000) * 1000;
  const address = '192.168.1.10';
  const other = '10.1.2.3';
  const [first, second] = await Promise.all([issueLanCertificate(directory, address, protection, now), issueLanCertificate(directory, other, protection, now)]);
  const stored = await readFile(path, 'utf8');
  const leaf = new X509Certificate(first.tls.cert);
  const next = new X509Certificate(second.tls.cert);
  assert.ok(first.root.ca);
  assert.equal(first.root.fingerprint256, second.root.fingerprint256);
  assert.ok(leaf.checkIssued(first.root) && leaf.verify(first.root.publicKey));
  assert.ok(next.verify(first.root.publicKey));
  assert.equal(leaf.ca, false);
  assert.equal(leaf.checkIP(address), address);
  assert.equal(leaf.checkIP(other), undefined);
  assert.equal(next.checkIP(other), other);
  assert.ok(leaf.checkPrivateKey(createPrivateKey(first.tls.key)));
  assert.doesNotThrow(() => createSecureContext(first.tls));
  assert.ok(!stored.includes('PRIVATE KEY'));
  const rotated = await issueLanCertificate(directory, address, protection, first.renewAt);
  assert.equal(rotated.root.fingerprint256, first.root.fingerprint256);
  assert.notEqual(new X509Certificate(rotated.tls.cert).fingerprint256, leaf.fingerprint256);
  assert.ok(rotated.renewAt > first.renewAt);
  assert.equal(await readFile(path, 'utf8'), stored);
  await assert.rejects(() => issueLanCertificate(directory, address, protection, Date.parse(first.root.validTo)), /到期/);
  await assert.rejects(() => issueLanCertificate(directory, address, protection, now - 600_000), /系统时间/);
});

test('no plaintext fallback or silent root replacement on invalid input or unreadable identity', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'cindy-lan-test-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'identity.json');
  const address = '192.168.1.10';
  for (const invalid of ['0.0.0.0', '127.0.0.1', '8.8.8.8', '::1', '']) {
    await assert.rejects(() => issueLanCertificate(directory, invalid, protection), /IPv4/);
  }
  await assert.rejects(() => issueLanCertificate(directory, address, { isEncryptionAvailable: () => false }), /无法保护/);
  await assert.rejects(() => readFile(path), { code: 'ENOENT' });
  await writeFile(path, '{broken');
  await assert.rejects(() => issueLanCertificate(directory, address, protection), /证书未被替换/);
  assert.equal(await readFile(path, 'utf8'), '{broken');
});
