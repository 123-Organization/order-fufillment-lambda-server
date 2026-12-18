const axios = require('axios');
const debug = require('debug');
const finerworksService = require('../helpers/finerworks-service');
const { sendApiError } = require('../helpers/api-error');
const { logIncomingRequest } = require('../helpers/request-log');
const { validateAccountKey } = require('../validators/accountKey.validator');
const { isOrderSyncEnabled } = require('../helpers/platform-connections');
const {
  getBigcommerceConnection,
  bigcommerceAuthHeaders,
  BIGCOMMERCE_API_BASE,
} = require('./bigcommerce-auth');
const { submitBigcommerceOrderToFinerWorks } = require('./bigcommerce-orders');
const {
  WEBHOOK_SECRET_HEADER,
  buildBigcommerceOrderWebhookUrl,
  buildWebhookSecret,
  verifyWebhookSecret,
} = require('../helpers/bigcommerce-order-webhook');

const log = debug('app:bigcommerceWebhooks');

/**
 * Order sync listens to two scopes: a new order, and a status change (an order created as
 * "Awaiting Payment" is only sent to FinerWorks once it moves to a paid status).
 */
const ORDER_WEBHOOK_SCOPES = ['store/order/created', 'store/order/statusUpdated'];

const bigcommerceErrorDetail = (err) => {
  const data = err?.response?.data;
  if (!data) return null;
  if (typeof data === 'string') return data.trim().slice(0, 500) || null;
  return data.title || data.message || data.error || null;
};

function hooksUrl(connection, suffix = '') {
  return `${BIGCOMMERCE_API_BASE}/stores/${connection.store_hash}/v3/hooks${suffix}`;
}

async function listHooks(connection) {
  const resp = await axios.get(hooksUrl(connection), { headers: bigcommerceAuthHeaders(connection), timeout: 20000 });
  return Array.isArray(resp?.data?.data) ? resp.data.data : [];
}

/**
 * Ensures this account's order webhooks exist and are active: reuses a hook already pointing at
 * our destination for a scope (re-activating it and refreshing its secret header), otherwise
 * creates one. Returns { destination, webhooks: [{ id, scope }] }.
 */
async function ensureBigcommerceOrderWebhooks(account_key, connection, scopes = ORDER_WEBHOOK_SCOPES) {
  const destination = buildBigcommerceOrderWebhookUrl(account_key);
  if (!destination || !destination.toLowerCase().startsWith('https://')) {
    const err = new Error('BigCommerce webhook destination is not configured. Set BIGCOMMERCE_WEBHOOK_DESTINATION_URL or OFA_PUBLIC_API_BASE_URL (https).');
    err.status = 500;
    throw err;
  }
  const secret = buildWebhookSecret(account_key);
  if (!secret) {
    const err = new Error('Set BIGCOMMERCE_WEBHOOK_SECRET (or BIGCOMMERCE_CLIENT_SECRET) to sign BigCommerce webhooks.');
    err.status = 500;
    throw err;
  }
  const headers = { [WEBHOOK_SECRET_HEADER]: secret };
  const existing = await listHooks(connection);

  const webhooks = [];
  for (const scope of scopes) {
    const match = existing.find((h) => h?.scope === scope && h?.destination === destination);
    const body = { scope, destination, is_active: true, headers };
    const resp = match
      ? await axios.put(hooksUrl(connection, `/${match.id}`), body, { headers: bigcommerceAuthHeaders(connection), timeout: 20000 })
      : await axios.post(hooksUrl(connection), body, { headers: bigcommerceAuthHeaders(connection), timeout: 20000 });
    const hook = resp?.data?.data || {};
    webhooks.push({ id: hook.id ?? match?.id ?? null, scope });
  }
  return { destination, webhooks };
}

/** Deletes the given hook ids (404 = already gone). Never throws; returns per-id results. */
async function deleteBigcommerceHooks(connection, ids) {
  const results = [];
  for (const id of ids || []) {
    if (id == null) continue;
    try {
      await axios.delete(hooksUrl(connection, `/${id}`), { headers: bigcommerceAuthHeaders(connection), timeout: 20000 });
      results.push({ id, deleted: true });
    } catch (e) {
      results.push({ id, deleted: e?.response?.status === 404, error: e?.response?.status === 404 ? null : e?.message });
    }
  }
  return results;
}

/** Used by POST /stores/order-sync (platform-order-sync.js) for platform "bigcommerce". */
async function enableBigcommerceOrderSync(account_key) {
  const connection = await getBigcommerceConnection(account_key);
  if (!connection) {
    const err = new Error('No BigCommerce connection found for this account_key. Connect BigCommerce first.');
    err.status = 400;
    throw err;
  }
  return ensureBigcommerceOrderWebhooks(account_key, connection);
}

/**
 * Removes this account's order webhooks: the stored ids, plus any hook still pointing at this
 * account's destination (covers ids that were never saved).
 */
async function disableBigcommerceOrderSync(account_key, storedIds = []) {
  const connection = await getBigcommerceConnection(account_key);
  if (!connection) return { deleted: [] };
  const destination = buildBigcommerceOrderWebhookUrl(account_key);
  let ids = [...(storedIds || [])];
  try {
    const hooks = await listHooks(connection);
    ids = [...new Set([...ids, ...hooks.filter((h) => destination && h?.destination === destination).map((h) => h.id)])];
  } catch (e) {
    log('disableBigcommerceOrderSync: listing hooks failed (deleting stored ids only): %s', e?.message);
  }
  return { deleted: await deleteBigcommerceHooks(connection, ids) };
}

/**
 * POST /bigcommerce/register-webhook — registers this account's order webhooks.
 * Body: { account_key (required), scope (optional: one scope; default both order scopes) }.
 * Prefer POST /stores/order-sync {platform: "bigcommerce", order_sync: true}, which also turns
 * the order_sync flag on (the receiver ignores orders while it is off).
 */
exports.registerBigcommerceOrderCreateWebhook = async (req, res) => {
  try {
    logIncomingRequest(log, {
      method: req.method,
      path: req.originalUrl || req.url,
      functionName: 'registerBigcommerceOrderCreateWebhook',
      accountKey: req.body?.account_key,
      body: req.body,
      query: req.query,
    });

    const account_key = String(req.body?.account_key || req.query?.account_key || '').trim();
    if (!account_key) return sendApiError(res, 400, 'Missing required parameter: account_key');

    const connection = await getBigcommerceConnection(account_key);
    if (!connection) {
      return sendApiError(res, 400, 'No BigCommerce connection found for this account_key. Connect BigCommerce first.');
    }

    const scopes = req.body?.scope ? [String(req.body.scope)] : ORDER_WEBHOOK_SCOPES;
    const result = await ensureBigcommerceOrderWebhooks(account_key, connection, scopes);

    console.log(JSON.stringify({
      level: 'INFO',
      platform: 'bigcommerce',
      method: req.method,
      api: req.originalUrl || req.url,
      function: 'registerBigcommerceOrderCreateWebhook',
      operation: 'BigCommerce webhook registered successfully',
      account_key,
      result,
      timestamp: new Date().toISOString(),
    }));
    return res.status(200).json({ success: true, ...result });
  } catch (err) {
    console.error(JSON.stringify({
      level: 'ERROR',
      platform: 'bigcommerce',
      source: err?.response ? 'bigcommerce_api' : 'lambda',
      function: 'registerBigcommerceOrderCreateWebhook',
      account_key: req.body?.account_key || req.query?.account_key || 'unknown',
      httpStatus: err?.response?.status || err?.status || null,
      message: `Failed to register BigCommerce webhook: ${err?.message || 'Unknown error'}`,
      detail: bigcommerceErrorDetail(err),
      timestamp: new Date().toISOString(),
    }));
    return sendApiError(res, err);
  }
};

/** Lists registered webhooks for a merchant's store. Expected query/body: { account_key }. */
exports.listBigcommerceWebhooks = async (req, res) => {
  try {
    const account_key = req.body?.account_key || req.query?.account_key;
    if (!account_key) {
      return sendApiError(res, 400, 'Missing required parameter: account_key');
    }
    const connection = await getBigcommerceConnection(account_key);
    if (!connection) {
      return sendApiError(res, 400, 'No BigCommerce connection found for this account_key.');
    }
    const webhooks = await listHooks(connection);
    // Custom headers carry our per-account secret; never echo them back.
    return res.status(200).json({ success: true, webhooks: webhooks.map(({ headers: _h, ...h }) => h) });
  } catch (err) {
    log('listBigcommerceWebhooks failed: %s', err?.message);
    return sendApiError(res, err);
  }
};

/** Deletes a webhook by id. Expected body/query: { account_key, webhook_id }. */
exports.deleteBigcommerceWebhook = async (req, res) => {
  try {
    const account_key = req.body?.account_key || req.query?.account_key;
    const webhook_id = req.body?.webhook_id || req.query?.webhook_id;
    if (!account_key || !webhook_id) {
      return sendApiError(res, 400, 'Missing required parameters: account_key, webhook_id');
    }
    const connection = await getBigcommerceConnection(account_key);
    if (!connection) {
      return sendApiError(res, 400, 'No BigCommerce connection found for this account_key.');
    }

    await axios.delete(hooksUrl(connection, `/${encodeURIComponent(webhook_id)}`), {
      headers: bigcommerceAuthHeaders(connection),
      timeout: 20000,
    });

    return res.status(200).json({ success: true, message: 'BigCommerce webhook deleted successfully' });
  } catch (err) {
    log('deleteBigcommerceWebhook failed: %s', err?.message);
    return sendApiError(res, err);
  }
};

/**
 * POST /webhooks/bigcommerce/order-create?account_key=... — the order webhook receiver.
 *
 * Payload: { scope, store_id, producer: "stores/{hash}", data: { type: "order", id }, hash, created_at }.
 * Checks the per-account secret header, that order sync is on and the store matches, then
 * fetches the full order and submits it to FinerWorks once it is in a paid status.
 *
 * Response codes: BigCommerce retries non-2xx deliveries and deactivates hooks that keep
 * failing, so every business outcome (ignored, skipped, rejected) answers 200 with the reason;
 * only transient failures (BigCommerce or FinerWorks unreachable) answer 503 to get a retry.
 */
exports.bigcommerceOrderCreateWebhook = async (req, res) => {
  const payload = req.body || {};
  const scope = String(payload.scope || '');
  const orderId = payload?.data?.id ?? null;
  const account_key = String(req.query?.account_key || req.query?.accountKey || '').trim();
  const baseLog = { platform: 'bigcommerce', function: 'bigcommerceOrderCreateWebhook', account_key: account_key || 'unknown', scope, order_id: orderId };
  const done = (status, body, level = 'INFO') => {
    console[level === 'ERROR' ? 'error' : 'log'](JSON.stringify({ level, ...baseLog, result: body, timestamp: new Date().toISOString() }));
    return res.status(status).json(body);
  };

  try {
    logIncomingRequest(log, {
      method: req.method,
      path: req.originalUrl || req.url,
      functionName: 'bigcommerceOrderCreateWebhook',
      accountKey: account_key,
      body: req.body,
      query: req.query,
    });

    const { valid } = validateAccountKey(account_key);
    if (!valid) return done(200, { success: false, ignored: true, message: 'Webhook URL has no valid account_key' }, 'ERROR');
    if (!verifyWebhookSecret(account_key, req.get(WEBHOOK_SECRET_HEADER))) {
      return sendApiError(res, 401, 'Invalid BigCommerce webhook secret');
    }
    if (!scope.startsWith('store/order/') || orderId == null) {
      return done(200, { success: true, ignored: true, message: `Unhandled BigCommerce webhook: ${scope || 'unknown scope'}` });
    }

    const getInformation = await finerworksService.GET_INFO({ account_key });
    const connections = getInformation?.user_account?.connections || [];
    const conn = Array.isArray(connections) ? connections.find((c) => c && c.name === 'BigCommerce') : null;
    if (!conn || !conn.id) return done(200, { success: true, ignored: true, message: 'No BigCommerce connection for this account' });
    if (!isOrderSyncEnabled(conn, 'BigCommerce')) {
      return done(200, { success: true, ignored: true, message: 'Order sync is disabled for this BigCommerce connection' });
    }

    const connection = await getBigcommerceConnection(account_key);
    const producerHash = String(payload.producer || '').replace(/^stores\//, '');
    if (producerHash && connection?.store_hash && producerHash !== connection.store_hash) {
      return done(200, { success: true, ignored: true, message: 'Webhook store does not match this account\'s BigCommerce store' }, 'ERROR');
    }

    const result = await submitBigcommerceOrderToFinerWorks({ account_key, connection, orderId });
    const { submitData: _s, ...summary } = result;
    return done(200, { success: result.status !== 'failed', ...summary }, result.status === 'failed' ? 'ERROR' : 'INFO');
  } catch (err) {
    return done(503, {
      success: false,
      retry: true,
      message: `BigCommerce order webhook failed: ${err?.message || 'Unknown error'}`,
      httpStatus: err?.response?.status || err?.status || null,
    }, 'ERROR');
  }
};

exports.ORDER_WEBHOOK_SCOPES = ORDER_WEBHOOK_SCOPES;
exports.enableBigcommerceOrderSync = enableBigcommerceOrderSync;
exports.disableBigcommerceOrderSync = disableBigcommerceOrderSync;
