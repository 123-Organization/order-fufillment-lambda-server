const crypto = require('crypto');

/**
 * Encrypts / decrypts Braintree customer ids exchanged with the client app.
 *
 * Scheme: AES-256-GCM, key = CUSTOMER_ID_ENCRYPTION_KEY (32 bytes, given as 64 hex chars or base64).
 * Token  = base64url( iv[12 bytes] | ciphertext | authTag[16 bytes] )
 * The ciphertext|authTag order matches browser WebCrypto's AES-GCM output, so the client can
 * produce the same token with crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, data).
 */
const IV_LENGTH = 12;
const TAG_LENGTH = 16;

function getKey() {
  const raw = String(process.env.CUSTOMER_ID_ENCRYPTION_KEY || '').trim();
  if (!raw) throw new Error('CUSTOMER_ID_ENCRYPTION_KEY is not configured');
  const key = /^[0-9a-fA-F]{64}$/.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
  if (key.length !== 32) throw new Error('CUSTOMER_ID_ENCRYPTION_KEY must be 32 bytes (64 hex chars or base64)');
  return key;
}

function encryptCustomerId(plain) {
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv('aes-256-gcm', getKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, ciphertext, cipher.getAuthTag()]).toString('base64url');
}

/** Returns the plain customer id, or null when the token is malformed / tampered / wrong key. */
function decryptCustomerId(token) {
  try {
    // Accept standard base64 too (in case '+' arrived as ' ' from an unencoded query string).
    const normalized = String(token || '').trim().replace(/ /g, '+');
    const buf = Buffer.from(normalized, /[+/=]/.test(normalized) ? 'base64' : 'base64url');
    if (buf.length <= IV_LENGTH + TAG_LENGTH) return null;
    const iv = buf.subarray(0, IV_LENGTH);
    const tag = buf.subarray(buf.length - TAG_LENGTH);
    const ciphertext = buf.subarray(IV_LENGTH, buf.length - TAG_LENGTH);
    const decipher = crypto.createDecipheriv('aes-256-gcm', getKey(), iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    return plain || null;
  } catch (e) {
    if (/CUSTOMER_ID_ENCRYPTION_KEY/.test(e?.message)) throw e;
    return null;
  }
}

module.exports = { encryptCustomerId, decryptCustomerId };
