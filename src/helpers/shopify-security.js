const crypto = require('crypto');
const debug = require('debug');
const log = debug('app:shopifySecurity');

const MYSHOPIFY_DOMAIN_RE = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;

/**
 * Normalizes a shop input ("my-store" or "my-store.myshopify.com") to "my-store.myshopify.com".
 * Returns null for anything that is not a plain *.myshopify.com host, so a caller-supplied
 * domain can never point an Admin API request (and its X-Shopify-Access-Token header) at a
 * server we don't control.
 */
function normalizeMyshopifyDomain(shopInput) {
  if (shopInput == null) return null;
  let shopDomain = String(shopInput).trim().toLowerCase();
  if (!shopDomain) return null;
  if (!shopDomain.includes('.')) {
    shopDomain = `${shopDomain}.myshopify.com`;
  }
  return MYSHOPIFY_DOMAIN_RE.test(shopDomain) ? shopDomain : null;
}

function getShopifyWebhookSecret() {
  return process.env.SHOPIFY_WEBHOOK_SECRET || process.env.SHOPIFY_CLIENT_SECRET || null;
}

/** "enforce" (default) rejects unsigned/invalid webhooks; "monitor" only logs them. */
function getShopifyWebhookHmacMode() {
  const mode = String(process.env.SHOPIFY_WEBHOOK_HMAC_MODE || 'enforce').trim().toLowerCase();
  return mode === 'monitor' ? 'monitor' : 'enforce';
}

/** Constant-time compare that never throws on length mismatch. */
function safeEqual(a, b) {
  const bufA = Buffer.from(String(a ?? ''), 'utf8');
  const bufB = Buffer.from(String(b ?? ''), 'utf8');
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Verifies Shopify's X-Shopify-Hmac-Sha256 header: base64(HMAC-SHA256(app secret, raw body)).
 * Must use the exact raw bytes (req.rawBody, captured by express.json's verify hook in app.js).
 */
function verifyShopifyWebhookHmac(rawBody, hmacHeader, secret = getShopifyWebhookSecret()) {
  if (!secret || !hmacHeader || !rawBody || !rawBody.length) return false;
  const digest = crypto.createHmac('sha256', secret).update(rawBody).digest('base64');
  return safeEqual(digest, String(hmacHeader).trim());
}

/**
 * Express middleware for routes Shopify calls (webhooks, carrier-service rate callback).
 * Rejects requests without a valid signature or without a valid X-Shopify-Shop-Domain.
 */
function requireShopifyWebhookHmac(req, res, next) {
  const mode = getShopifyWebhookHmacMode();
  const secret = getShopifyWebhookSecret();
  const hmacHeader = req.headers['x-shopify-hmac-sha256'];
  const rawBody = Buffer.isBuffer(req.rawBody) ? req.rawBody : null;
  const shopDomain = normalizeMyshopifyDomain(req.headers['x-shopify-shop-domain']);

  let reason = null;
  if (!secret) reason = 'webhook_secret_not_configured';
  else if (!hmacHeader) reason = 'missing_hmac_header';
  else if (!rawBody) reason = 'missing_raw_body';
  else if (!verifyShopifyWebhookHmac(rawBody, hmacHeader, secret)) reason = 'invalid_hmac';
  else if (!shopDomain) reason = 'invalid_shop_domain_header';

  if (!reason) return next();

  console.warn(JSON.stringify({
    level: 'WARN',
    platform: 'shopify',
    function: 'requireShopifyWebhookHmac',
    api: req.originalUrl || req.url,
    reason,
    mode,
    shopHeaderValid: Boolean(shopDomain),
    timestamp: new Date().toISOString(),
  }));
  log('shopify webhook verification failed reason=%s mode=%s', reason, mode);

  if (mode === 'monitor') return next();
  if (reason === 'webhook_secret_not_configured') {
    return res.status(500).json({ success: false, message: 'Shopify webhook verification is not configured' });
  }
  return res.status(401).json({ success: false, message: 'Invalid Shopify webhook signature' });
}

module.exports = {
  normalizeMyshopifyDomain,
  verifyShopifyWebhookHmac,
  requireShopifyWebhookHmac,
  safeEqual,
  MYSHOPIFY_DOMAIN_RE,
};
