import { createPrivateKey, generateKeyPair, randomBytes, X509Certificate } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import forge from 'node-forge';
import { isPrivateIPv4 } from './broker.mjs';

const generate = promisify(generateKeyPair);
const day = 86_400_000;
const renewWindow = 7 * day;
const newKey = () => generate('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { format: 'pem', type: 'spki' },
  privateKeyEncoding: { format: 'pem', type: 'pkcs1' },
});

function certificate(publicKey, commonName, now, expires) {
  const result = forge.pki.createCertificate();
  result.publicKey = forge.pki.publicKeyFromPem(publicKey);
  result.serialNumber = '01' + randomBytes(16).toString('hex');
  result.setSubject([{ name: 'commonName', value: commonName ?? 'Cindy Remote Desktop LAN ' + result.serialNumber.slice(2, 10).toUpperCase() }]);
  result.validity.notBefore = new Date(now - 5 * 60_000);
  result.validity.notAfter = new Date(expires);
  return result;
}

async function makeRoot(directory, path, protection, now) {
  const keys = await newKey();
  const issuer = certificate(keys.publicKey, null, now, now + 5 * 365 * day);
  issuer.setIssuer(issuer.subject.attributes);
  issuer.setExtensions([
    { name: 'basicConstraints', critical: true, cA: true, pathLenConstraint: 0 },
    { name: 'keyUsage', critical: true, keyCertSign: true },
    { name: 'subjectKeyIdentifier' },
  ]);
  issuer.sign(forge.pki.privateKeyFromPem(keys.privateKey), forge.md.sha256.create());
  const identity = JSON.stringify({ cert: forge.pki.certificateToPem(issuer), key: protection.encryptString(keys.privateKey).toString('base64') });
  const temporary = await mkdtemp(join(directory, 'new-'));
  try {
    const source = join(temporary, 'identity.json');
    await writeFile(source, identity, { flag: 'wx', mode: 0o600 });
    try { await link(source, path); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  } finally { await rm(temporary, { recursive: true, force: true }); }
}

export async function issueLanCertificate(directory, address, protection, now = Date.now()) {
  if (!isPrivateIPv4(address)) throw Error('局域网证书仅适用于私有 IPv4 地址');
  if (!protection.isEncryptionAvailable()) throw Error('系统无法保护局域网证书私钥，未启用局域网模式。');
  const path = join(directory, 'identity.json');
  let stored;
  try { stored = await readFile(path, 'utf8'); }
  catch (error) {
    if (error.code !== 'ENOENT') throw Error('无法读取局域网证书。');
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await makeRoot(directory, path, protection, now);
      stored = await readFile(path, 'utf8');
    } catch { throw Error('无法生成或保存局域网证书。'); }
  }
  let root, issuerKey, issuer;
  try {
    const { cert, key } = JSON.parse(stored);
    const privateKey = protection.decryptString(Buffer.from(key, 'base64'));
    root = new X509Certificate(cert);
    if (!root.ca || !root.checkIssued(root) || !root.verify(root.publicKey) || !root.checkPrivateKey(createPrivateKey(privateKey))) throw Error();
    issuer = forge.pki.certificateFromPem(cert);
    issuerKey = forge.pki.privateKeyFromPem(privateKey);
  } catch { throw Error('无法读取或解锁已有的局域网根证书。证书未被替换，请参阅 README。'); }
  const rootExpiry = Date.parse(root.validTo);
  if (now < Date.parse(root.validFrom)) throw Error('局域网根证书尚未生效，请检查系统时间。');
  if (now + renewWindow >= rootExpiry) throw Error('局域网根证书即将到期或已过期，请参阅 README 重新建立信任。');
  const expires = Math.min(now + 90 * day, rootExpiry);
  const keys = await newKey();
  const leaf = certificate(keys.publicKey, address, now, expires);
  leaf.setIssuer(issuer.subject.attributes);
  leaf.setExtensions([
    { name: 'basicConstraints', critical: true, cA: false },
    { name: 'keyUsage', critical: true, digitalSignature: true, keyEncipherment: true },
    { name: 'extKeyUsage', serverAuth: true },
    { name: 'authorityKeyIdentifier', keyIdentifier: issuer.generateSubjectKeyIdentifier().getBytes() },
    { name: 'subjectAltName', altNames: [{ type: 7, ip: address }] },
  ]);
  leaf.sign(issuerKey, forge.md.sha256.create());
  return { root, renewAt: expires - renewWindow, tls: { cert: forge.pki.certificateToPem(leaf), key: keys.privateKey, minVersion: 'TLSv1.2' } };
}
