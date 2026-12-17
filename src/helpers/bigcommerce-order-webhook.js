const crypto = require('crypto');
const finerworksService = require('./finerworks-service');
const { enrichOrderItemsWithProductGuids } = require('./square-order-webhook');

/**
 * BigCommerce order -> FinerWorks order mapping, shared by the order webhook receiver
 * (bigcommerce-webhooks.js) and the order APIs (bigcommerce-orders.js).
 *
 * BigCommerce V2 Orders API splits an order across three resources:
 *   GET /v2/orders/{id}                     the order (status_id, totals, customer_message, ...)
 *   GET /v2/orders/{id}/products            line items (sku, quantity, product_id, variant_id, ...)
 *   GET /v2/orders/{id}/shipping_addresses  ship-to address(es) (country_iso2, state, zip, ...)
 */

const FINERWORKS_EMPTY_PRODUCT_GUID = '00000000-0000-0000-0000-000000000000';

/**
 * BigCommerce status ids that mean "paid, ready to fulfil". Orders in any other status
 * (Incomplete 0, Pending 1, Awaiting Payment 7, Cancelled 5, Declined 6, Refunded 4, ...) are
 * not sent to FinerWorks. Override with BIGCOMMERCE_SUBMIT_STATUS_IDS (comma-separated).
 *   11 = Awaiting Fulfillment, 9 = Awaiting Shipment
 */
const DEFAULT_SUBMIT_STATUS_IDS = [11, 9];

function submitStatusIds() {
  const raw = String(process.env.BIGCOMMERCE_SUBMIT_STATUS_IDS || '').trim();
  if (!raw) return DEFAULT_SUBMIT_STATUS_IDS;
  const ids = raw.split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n));
  return ids.length ? ids : DEFAULT_SUBMIT_STATUS_IDS;
}

function isBigcommerceOrderReadyForFulfillment(order) {
  const statusId = Number(order?.status_id);
  if (!Number.isInteger(statusId)) return { ready: false, reason: 'order has no status_id' };
  if (!submitStatusIds().includes(statusId)) {
    return { ready: false, reason: `order status "${order?.status || statusId}" is not a paid/ready status (${submitStatusIds().join(', ')})` };
  }
  return { ready: true };
}

const US_STATE_CODES = {
  alabama: 'al', alaska: 'ak', arizona: 'az', arkansas: 'ar', california: 'ca', colorado: 'co',
  connecticut: 'ct', delaware: 'de', 'district of columbia': 'dc', florida: 'fl', georgia: 'ga',
  hawaii: 'hi', idaho: 'id', illinois: 'il', indiana: 'in', iowa: 'ia', kansas: 'ks', kentucky: 'ky',
  louisiana: 'la', maine: 'me', maryland: 'md', massachusetts: 'ma', michigan: 'mi', minnesota: 'mn',
  mississippi: 'ms', missouri: 'mo', montana: 'mt', nebraska: 'ne', nevada: 'nv',
  'new hampshire': 'nh', 'new jersey': 'nj', 'new mexico': 'nm', 'new york': 'ny',
  'north carolina': 'nc', 'north dakota': 'nd', ohio: 'oh', oklahoma: 'ok', oregon: 'or',
  pennsylvania: 'pa', 'rhode island': 'ri', 'south carolina': 'sc', 'south dakota': 'sd',
  tennessee: 'tn', texas: 'tx', utah: 'ut', vermont: 'vt', virginia: 'va', washington: 'wa',
  'west virginia': 'wv', wisconsin: 'wi', wyoming: 'wy', 'puerto rico': 'pr', guam: 'gu',
  'virgin islands': 'vi', 'american samoa': 'as', 'northern mariana islands': 'mp',
  'armed forces americas': 'aa', 'armed forces europe': 'ae', 'armed forces pacific': 'ap',
};

/** BigCommerce sends the full state name ("California"); FinerWorks wants the 2-letter code. */
function usStateCode(state) {
  const s = String(state || '').trim();
  if (!s) return null;
  if (/^[a-z]{2}$/i.test(s)) return s.toLowerCase();
  return US_STATE_CODES[s.toLowerCase()] || null;
}

function normalizeZipForFinerWorks(zip) {
  if (zip == null || String(zip).trim() === '') return null;
  const digits = String(zip).replace(/\D/g, '');
  const n = Number(digits);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function placeholderProductImage() {
  return {
    pixel_width: 600,
    pixel_height: 600,
    product_url_file: 'https://via.placeholder.com/150',
    product_url_thumbnail: 'https://via.placeholder.com/150',
  };
}

/** BigCommerce order ids are small integers, so prefix them to keep order_po unique across platforms. */
function buildBigcommerceOrderPo(order) {
  return order?.id != null ? `BC${String(order.id).replace(/[^A-Za-z0-9]/g, '')}` : null;
}

function isValidFinerWorksShippingCode(value) {
  const code = value != null ? String(value).trim() : '';
  return Boolean(code && code.length <= 2 && !/^[0-9a-f]{8}-/i.test(code));
}

function resolveDefaultShippingCode(shippingOptions) {
  const fromEnv = String(process.env.BIGCOMMERCE_DEFAULT_SHIPPING_CODE || '').trim();
  if (isValidFinerWorksShippingCode(fromEnv)) return fromEnv;
  const opts = shippingOptions?.shipping_options ?? shippingOptions;
  if (Array.isArray(opts)) {
    for (const opt of opts) {
      const code = opt?.shipping_code != null ? String(opt.shipping_code).trim() : String(opt?.id ?? '').trim();
      if (isValidFinerWorksShippingCode(code)) return code;
    }
  }
  return '01';
}

function testModeEnabled() {
  return String(process.env.BIGCOMMERCE_ORDER_TEST_MODE ?? 'true').trim().toLowerCase() !== 'false';
}

/**
 * Maps a BigCommerce shipping address to FinerWorks' recipient. Never invents placeholder values
 * for required fields (same discipline as the Big Cartel/TikTok transforms): anything missing
 * is listed in missingFields and the caller refuses to submit.
 */
function buildRecipientFromBigcommerceAddress(address, orderPoDisplay) {
  const a = address || {};
  const countryCode = a.country_iso2 ? String(a.country_iso2).trim().toLowerCase() : null;
  const isUs = countryCode === 'us';
  const stateCode = isUs ? usStateCode(a.state) : null;
  const zip = normalizeZipForFinerWorks(a.zip);

  const missingFields = [];
  if (!a.first_name) missingFields.push('first_name');
  if (!a.last_name) missingFields.push('last_name');
  if (!a.street_1) missingFields.push('address_1');
  if (!a.city) missingFields.push('city');
  if (!countryCode) missingFields.push('country_code');
  if (isUs && !stateCode) missingFields.push('state_code');
  if (!zip) missingFields.push('zip_postal_code');

  return {
    recipient: {
      first_name: a.first_name || null,
      last_name: a.last_name || null,
      company_name: a.company || null,
      address_1: a.street_1 || null,
      address_2: a.street_2 || null,
      address_3: null,
      city: a.city || null,
      state_code: stateCode,
      province: countryCode && !isUs ? a.state || '' : '',
      zip_postal_code: zip,
      country_code: countryCode,
      phone: a.phone || null,
      email: a.email || null,
      address_order_po: orderPoDisplay,
    },
    missingFields,
  };
}

function isFinerWorksSku(sku) {
  return sku != null && String(sku).trim().toUpperCase().startsWith('AP');
}

/**
 * Maps a BigCommerce order (+ its products and first shipping address) to FinerWorks'
 * submit-order shape. Only line items whose SKU starts with "AP" (FinerWorks products) are
 * included, like every other platform in this codebase.
 */
function transformBigcommerceOrderToFinerWorksPayload(order, products, shippingAddresses, { shippingOptions = null } = {}) {
  const orderPoDisplay = buildBigcommerceOrderPo(order);
  const address = Array.isArray(shippingAddresses) ? shippingAddresses[0] : null;
  const { recipient, missingFields } = buildRecipientFromBigcommerceAddress(address, orderPoDisplay);

  const lineItems = Array.isArray(products) ? products : [];
  const orderItems = lineItems
    .filter((li) => isFinerWorksSku(li?.sku))
    .map((li) => {
      const qty = Number(li?.quantity);
      const options = Array.isArray(li?.product_options)
        ? li.product_options.map((o) => o?.display_value).filter(Boolean).join(' / ')
        : '';
      return {
        product_order_po: orderPoDisplay,
        product_qty: Number.isFinite(qty) && qty > 0 ? Math.round(qty) : 1,
        product_sku: String(li.sku).trim(),
        product_image: placeholderProductImage(),
        product_title: [li?.name, options].filter((s) => s && String(s).trim()).join(' - ') || null,
        template: null,
        product_guid: FINERWORKS_EMPTY_PRODUCT_GUID,
        custom_data_1: li?.id != null ? String(li.id) : null, // order_product_id, used for the shipment
        custom_data_2: li?.product_id != null ? String(li.product_id) : null,
        custom_data_3: li?.variant_id != null ? String(li.variant_id) : null,
      };
    });

  return {
    order_po: orderPoDisplay,
    order_key: null,
    recipient,
    recipientMissingFields: missingFields,
    order_items: orderItems,
    shipping_code: resolveDefaultShippingCode(shippingOptions),
    ship_by_date: null,
    customs_tax_info: null,
    gift_message: order?.customer_message ? String(order.customer_message).slice(0, 500) : null,
    test_mode: testModeEnabled(),
    webhook_order_status_url: null,
    document_url: null,
    acct_number_ups: null,
    acct_number_fedex: null,
    custom_data_1: order?.id != null ? String(order.id) : null,
    custom_data_2: address?.id != null ? String(address.id) : null, // order_address_id
    custom_data_3: null,
    source: 'bigcommerce',
  };
}

function resolveApiBaseUrl() {
  return String(process.env.OFA_PUBLIC_API_BASE_URL || '').trim().replace(/\/$/, '');
}

/** FinerWorks order-status callback -> POST /api/bigcommerce/fulfill-order. */
function buildBigcommerceFulfillmentWebhookUrl({ account_key, orderNumber, orderId }) {
  const apiBase = resolveApiBaseUrl();
  if (!apiBase) return null;
  const params = new URLSearchParams({
    account_key: String(account_key),
    orderNumber: String(orderNumber || ''),
    order_id: String(orderId || ''),
  });
  return `${apiBase}/api/bigcommerce/fulfill-order?${params.toString()}`;
}

/**
 * Per-account order webhook destination. BIGCOMMERCE_WEBHOOK_DESTINATION_URL is the receiver
 * (/api/webhooks/bigcommerce/order-create); falls back to OFA_PUBLIC_API_BASE_URL.
 */
function buildBigcommerceOrderWebhookUrl(account_key) {
  const base =
    String(process.env.BIGCOMMERCE_WEBHOOK_DESTINATION_URL || '').trim() ||
    (resolveApiBaseUrl() ? `${resolveApiBaseUrl()}/api/webhooks/bigcommerce/order-create` : '');
  if (!base) return null;
  const sep = base.includes('?') ? '&' : '?';
  return `${base}${sep}account_key=${encodeURIComponent(String(account_key).trim())}`;
}

/**
 * BigCommerce webhooks are unsigned, but they echo back any custom headers set at registration.
 * Each account's webhooks carry X-OFA-Webhook-Secret = HMAC(secret, account_key), so the receiver
 * can check a delivery came from a hook we registered without storing anything extra.
 */
const WEBHOOK_SECRET_HEADER = 'x-ofa-webhook-secret';

function webhookSigningSecret() {
  return process.env.BIGCOMMERCE_WEBHOOK_SECRET || process.env.BIGCOMMERCE_CLIENT_SECRET || '';
}

function buildWebhookSecret(account_key) {
  const secret = webhookSigningSecret();
  if (!secret) return null;
  return crypto.createHmac('sha256', secret).update(String(account_key).trim()).digest('hex');
}

function verifyWebhookSecret(account_key, headerValue) {
  const expected = buildWebhookSecret(account_key);
  if (!expected || !headerValue) return false;
  const a = Buffer.from(String(headerValue));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** true / false, or null when FinerWorks couldn't be asked (then the caller submits anyway). */
async function isAlreadyInFinerWorks(orderPo, account_key) {
  try {
    const r = await finerworksService.GET_ORDER_STATUS({ order_pos: [orderPo], account_key });
    return Array.isArray(r?.orders) && r.orders.some((o) => String(o?.order_po || '') === String(orderPo));
  } catch (e) {
    if (e?.response?.status === 404) return false;
    return null;
  }
}

module.exports = {
  FINERWORKS_EMPTY_PRODUCT_GUID,
  WEBHOOK_SECRET_HEADER,
  submitStatusIds,
  isBigcommerceOrderReadyForFulfillment,
  usStateCode,
  buildBigcommerceOrderPo,
  isFinerWorksSku,
  transformBigcommerceOrderToFinerWorksPayload,
  enrichOrderItemsWithProductGuids,
  buildBigcommerceFulfillmentWebhookUrl,
  buildBigcommerceOrderWebhookUrl,
  buildWebhookSecret,
  verifyWebhookSecret,
  isAlreadyInFinerWorks,
};
