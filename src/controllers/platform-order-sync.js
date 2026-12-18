const axios = require('axios');
const crypto = require('crypto');
const finerworksService = require('../helpers/finerworks-service');
const { validateAccountKey } = require('../validators/accountKey.validator');
const {
  connectionNameFromPlatform,
  normalizePlatform,
  parseConnectionData,
  cloneConnections,
  findConnectionIndex,
  isOrderSyncEnabled,
} = require('../helpers/platform-connections');
const {
  listSquarespaceWebhookSubscriptions,
  createSquarespaceWebhookSubscription,
  deleteSquarespaceWebhookSubscription,
  findOrderCreateSubscription,
} = require('../helpers/squarespace-webhook-api');
const {
  listShopifyWebhooks,
  createShopifyWebhookSubscription,
  deleteShopifyWebhook,
  findOrdersCreateWebhook,
  resolveShopifyCredentials,
  normalizeShopDomain,
} = require('../helpers/shopify-webhook-api');
const {
  fetchSquarespaceOrderById,
  transformSquarespaceOrderToFinerWorksPayload,
  enrichOrderItemsWithProductGuids,
  buildSquarespaceFulfillmentWebhookUrl,
} = require('../helpers/squarespace-order-webhook');
const {
  SQUARE_ORDER_SYNC_EVENT_TYPES,
  getSquareWebhookAccessToken,
  listSquareWebhookSubscriptions,
  createSquareWebhookSubscription,
  updateSquareWebhookSubscription,
  findOrderSyncSubscription,
  subscriptionHasEventTypes,
} = require('../helpers/square-webhook-api');
const {
  buildSquareCatalogSkuMap,
  transformSquareOrderToFinerWorksPayload,
  enrichOrderItemsWithProductGuids: enrichSquareOrderItemsWithProductGuids,
  buildSquareFulfillmentWebhookUrl,
} = require('../helpers/square-order-webhook');
const { findAccountKeyBySquareMerchantId } = require('../helpers/square-accounts-dynamo');
const { getSquareBaseUrl } = require('./square-auth');
const { resolveSquareAuth, summarizeSquareHttpError } = require('./square-products');
const { createSquareAuthRetry, fetchSquareOrderById } = require('./square-orders');
const { generateTiktokSign, getTiktokAppKey, getTiktokAppSecret } = require('./tiktok-auth');
const { resolveTiktokShopAuth, tiktokShopCall, summarizeTiktokHttpError } = require('./tiktok-products');
const {
  transformTiktokOrderToFinerWorksPayload,
  enrichOrderItemsWithProductGuids: enrichTiktokOrderItemsWithProductGuids,
  buildTiktokFulfillmentWebhookUrl,
  buildTiktokOrderWebhookUrl,
} = require('../helpers/tiktok-order-webhook');
const { resolveBigcartelAuth, bigcartelApiCall, summarizeBigcartelHttpError, flattenJsonApiResource, resolveLineItemSkus } = require('./bigcartel-orders');
const { getBigcartelClientSecret } = require('./bigcartel-auth');
const {
  transformBigcartelOrderToFinerWorksPayload,
  enrichOrderItemsWithProductGuids: enrichBigcartelOrderItemsWithProductGuids,
  buildBigcartelFulfillmentWebhookUrl,
  buildBigcartelOrderWebhookUrl,
} = require('../helpers/bigcartel-order-webhook');
const { resolveEbayAuth } = require('./ebay-auth');
const { enableBigcommerceOrderSync, disableBigcommerceOrderSync } = require('./bigcommerce-webhooks');
const { createEbayOrderSubscription, deleteEbayOrderSubscription } = require('../helpers/ebay-notifications');
const { putEbayAccount, updateEbayAccountByAccountKey } = require('../helpers/ebay-accounts-dynamo');
const debug = require('debug');
const { sendApiError } = require('../helpers/api-error');
const log = debug('app:platformOrderSync');

const SUPPORTED_PLATFORMS = ['squarespace', 'wix', 'shopify', 'square', 'tiktok', 'bigcartel', 'ebay', 'bigcommerce'];
const TIKTOK_ORDER_SYNC_EVENT_TYPE = 'ORDER_STATUS_CHANGE';

const SHOPIFY_ORDER_CREATE_WEBHOOK = {
  topic: 'order/create',
  address:
    'https://d7z22w3j4h.execute-api.us-east-1.amazonaws.com/Prod/api/webhooks/webhooks/orders-create',
  format: 'json',
};

async function refreshSquarespaceAccessToken(account_key, squarespaceData) {
  const refresh_token = squarespaceData?.refresh_token;
  if (!refresh_token) {
    const err = new Error('Squarespace refresh_token missing; reconnect the store');
    err.status = 400;
    throw err;
  }

  const clientId = process.env.SQUARESPACE_CLIENT_ID;
  const clientSecret = process.env.SQUARESPACE_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    const err = new Error('Squarespace OAuth credentials not configured');
    err.status = 500;
    throw err;
  }

  const tokenUrl = 'https://login.squarespace.com/api/1/login/oauth/provider/tokens';
  const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
  const tokenResp = await axios.post(
    tokenUrl,
    {
      grant_type: 'refresh_token',
      refresh_token: String(refresh_token).trim(),
    },
    {
      headers: {
        Authorization: `Basic ${basicAuth}`,
        'Content-Type': 'application/json',
        'User-Agent': process.env.SQUARESPACE_USER_AGENT || 'ofa-node',
      },
      timeout: 20000,
    }
  );

  const tokenData = tokenResp?.data || {};
  if (!tokenData?.access_token) {
    const err = new Error('Token refresh succeeded but access_token missing');
    err.status = 400;
    throw err;
  }

  const getInformation = await finerworksService.GET_INFO({ account_key });
  const connections = cloneConnections(getInformation?.user_account?.connections);
  const idx = findConnectionIndex(connections, 'Squarespace');
  if (idx === -1) {
    const err = new Error('Squarespace connection not found');
    err.status = 400;
    throw err;
  }

  const merged = {
    ...squarespaceData,
    ...tokenData,
    refresh_token: tokenData.refresh_token || refresh_token,
  };

  connections[idx] = {
    ...connections[idx],
    name: 'Squarespace',
    id: tokenData.access_token,
    data: JSON.stringify(merged),
  };

  await finerworksService.UPDATE_INFO({ account_key, connections });
  return { accessToken: tokenData.access_token, connections, connectionIndex: idx, data: merged };
}

async function getSquarespaceAccessToken(account_key) {
  const getInformation = await finerworksService.GET_INFO({ account_key });
  const connections = getInformation?.user_account?.connections || [];
  const idx = findConnectionIndex(connections, 'Squarespace');
  if (idx === -1) {
    const err = new Error('Squarespace connection not found');
    err.status = 400;
    throw err;
  }

  const conn = connections[idx];
  const data = parseConnectionData(conn);
  const accessToken =
    data.access_token != null
      ? String(data.access_token).trim()
      : conn.id != null
        ? String(conn.id).trim()
        : '';

  if (!accessToken) {
    const err = new Error('Squarespace access token missing');
    err.status = 400;
    throw err;
  }

  return { accessToken, data, connection: conn };
}

async function withSquarespaceAccessToken(account_key, fn) {
  let { accessToken, data } = await getSquarespaceAccessToken(account_key);
  try {
    return await fn(accessToken, data);
  } catch (err) {
    const status = err?.response?.status;
    if (status !== 401 && status !== 403) throw err;
    const refreshed = await refreshSquarespaceAccessToken(account_key, data);
    accessToken = refreshed.accessToken;
    data = refreshed.data;
    return fn(accessToken, data);
  }
}

function buildSquareOrderWebhookUrl() {
  const apiBase = String(
    process.env.SQUARE_ORDER_CREATE_WEBHOOK_URL || process.env.OFA_PUBLIC_API_BASE_URL || ''
  )
    .trim()
    .replace(/\/$/, '');
  if (!apiBase) {
    return null;
  }
  // No account_key in the URL: the subscription is shared by all merchants of the app;
  // the receiver resolves the tenant from the event's merchant_id.
  return `${apiBase}/api/webhooks/square/order-create`;
}

/**
 * Square webhook subscriptions are application-level (one subscription receives payment events
 * for every merchant that authorized the app), so enabling ensures the shared subscription
 * exists/is enabled with the payment.created/payment.updated event types (OFA only wants PAID
 * orders — see SQUARE_ORDER_SYNC_EVENT_TYPES). Per-tenant on/off is the order_sync flag checked
 * by the receiver — which is also why disabling a single tenant must NOT delete the subscription.
 */
async function enableSquareOrderSync() {
  const endpointUrl = buildSquareOrderWebhookUrl();
  if (!endpointUrl || !endpointUrl.toLowerCase().startsWith('https://')) {
    const err = new Error(
      'Square order webhook URL is not configured. Set SQUARE_ORDER_CREATE_WEBHOOK_URL or OFA_PUBLIC_API_BASE_URL (https).'
    );
    err.status = 500;
    throw err;
  }

  const webhookToken = getSquareWebhookAccessToken();
  if (!webhookToken) {
    const err = new Error(
      'Square webhook credentials not configured. Set SQUARE_WEBHOOK_ACCESS_TOKEN (application personal access token).'
    );
    err.status = 500;
    throw err;
  }

  const existing = await listSquareWebhookSubscriptions(webhookToken);
  let webhookSubscription = findOrderSyncSubscription(existing, endpointUrl);

  if (!webhookSubscription) {
    webhookSubscription = await createSquareWebhookSubscription(webhookToken, {
      notificationUrl: endpointUrl,
      eventTypes: SQUARE_ORDER_SYNC_EVENT_TYPES,
      name: 'OFA order sync',
    });
  } else if (
    webhookSubscription.enabled === false ||
    !subscriptionHasEventTypes(webhookSubscription, SQUARE_ORDER_SYNC_EVENT_TYPES)
  ) {
    // Upgrades legacy order.created subscriptions to the payment event types in place.
    webhookSubscription =
      (await updateSquareWebhookSubscription(webhookToken, webhookSubscription.id, {
        enabled: true,
        event_types: SQUARE_ORDER_SYNC_EVENT_TYPES,
      })) || webhookSubscription;
  }

  return { endpointUrl, webhookSubscription };
}

function validateShopifyShopDomain(storeName) {
  const shopDomain = normalizeShopDomain(storeName);
  if (!shopDomain || !shopDomain.match(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/)) {
    const err = new Error('Invalid storeName. Expected shopname or shopname.myshopify.com');
    err.status = 400;
    throw err;
  }
  return shopDomain;
}

function parseOrderSyncFlag(value) {
  if (typeof value === 'boolean') return value;
  if (value === 1 || value === '1' || value === 'true') return true;
  if (value === 0 || value === '0' || value === 'false') return false;
  return null;
}

function buildSquarespaceOrderWebhookUrl(account_key) {
  const apiBase = String(process.env.SQUARESPACE_ORDER_CREATE_WEBHOOK_URL || '')
    .trim()
    .replace(/\/$/, '');
  if (!apiBase) {
    return null;
  }
  return `${apiBase}/api/webhooks/squarespace/order-create?account_key=${encodeURIComponent(account_key)}`;
}

async function enableSquarespaceOrderSync(account_key) {
  const endpointUrl = buildSquarespaceOrderWebhookUrl(account_key);
  if (!endpointUrl || !endpointUrl.toLowerCase().startsWith('https://')) {
    const err = new Error(
      'Squarespace order webhook URL is not configured. Set SQUARESPACE_ORDER_CREATE_WEBHOOK_URL or OFA_PUBLIC_API_BASE_URL (https).'
    );
    err.status = 500;
    throw err;
  }

  let webhookSubscription = null;

  await withSquarespaceAccessToken(account_key, async (accessToken) => {
    const existing = await listSquarespaceWebhookSubscriptions(accessToken);
    webhookSubscription = findOrderCreateSubscription(existing, endpointUrl);

    if (!webhookSubscription) {
      webhookSubscription = await createSquarespaceWebhookSubscription(accessToken, {
        endpointUrl,
        topics: ['order.create'],
      });
    }
  });

  return { endpointUrl, webhookSubscription };
}

async function disableSquarespaceOrderSync(account_key, subscriptionId) {
  if (!subscriptionId) return;

  await withSquarespaceAccessToken(account_key, async (accessToken) => {
    await deleteSquarespaceWebhookSubscription(accessToken, subscriptionId);
  });
}

/**
 * TikTok Shop webhooks are registered per-shop (shop_cipher, like every other shop-scoped
 * Open API call) rather than app-level like Square's, so enable/disable PUT/DELETE
 * /event/202309/webhooks directly against the account's authorized shop — no shared
 * subscription bookkeeping needed. account_key rides in the webhook URL query string since
 * TikTok's ORDER_STATUS_CHANGE payload carries shop_id, not account_key.
 */
async function enableTiktokOrderSync(account_key) {
  const endpointUrl = buildTiktokOrderWebhookUrl(account_key);
  if (!endpointUrl || !endpointUrl.toLowerCase().startsWith('https://')) {
    const err = new Error(
      'TikTok order webhook URL is not configured. Set TIKTOK_ORDER_CREATE_WEBHOOK_URL (https).'
    );
    err.status = 500;
    throw err;
  }

  const { accessToken, shopCipher } = await resolveTiktokShopAuth({ account_key });
  const r = await tiktokShopCall({
    method: 'PUT',
    path: '/event/202309/webhooks',
    accessToken,
    shopCipher,
    body: { address: endpointUrl, event_type: TIKTOK_ORDER_SYNC_EVENT_TYPE },
  });
  if (r.status < 200 || r.status >= 300 || r.data?.code !== 0) {
    const err = new Error('Failed to register TikTok Shop order webhook');
    err.status = r.status >= 400 ? r.status : 502;
    err.data = summarizeTiktokHttpError({ response: r });
    throw err;
  }

  return { endpointUrl, shopCipher };
}

async function disableTiktokOrderSync(account_key, shopCipherHint) {
  const { accessToken, shopCipher } = await resolveTiktokShopAuth(
    shopCipherHint ? { account_key, shop_cipher: shopCipherHint } : { account_key }
  );
  const r = await tiktokShopCall({
    method: 'DELETE',
    path: '/event/202309/webhooks',
    accessToken,
    shopCipher,
    body: { event_type: TIKTOK_ORDER_SYNC_EVENT_TYPE },
  });
  if (r.status < 200 || r.status >= 300 || r.data?.code !== 0) {
    const err = new Error('Failed to remove TikTok Shop order webhook');
    err.status = r.status >= 400 ? r.status : 502;
    err.data = summarizeTiktokHttpError({ response: r });
    throw err;
  }
}

const BIGCARTEL_ORDER_EVENT_TYPES = ['order.created', 'order.updated'];

/**
 * UNCONFIRMED, flagged for live testing before go-live (see bigcartel-orders.js and
 * bigcartel-order-webhook.js header comments for the same caveat): the registration
 * endpoint/body shape below (POST /v1/webhooks, {url, events}) and the signature scheme
 * verified in bigcartelOrderWebhook below (X-Webhook-Signature, HMAC-SHA256) both come from
 * one third-party integration guide, not Big Cartel's own docs, which don't document webhook
 * registration in the publicly fetchable portion of their docs. Built against the best
 * available source rather than skipped, per explicit sign-off — needs verification against a
 * real Big Cartel app before any account relies on it for production order sync.
 */
async function enableBigcartelOrderSync(account_key) {
  const endpointUrl = buildBigcartelOrderWebhookUrl(account_key);
  if (!endpointUrl || !endpointUrl.toLowerCase().startsWith('https://')) {
    const err = new Error(
      'Big Cartel order webhook URL is not configured. Set BIGCARTEL_ORDER_CREATE_WEBHOOK_URL or OFA_PUBLIC_API_BASE_URL (https).'
    );
    err.status = 500;
    throw err;
  }

  const { accessToken, accountId } = await resolveBigcartelAuth({ account_key });
  const r = await bigcartelApiCall({
    method: 'POST',
    path: `/v1/accounts/${accountId}/webhooks`,
    accessToken,
    body: { data: { type: 'webhooks', attributes: { url: endpointUrl, events: BIGCARTEL_ORDER_EVENT_TYPES } } },
  });
  if (r.status < 200 || r.status >= 300) {
    const summary = summarizeBigcartelHttpError({ response: r });
    const err = new Error(`Failed to register Big Cartel order webhook: ${summary.message}`);
    err.status = r.status >= 400 ? r.status : 502;
    err.data = summary;
    throw err;
  }

  const webhookId = r.data?.data?.id || null;
  return { endpointUrl, webhookId };
}

async function disableBigcartelOrderSync(account_key, webhookId) {
  if (!webhookId) return;
  const { accessToken, accountId } = await resolveBigcartelAuth({ account_key });
  const r = await bigcartelApiCall({
    method: 'DELETE',
    path: `/v1/accounts/${accountId}/webhooks/${encodeURIComponent(webhookId)}`,
    accessToken,
  });
  if (r.status !== 404 && (r.status < 200 || r.status >= 300)) {
    const summary = summarizeBigcartelHttpError({ response: r });
    const err = new Error(`Failed to remove Big Cartel order webhook: ${summary.message}`);
    err.status = r.status >= 400 ? r.status : 502;
    err.data = summary;
    throw err;
  }
}

/**
 * eBay order sync = two paths that both end in the same idempotent submit:
 *  1. Notification subscription (EBAY_ORDER_NOTIFICATION_TOPIC) for near-real-time delivery —
 *     best effort: if the topic isn't available to the app, sync still works through path 2.
 *  2. The scheduled order check (runEbayOrderPollJob) for every registry row with order_sync on.
 */
async function enableEbayOrderSync(account_key, existingData) {
  const { accessToken } = await resolveEbayAuth(account_key);
  let subscriptionId = existingData.notification_subscription_id || null;
  let warning = null;
  try {
    const sub = await createEbayOrderSubscription(accessToken);
    subscriptionId = sub.subscriptionId || subscriptionId;
  } catch (subErr) {
    warning = `eBay order notifications not enabled (${subErr?.data?.message || subErr?.message}); orders will be picked up by the scheduled order check instead.`;
    log('enableEbayOrderSync: %s', warning);
  }
  await putEbayAccount({
    id: crypto.randomUUID(),
    account_key,
    ebay_user_id: existingData.ebay_user_id || null,
    ebay_username: existingData.ebay_username || null,
    order_sync: true,
    notification_subscription_id: subscriptionId,
  });
  return { subscriptionId, warning };
}

async function disableEbayOrderSync(account_key, existingData) {
  if (existingData.notification_subscription_id) {
    try {
      const { accessToken } = await resolveEbayAuth(account_key);
      await deleteEbayOrderSubscription(accessToken, existingData.notification_subscription_id);
    } catch (subErr) {
      log('disableEbayOrderSync: subscription delete failed (continuing): %s', subErr?.message);
    }
  }
  await updateEbayAccountByAccountKey(account_key, { order_sync: false, notification_subscription_id: null });
}

async function enableShopifyOrderSync(req, existingData) {
  const { storeName, access_token } = resolveShopifyCredentials(req.body, null, existingData);
  const { topic, address, format } = SHOPIFY_ORDER_CREATE_WEBHOOK;

  if (!storeName || !access_token) {
    const err = new Error(
      'Missing required parameters for Shopify order sync: storeName and access_token'
    );
    err.status = 400;
    throw err;
  }

  const shopDomain = validateShopifyShopDomain(storeName);
  const listed = await listShopifyWebhooks(access_token, shopDomain);
  let matched = findOrdersCreateWebhook(listed.webhooks, address);
  let createdSubscription = null;

  if (!matched) {
    createdSubscription = await createShopifyWebhookSubscription(access_token, shopDomain, {
      topic,
      address,
      format,
    });
    const relisted = await listShopifyWebhooks(access_token, shopDomain);
    matched = findOrdersCreateWebhook(relisted.webhooks, address);
  }

  if (!matched?.id) {
    const err = new Error(
      'Shopify order create webhook was registered but could not be found in webhook list'
    );
    err.status = 502;
    throw err;
  }

  return {
    shopDomain,
    endpointUrl: address,
    webhook: matched,
    webhookSubscription: createdSubscription?.webhookSubscription || null,
    message: createdSubscription
      ? 'Shopify orders/create webhook registered successfully'
      : 'Shopify orders/create webhook already registered',
  };
}

async function disableShopifyOrderSync(req, existingConn, existingData) {
  const { storeName, access_token } = resolveShopifyCredentials(
    req.body,
    existingConn,
    existingData
  );

  if (!storeName || !access_token) {
    const err = new Error(
      'Missing Shopify credentials. Provide storeName and access_token, or ensure they are stored on the Shopify connection.'
    );
    err.status = 400;
    throw err;
  }

  const shopDomain = validateShopifyShopDomain(storeName);
  const endpointUrl = SHOPIFY_ORDER_CREATE_WEBHOOK.address;

  const listed = await listShopifyWebhooks(access_token, shopDomain);
  const matched =
    findOrdersCreateWebhook(listed.webhooks, endpointUrl) ||
    findOrdersCreateWebhook(listed.webhooks, null);

  if (!matched?.id) {
    const err = new Error('No Shopify orders/create webhook found to delete');
    err.status = 404;
    throw err;
  }

  await deleteShopifyWebhook(access_token, shopDomain, matched.id);

  return {
    shopDomain,
    deletedWebhookId: String(matched.id),
    topic: matched.topic,
    address: matched.address,
    message: 'Shopify orders/create webhook deleted successfully',
  };
}

function applyOrderSyncToConnection(conn, order_sync, dataPatch = {}) {
  const existingData = parseConnectionData(conn);
  // Support legacy connections that stored order_sync on the connection root.
  if (conn.order_sync !== undefined && existingData.order_sync === undefined) {
    existingData.order_sync = conn.order_sync;
  }

  const nextData = { ...existingData, ...dataPatch, order_sync };

  if (order_sync === false) {
    delete nextData.webhook_subscription_id;
    delete nextData.webhook_subscription_secret;
    delete nextData.order_create_webhook_url;
    delete nextData.webhook_id;
    delete nextData.shopify_webhook_id;
    delete nextData.shop_domain;
    delete nextData.storeName;
  }

  const { order_sync: _removed, ...connWithoutRootFlag } = conn;
  return {
    ...connWithoutRootFlag,
    name: conn.name,
    id: conn.id,
    data: JSON.stringify(nextData),
  };
}

/**
 * Toggle automatic order push for a connected store.
 *
 * Body:
 * - account_key (required, uuid)
 * - platform (required): squarespace | wix | shopify
 * - order_sync (required boolean): true to enable, false to disable
 *
 * Squarespace: registers/deletes order.create webhook subscription and persists order_sync inside connection.data (JSON).
 * Shopify: registers/deletes orders/create webhook (requires storeName and access_token; webhook URL is fixed).
 * Wix: updates order_sync inside connection.data only (no webhook registration).
 * Square: ensures the app-level payment.created/payment.updated webhook subscription exists on
 *   enable (orders are pushed to OFA only once paid); disable only flips order_sync (the
 *   subscription is shared across all merchants, so it is never deleted).
 * TikTok Shop: registers/deletes a per-shop ORDER_STATUS_CHANGE webhook subscription.
 * Big Cartel: registers/deletes a per-account order.created/order.updated webhook (best-effort
 *   — see bigcartel-order-webhook.js for the confidence caveat on this platform's webhook API).
 * eBay: subscribes the seller to the order notification topic (best effort) and flags the
 *   account for the scheduled eBay order check; disable removes both.
 * BigCommerce: registers/removes the store's store/order/created + store/order/statusUpdated
 *   webhooks (per account; orders are sent to FinerWorks once they reach a paid status).
 */
exports.setPlatformOrderSync = async (req, res) => {
  try {
    const account_key =
      req.body?.account_key ||
      req.body?.accountKey ||
      req.query?.account_key ||
      req.query?.accountKey;
    const platform = req.body?.platform || req.query?.platform;
    const order_sync = parseOrderSyncFlag(
      req.body?.order_sync ?? req.body?.orderSync ?? req.query?.order_sync ?? req.query?.orderSync
    );

    const { valid, error } = validateAccountKey(account_key);
    if (!valid) {
      return sendApiError(res, 400, error.message);
    }

    const trimmedKey = String(account_key).trim();
    const platformNorm = normalizePlatform(platform);
    const connectionName = connectionNameFromPlatform(platform);
    if (!connectionName || !SUPPORTED_PLATFORMS.includes(platformNorm)) {
      return sendApiError(
        res,
        400,
        `Invalid platform. Expected one of: ${SUPPORTED_PLATFORMS.join(', ')}`
      );
    }

    if (order_sync === null) {
      return sendApiError(res, 400, 'Missing or invalid order_sync. Expected boolean true/false.');
    }

    const getInformation = await finerworksService.GET_INFO({ account_key: trimmedKey });
    const connections = cloneConnections(getInformation?.user_account?.connections);
    const idx = findConnectionIndex(connections, connectionName);

    if (idx === -1) {
      return sendApiError(res, 400, `${connectionName} connection not found for this account`);
    }

    const existingConn = connections[idx];
    const existingData = parseConnectionData(existingConn);
    let webhookSubscription = null;
    let shopifyWebhookResult = null;
    let syncMessage = null;

    if (connectionName === 'Squarespace') {
      if (order_sync) {
        const result = await enableSquarespaceOrderSync(trimmedKey);
        webhookSubscription = result.webhookSubscription;
        syncMessage = 'Squarespace order.create webhook registered successfully';
        connections[idx] = applyOrderSyncToConnection(existingConn, true, {
          webhook_subscription_id:
            webhookSubscription?.id || existingData.webhook_subscription_id || null,
          webhook_subscription_secret:
            webhookSubscription?.secret || existingData.webhook_subscription_secret || null,
          order_create_webhook_url: result.endpointUrl,
        });
      } else {
        const subscriptionId = existingData.webhook_subscription_id || null;
        await disableSquarespaceOrderSync(trimmedKey, subscriptionId);
        syncMessage = 'Squarespace order.create webhook removed and order sync disabled';
        connections[idx] = applyOrderSyncToConnection(existingConn, false);
      }
    } else if (connectionName === 'Shopify') {
      if (order_sync) {
        shopifyWebhookResult = await enableShopifyOrderSync(req, existingData);
        syncMessage = shopifyWebhookResult.message;
        const { access_token } = resolveShopifyCredentials(req.body, existingConn, existingData);
        connections[idx] = applyOrderSyncToConnection(existingConn, true, {
          shop_domain: shopifyWebhookResult.shopDomain,
          storeName: shopifyWebhookResult.shopDomain,
          order_create_webhook_url: shopifyWebhookResult.endpointUrl,
          webhook_id: shopifyWebhookResult.webhook?.id || null,
          shopify_webhook_id: shopifyWebhookResult.webhook?.id || null,
          ...(access_token ? { access_token } : {}),
        });
        if (access_token) {
          connections[idx].id = access_token;
        }
        webhookSubscription = shopifyWebhookResult.webhookSubscription;
      } else {
        shopifyWebhookResult = await disableShopifyOrderSync(req, existingConn, existingData);
        syncMessage = shopifyWebhookResult.message;
        connections[idx] = applyOrderSyncToConnection(existingConn, false);
      }
    } else if (connectionName === 'Square') {
      if (order_sync) {
        const result = await enableSquareOrderSync();
        webhookSubscription = result.webhookSubscription;
        syncMessage = 'Square payment webhook registered successfully (orders sync to OFA when paid)';
        connections[idx] = applyOrderSyncToConnection(existingConn, true, {
          webhook_subscription_id:
            webhookSubscription?.id || existingData.webhook_subscription_id || null,
          webhook_subscription_secret:
            webhookSubscription?.signature_key ||
            existingData.webhook_subscription_secret ||
            null,
          order_create_webhook_url: result.endpointUrl,
        });
      } else {
        // App-level subscription stays registered for other merchants; the receiver
        // ignores events for tenants whose order_sync flag is off.
        syncMessage = 'Square order sync disabled';
        connections[idx] = applyOrderSyncToConnection(existingConn, false);
      }
    } else if (connectionName === 'TikTok Shop') {
      if (order_sync) {
        const result = await enableTiktokOrderSync(trimmedKey);
        syncMessage = 'TikTok Shop order webhook registered successfully';
        connections[idx] = applyOrderSyncToConnection(existingConn, true, {
          order_create_webhook_url: result.endpointUrl,
          shop_cipher: result.shopCipher,
        });
      } else {
        await disableTiktokOrderSync(trimmedKey, existingData.shop_cipher || null);
        syncMessage = 'TikTok Shop order webhook removed and order sync disabled';
        connections[idx] = applyOrderSyncToConnection(existingConn, false);
      }
    } else if (connectionName === 'Big Cartel') {
      if (order_sync) {
        const result = await enableBigcartelOrderSync(trimmedKey);
        syncMessage = 'Big Cartel order webhook registered successfully (best-effort — see docs caveat)';
        connections[idx] = applyOrderSyncToConnection(existingConn, true, {
          order_create_webhook_url: result.endpointUrl,
          webhook_id: result.webhookId,
        });
      } else {
        await disableBigcartelOrderSync(trimmedKey, existingData.webhook_id || null);
        syncMessage = 'Big Cartel order webhook removed and order sync disabled';
        connections[idx] = applyOrderSyncToConnection(existingConn, false);
      }
    } else if (connectionName === 'BigCommerce') {
      if (order_sync) {
        const result = await enableBigcommerceOrderSync(trimmedKey);
        syncMessage = 'BigCommerce order webhooks registered successfully (orders sync to OFA once paid)';
        connections[idx] = applyOrderSyncToConnection(existingConn, true, {
          order_create_webhook_url: result.destination,
          bigcommerce_webhook_ids: result.webhooks.map((w) => w.id).filter((id) => id != null),
        });
      } else {
        await disableBigcommerceOrderSync(trimmedKey, existingData.bigcommerce_webhook_ids || []);
        syncMessage = 'BigCommerce order webhooks removed and order sync disabled';
        connections[idx] = applyOrderSyncToConnection(existingConn, false, { bigcommerce_webhook_ids: null });
      }
    } else if (connectionName === 'eBay') {
      if (order_sync) {
        const result = await enableEbayOrderSync(trimmedKey, existingData);
        syncMessage = result.warning || 'eBay order sync enabled (order notifications + scheduled order check)';
        connections[idx] = applyOrderSyncToConnection(existingConn, true, {
          notification_subscription_id: result.subscriptionId || null,
        });
      } else {
        await disableEbayOrderSync(trimmedKey, existingData);
        syncMessage = 'eBay order sync disabled';
        connections[idx] = applyOrderSyncToConnection(existingConn, false, { notification_subscription_id: null });
      }
    } else {
      connections[idx] = applyOrderSyncToConnection(existingConn, order_sync);
      syncMessage = order_sync
        ? `${connectionName} order sync enabled`
        : `${connectionName} order sync disabled`;
    }

    await finerworksService.UPDATE_INFO({
      account_key: trimmedKey,
      connections,
    });

    const successLog = JSON.stringify({
      level: 'INFO',
      platform: platformNorm || 'unknown',
      method: req.method,
      api: req.originalUrl || req.url,
      function: 'setPlatformOrderSync',
      operation: syncMessage || 'Platform order sync updated',
      account_key: req.body?.account_key || req.query?.account_key || 'unknown',
      result: { order_sync, platform: platformNorm },
      timestamp: new Date().toISOString()
    });
    console.log(successLog);
    log('Success in setPlatformOrderSync: %s', successLog);
    return res.status(200).json({
      success: true,
      message: syncMessage,
      platform: platformNorm,
      order_sync,
      connection: connections[idx],
      ...(webhookSubscription ? { webhookSubscription } : {}),
      ...(shopifyWebhookResult?.webhook ? { shopifyWebhook: shopifyWebhookResult.webhook } : {}),
      ...(shopifyWebhookResult?.deletedWebhookId
        ? { deletedWebhookId: shopifyWebhookResult.deletedWebhookId }
        : {}),
    });
  } catch (err) {
    const isSquarespaceError = err?.response?.config?.url?.includes('squarespace') || err?.config?.url?.includes('squarespace');
    const isShopifyError = err?.response?.config?.url?.includes('myshopify.com') || err?.config?.url?.includes('myshopify.com');
    const isFinerworksError = err?.response?.config?.url?.includes('finerworks.com') || err?.config?.url?.includes('finerworks.com');
    const isWixError = err?.response?.config?.url?.includes('wixapis.com') || err?.config?.url?.includes('wixapis.com');
    // 'squareup' (not 'squareup.com') so the sandbox host connect.squareupsandbox.com also matches.
    const isSquareError = err?.response?.config?.url?.includes('squareup') || err?.config?.url?.includes('squareup');
    const isTiktokError = err?.response?.config?.url?.includes('tiktok') || err?.config?.url?.includes('tiktok');
    const isBigcartelError = err?.response?.config?.url?.includes('bigcartel') || err?.config?.url?.includes('bigcartel');
    const isEbayError = /ebay\.com/i.test(err?.response?.config?.url || err?.config?.url || '');
    const isBigcommerceError = /bigcommerce\.com/i.test(err?.response?.config?.url || err?.config?.url || '');
    const errorSource = isBigcommerceError ? 'bigcommerce_api' : isEbayError ? 'ebay_api' : isSquarespaceError ? 'squarespace_api' : (isShopifyError ? 'shopify_api' : (isWixError ? 'wix_api' : (isSquareError ? 'square_api' : (isTiktokError ? 'tiktok_api' : (isBigcartelError ? 'bigcartel_api' : (isFinerworksError ? 'finerworks_api' : 'lambda'))))));
    const errorJson = JSON.stringify({
      level: 'ERROR',
      platform: req.body?.platform || req.query?.platform || 'unknown',
      source: errorSource,
      function: 'setPlatformOrderSync',
      account_key: req.body?.account_key || req.query?.account_key || 'unknown',
      httpStatus: err?.response?.status || null,
      message: `Failed to set platform order sync: ${err?.message || 'Unknown error'}`,
      detail: err?.data || err?.response?.data?.message || err?.response?.data?.error || null,
      timestamp: new Date().toISOString()
    });
    console.error(errorJson);
    log('Formatted error in setPlatformOrderSync: %s', errorJson);
    return sendApiError(res, err);
  }
};

/**
 * Squarespace order.create webhook receiver (registered when order_sync is enabled).
 * Query: account_key
 *
 * Webhook body only includes orderId — full order is loaded from Squarespace, mapped to FinerWorks,
 * and submitted with test_mode=true, source=squarespace, and fulfillment callback URL attached.
 */
exports.squarespaceOrderCreateWebhook = async (req, res) => {
  try {
    log('Squarespace order create webhook received', req.body, req.query);
    const account_key = req.query?.account_key || req.query?.accountKey;
    const { valid, error } = validateAccountKey(account_key);
    if (!valid) {
      return sendApiError(res, 400, error.message);
    }

    const trimmedKey = String(account_key).trim();
    const squarespaceOrderId =
      req.body?.data?.orderId || req.body?.orderId || req.body?.data?.order_id || null;

    if (!squarespaceOrderId || !String(squarespaceOrderId).trim()) {
      return sendApiError(
        res,
        400,
        'Missing Squarespace order id in webhook payload (data.orderId)'
      );
    }

    const getInformation = await finerworksService.GET_INFO({ account_key: trimmedKey });
    const connections = getInformation?.user_account?.connections || [];
    const conn = Array.isArray(connections)
      ? connections.find((c) => c && c.name === 'Squarespace')
      : null;

    if (!conn || !isOrderSyncEnabled(conn, 'Squarespace')) {
      return res.status(200).json({
        success: true,
        ignored: true,
        message: 'Order sync is disabled for this Squarespace connection',
      });
    }

    let squarespaceOrder = null;
    let accessTokenUsed = null;

    try {
      await withSquarespaceAccessToken(trimmedKey, async (accessToken) => {
        accessTokenUsed = accessToken;
        squarespaceOrder = await fetchSquarespaceOrderById(accessToken, squarespaceOrderId);
      });
    } catch (fetchErr) {
      log(
        'Failed to fetch Squarespace order orderId=%s: %s',
        squarespaceOrderId,
        fetchErr?.message
      );
      const status = fetchErr?.status || fetchErr?.response?.status || 502;
      return sendApiError(res, status, 'Failed to fetch Squarespace order details', {
        orderId: String(squarespaceOrderId),
      });
    }

    let shippingOptions = null;
    try {
      shippingOptions = await finerworksService.SHIPPING_OPTIONS_LIST();
    } catch (shipErr) {
      log('SHIPPING_OPTIONS_LIST failed: %s', shipErr?.message);
    }

    console.log('squarespaceOrder==============>>>>>>>', squarespaceOrder);
    const transformedOrder = transformSquarespaceOrderToFinerWorksPayload(squarespaceOrder, {
      shippingOptions: shippingOptions?.shipping_options ?? shippingOptions,
    });

    if (!transformedOrder.order_items?.length) {
      return res.status(200).json({
        success: true,
        ignored: true,
        message: 'No FinerWorks line items (Squarespace SKU must start with AP)',
        orderId: squarespaceOrder.id,
        order_po: transformedOrder.order_po,
      });
    }

    transformedOrder.order_items = await enrichOrderItemsWithProductGuids(
      transformedOrder.order_items,
      trimmedKey
    );

    const fulfillmentUrl = buildSquarespaceFulfillmentWebhookUrl({
      account_key: trimmedKey,
      accessToken: accessTokenUsed,
      orderNumber: transformedOrder.order_po,
      orderId: squarespaceOrder.id,
    });
    if (fulfillmentUrl) {
      transformedOrder.webhook_order_status_url = fulfillmentUrl;
    }

    const finalPayload = {
      orders: [transformedOrder],
      validate_only: false,
      payment_token: process.env.SQUARESPACE_WEBHOOK_PAYMENT_TOKEN || 'xxxx',
      account_key: trimmedKey,
    };

    let submitData = null;
    try {
      log('Submitting Squarespace order to FinerWorks order_po=%s', transformedOrder.order_po);
      console.log('order data', transformedOrder);
      console.log('finalPayload==============>>>>>>>', finalPayload);
      submitData = await finerworksService.SUBMIT_ORDERS(finalPayload);
      console.log('submitData==============>>>>>>>', submitData);
    } catch (submitErr) {
      log('SUBMIT_ORDERS failed: %s', submitErr?.message);
      const status = submitErr?.response?.status === 400 ? 400 : 502;
      return sendApiError(res, status, 'Failed to submit Squarespace order to FinerWorks', {
        orderId: squarespaceOrder.id,
        orderNumber: transformedOrder.order_po,
      });
    }

    log(
      'Squarespace order create webhook processed orderId=%s order_po=%s',
      squarespaceOrder.id,
      transformedOrder.order_po
    );
    const successLog = JSON.stringify({
      level: 'INFO',
      platform: 'squarespace',
      method: req.method,
      api: req.originalUrl || req.url,
      function: 'squarespaceOrderCreateWebhook',
      operation: 'Squarespace order created and submitted to FinerWorks successfully',
      account_key: trimmedKey,
      result: { orderId: squarespaceOrder.id, order_po: transformedOrder.order_po },
      timestamp: new Date().toISOString()
    });
    console.log(successLog);
    log('Success in squarespaceOrderCreateWebhook: %s', successLog);
    return res.status(200).json({
      success: true,
      submitted: true,
      topic: req.body?.topic || 'order.create',
      orderId: squarespaceOrder.id,
      order_po: transformedOrder.order_po,
      account_key: trimmedKey,
      submitData,
    });
  } catch (err) {
    log('Squarespace order create webhook failed', err);
    const isSquarespaceError = err?.response?.config?.url?.includes('squarespace') || err?.config?.url?.includes('squarespace');
    const isFinerworksError = err?.response?.config?.url?.includes('finerworks.com') || err?.config?.url?.includes('finerworks.com');
    const errorSource = isSquarespaceError ? 'squarespace_api' : (isFinerworksError ? 'finerworks_api' : 'lambda');
    const errorJson = JSON.stringify({
      level: 'ERROR',
      platform: 'squarespace',
      source: errorSource,
      function: 'squarespaceOrderCreateWebhook',
      account_key: req.query?.account_key || req.query?.accountKey || 'unknown',
      httpStatus: err?.response?.status || null,
      message: `Squarespace order create webhook failed: ${err?.message || 'Unknown error'}`,
      detail: err?.response?.data?.message || err?.response?.data?.error || null,
      timestamp: new Date().toISOString()
    });
    console.error(errorJson);
    log('Formatted error in squarespaceOrderCreateWebhook: %s', errorJson);
    return sendApiError(res, err);
  }
};

/** Only push fully paid orders to OFA: at least one tender applied and nothing left due.
 *  (A shipping order's state stays OPEN until fulfillment, so state is not a paid signal.) */
function isSquareOrderFullyPaid(order) {
  const tenders = Array.isArray(order?.tenders) ? order.tenders : [];
  if (!tenders.length) return false;
  const netDue = order?.net_amount_due_money?.amount;
  if (netDue != null && Number(netDue) > 0) return false;
  return true;
}

/**
 * Square order-sync webhook receiver (app-level subscription registered when order_sync
 * is enabled for any tenant).
 *
 * Subscribed to payment.created / payment.updated because OFA should only receive PAID
 * orders (order.created fires before payment; also handled for legacy subscriptions).
 * Payment events are ignored until payment.status === COMPLETED, and the loaded order is
 * ignored until fully paid, so multi-payment orders submit once, at the final payment.
 *
 * Square events carry merchant_id + object ids only, with no per-tenant URL params — the
 * tenant is resolved merchant_id → account_key via the square-accounts DynamoDB table.
 * The full order is loaded from Square, line-item SKUs are resolved through the Catalog
 * API (Square order line items don't carry SKUs), mapped to FinerWorks, and submitted
 * with source=square and the /square/fulfill-order callback URL.
 */
exports.squareOrderCreateWebhook = async (req, res) => {
  try {
    log('Square order create webhook received', req.body?.type, req.query, req.body);

    const eventType = req.body?.type != null ? String(req.body.type).trim() : '';
    const isPaymentEvent = eventType === 'payment.created' || eventType === 'payment.updated';
    if (eventType && !isPaymentEvent && eventType !== 'order.created') {
      return res.status(200).json({
        success: true,
        ignored: true,
        message: `Unsupported Square webhook event: ${eventType}`,
      });
    }

    const merchantId = req.body?.merchant_id ? String(req.body.merchant_id).trim() : null;

    let squareOrderId = null;
    if (isPaymentEvent) {
      const payment = req.body?.data?.object?.payment || {};
      const paymentStatus = payment?.status != null ? String(payment.status).trim().toUpperCase() : '';
      if (paymentStatus !== 'COMPLETED') {
        return res.status(200).json({
          success: true,
          ignored: true,
          message: `Square payment not completed yet (status: ${paymentStatus || 'unknown'})`,
        });
      }
      squareOrderId = payment?.order_id || null;
      if (!squareOrderId) {
        // Payments not linked to an order (e.g. quick charge) have nothing to sync.
        return res.status(200).json({
          success: true,
          ignored: true,
          message: 'Square payment has no order_id; nothing to sync',
        });
      }
    } else {
      squareOrderId =
        req.body?.data?.object?.order_created?.order_id ||
        req.body?.data?.id ||
        req.body?.order_id ||
        null;
    }

    if (!squareOrderId || !String(squareOrderId).trim()) {
      return sendApiError(
        res,
        400,
        'Missing Square order id in webhook payload (data.object.payment.order_id)'
      );
    }

    let account_key = req.query?.account_key || req.query?.accountKey || null;
    if ((!account_key || !String(account_key).trim()) && merchantId) {
      account_key = await findAccountKeyBySquareMerchantId(merchantId);
    }

    if (!account_key || !String(account_key).trim()) {
      const logDataAccErr = JSON.stringify({
        level: 'INFO',
        platform: 'square',
        method: req.method,
        api: req.originalUrl || req.url,
        function: 'squareOrderCreateWebhook',
        operation: 'Webhook ignored — could not resolve account_key from merchant_id',
        account_key: 'unknown',
        result: { ignored: true, merchant_id: merchantId },
        timestamp: new Date().toISOString()
      });
      log('%s', logDataAccErr);
      console.log(logDataAccErr);
      return res.status(200).json({
        success: true,
        ignored: true,
        message: 'Could not resolve account_key for this Square merchant',
        merchant_id: merchantId,
      });
    }

    const { valid, error } = validateAccountKey(account_key);
    if (!valid) {
      return sendApiError(res, 400, error.message);
    }

    const trimmedKey = String(account_key).trim();

    const getInformation = await finerworksService.GET_INFO({ account_key: trimmedKey });
    const connections = getInformation?.user_account?.connections || [];
    const conn = Array.isArray(connections)
      ? connections.find((c) => c && c.name === 'Square')
      : null;

    if (!conn || !isOrderSyncEnabled(conn, 'Square')) {
      return res.status(200).json({
        success: true,
        ignored: true,
        message: 'Order sync is disabled for this Square connection',
      });
    }

    const squareAuth = await resolveSquareAuth({ account_key: trimmedKey, access_token: null });
    if (!squareAuth?.accessToken) {
      return sendApiError(res, 401, 'Square credentials not configured for this account');
    }

    const baseUrl = getSquareBaseUrl();
    const { withAuthRetry } = createSquareAuthRetry(trimmedKey, squareAuth);

    const orderFetch = await fetchSquareOrderById({
      baseUrl,
      withAuthRetry,
      orderId: String(squareOrderId).trim(),
    });

    if (!orderFetch.ok || !orderFetch.order) {
      const status = orderFetch.status === 404 ? 404 : orderFetch.status || 502;
      return sendApiError(res, status, 'Failed to fetch Square order details', {
        orderId: String(squareOrderId),
        ...(orderFetch.squarePayload || {}),
      });
    }

    const squareOrder = orderFetch.order;

    if (String(squareOrder?.state || '').toUpperCase() === 'CANCELED') {
      return res.status(200).json({
        success: true,
        ignored: true,
        message: 'Square order is canceled',
        orderId: squareOrder.id,
      });
    }

    if (!isSquareOrderFullyPaid(squareOrder)) {
      const logDataUnpaid = JSON.stringify({
        level: 'INFO',
        platform: 'square',
        method: req.method,
        api: req.originalUrl || req.url,
        function: 'squareOrderCreateWebhook',
        operation: 'Webhook ignored — Square order not fully paid yet',
        account_key: trimmedKey,
        result: {
          ignored: true,
          orderId: squareOrder.id,
          state: squareOrder?.state ?? null,
          netAmountDue: squareOrder?.net_amount_due_money?.amount ?? null,
          tendersCount: Array.isArray(squareOrder?.tenders) ? squareOrder.tenders.length : 0,
        },
        timestamp: new Date().toISOString()
      });
      log('%s', logDataUnpaid);
      console.log(logDataUnpaid);
      return res.status(200).json({
        success: true,
        ignored: true,
        message: 'Square order is not fully paid yet; it will sync when payment completes',
        orderId: squareOrder.id,
      });
    }

    let shippingOptions = null;
    try {
      shippingOptions = await finerworksService.SHIPPING_OPTIONS_LIST();
    } catch (shipErr) {
      log('SHIPPING_OPTIONS_LIST failed: %s', shipErr?.message);
    }

    let skuByCatalogObjectId = null;
    try {
      skuByCatalogObjectId = await buildSquareCatalogSkuMap({
        baseUrl,
        withAuthRetry,
        order: squareOrder,
      });
    } catch (catalogErr) {
      const status = catalogErr?.response?.status || 502;
      return sendApiError(
        res,
        status >= 400 && status < 600 ? status : 502,
        'Failed to resolve Square catalog SKUs for order line items',
        catalogErr?.response ? summarizeSquareHttpError(catalogErr.response) : {}
      );
    }

    const transformedOrder = transformSquareOrderToFinerWorksPayload(squareOrder, {
      skuByCatalogObjectId,
      shippingOptions: shippingOptions?.shipping_options ?? shippingOptions,
    });

    if (!transformedOrder.order_items?.length) {
      return res.status(200).json({
        success: true,
        ignored: true,
        message: 'No FinerWorks line items (Square catalog SKU must start with AP)',
        orderId: squareOrder.id,
        order_po: transformedOrder.order_po,
      });
    }

    transformedOrder.order_items = await enrichSquareOrderItemsWithProductGuids(
      transformedOrder.order_items,
      trimmedKey
    );

    const fulfillmentUrl = buildSquareFulfillmentWebhookUrl({
      account_key: trimmedKey,
      orderNumber: transformedOrder.order_po,
      orderId: squareOrder.id,
    });
    if (fulfillmentUrl) {
      transformedOrder.webhook_order_status_url = fulfillmentUrl;
    }

    const finalPayload = {
      orders: [transformedOrder],
      validate_only: false,
      payment_token: process.env.SQUARE_WEBHOOK_PAYMENT_TOKEN || 'xxxx',
      account_key: trimmedKey,
    };

    let submitData = null;
    try {
      log('Submitting Square order to FinerWorks order_po=%s', transformedOrder.order_po);
      console.log('finalPayload==============>>>>>>>', finalPayload);
      submitData = await finerworksService.SUBMIT_ORDERS(finalPayload);
      console.log('submitData==============>>>>>>>', submitData);
    } catch (submitErr) {
      log('SUBMIT_ORDERS failed: %s', submitErr?.message);
      const status = submitErr?.response?.status === 400 ? 400 : 502;
      return sendApiError(res, status, 'Failed to submit Square order to FinerWorks', {
        orderId: squareOrder.id,
        orderNumber: transformedOrder.order_po,
      });
    }

    const successLog = JSON.stringify({
      level: 'INFO',
      platform: 'square',
      method: req.method,
      api: req.originalUrl || req.url,
      function: 'squareOrderCreateWebhook',
      operation: 'Square order created and submitted to FinerWorks successfully',
      account_key: trimmedKey,
      result: {
        orderId: squareOrder.id,
        order_po: transformedOrder.order_po,
        merchant_id: merchantId,
        lineItemsCount: transformedOrder.order_items?.length ?? 0,
      },
      timestamp: new Date().toISOString()
    });
    console.log(successLog);
    log('Success in squareOrderCreateWebhook: %s', successLog);
    return res.status(200).json({
      success: true,
      submitted: true,
      topic: eventType || 'order.created',
      orderId: squareOrder.id,
      order_po: transformedOrder.order_po,
      account_key: trimmedKey,
      submitData,
    });
  } catch (err) {
    log('Square order create webhook failed', err);
    const isSquareError = err?.response?.config?.url?.includes('squareup') || err?.config?.url?.includes('squareup');
    const isFinerworksError = err?.response?.config?.url?.includes('finerworks.com') || err?.config?.url?.includes('finerworks.com');
    const errorSource = isSquareError ? 'square_api' : (isFinerworksError ? 'finerworks_api' : 'lambda');
    const errorJson = JSON.stringify({
      level: 'ERROR',
      platform: 'square',
      source: errorSource,
      function: 'squareOrderCreateWebhook',
      account_key: req.query?.account_key || req.query?.accountKey || 'unknown',
      httpStatus: err?.response?.status || null,
      message: `Square order create webhook failed: ${err?.message || 'Unknown error'}`,
      detail: err?.response?.data?.message || err?.response?.data?.errors?.[0]?.detail || null,
      timestamp: new Date().toISOString()
    });
    console.error(errorJson);
    log('Formatted error in squareOrderCreateWebhook: %s', errorJson);
    return sendApiError(res, err);
  }
};

/** Verifies TikTok's webhook signature: Authorization header (no prefix) must equal
 * hex(HMAC-SHA256(key=app_secret, message=app_key+rawBody)) — computed over the raw request
 * bytes, not re-serialized JSON, since re-serializing can change key order/whitespace. */
function verifyTiktokWebhookSignature(rawBody, authorizationHeader) {
  const appKey = getTiktokAppKey();
  const appSecret = getTiktokAppSecret();
  if (!appKey || !appSecret || !authorizationHeader) return false;
  const expected = crypto
    .createHmac('sha256', appSecret)
    .update(`${appKey}${rawBody}`)
    .digest('hex');
  const provided = String(authorizationHeader).trim();
  if (expected.length !== provided.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(expected, 'utf8'), Buffer.from(provided, 'utf8'));
  } catch (_e) {
    return false;
  }
}

/** Handles both the confirmed current-API shape ({event_type, data:{order_id}}) and the only
 * documented example found ({type: 1, data:{order_id}}, legacy 202212 doc) — see
 * tiktok-order-webhook.js's header comment for why this stays defensive on payload shape. */
function extractTiktokOrderEvent(payload) {
  const eventType = payload?.event_type || (payload?.type === 1 ? 'ORDER_STATUS_CHANGE' : null);
  const orderId = payload?.data?.order_id || payload?.order_id || null;
  return { eventType, orderId };
}

/**
 * TikTok Shop ORDER_STATUS_CHANGE webhook receiver (registered per-shop when order_sync is
 * enabled). Query: account_key.
 *
 * Registered on a raw-body route (see app.js) because the signature is computed over the raw
 * request bytes. The webhook payload only reliably carries an order id, so the order is always
 * re-fetched from TikTok rather than trusting any status field on the payload itself; only
 * orders that are now AWAITING_SHIPMENT (paid, ready to fulfill) are pushed to FinerWorks —
 * earlier statuses aren't ready yet, and later ones already got pushed on an earlier transition.
 */
exports.tiktokOrderStatusChangeWebhook = async (req, res) => {
  // Step-by-step trace logs; every line is prefixed so CloudWatch/terminal output is easy to filter.
  const tlog = (step, message, data) => {
    if (data === undefined) console.log(`[TikTok webhook] ${step} ${message}`);
    else console.log(`[TikTok webhook] ${step} ${message}`, typeof data === 'string' ? data : JSON.stringify(data, null, 2));
  };
  try {
    tlog('1', 'Webhook received', { method: req.method, url: req.originalUrl || req.url, query: req.query });
    // req.rawBody is the exact bytes TikTok signed, stashed by express.json()'s `verify` hook
    // in app.js before parsing — req.body below is express.json()'s already-parsed object, not
    // reconstructed from it (re-serializing a parsed object isn't guaranteed to byte-match what
    // was actually signed, e.g. whitespace/number formatting), so the signature check stays
    // exact while this route lives in routes.js like every other webhook.
    const rawBody = Buffer.isBuffer(req.rawBody) ? req.rawBody.toString('utf8') : '';
    log('TikTok order status change webhook received (raw)', rawBody, req.query);
    tlog('2', 'Raw body (bytes that were signed):', rawBody || '(empty — rawBody not captured)');
    tlog('2', `Authorization header present: ${Boolean(req.headers?.authorization)}, length: ${String(req.headers?.authorization || '').trim().length} (expected 64)`);

    if (!verifyTiktokWebhookSignature(rawBody, req.headers?.authorization)) {
      tlog('3', 'STOP: signature check FAILED -> 401 (body changed after signing, wrong app key/secret, or "Bearer " prefix)');
      return sendApiError(res, 401, 'Invalid TikTok webhook signature');
    }
    tlog('3', 'Signature check passed');

    const payload = req.body;
    const account_key = req.query?.account_key || req.query?.accountKey;
    const { valid, error } = validateAccountKey(account_key);
    if (!valid) {
      tlog('4', `STOP: invalid account_key "${account_key}" -> 400: ${error.message}`);
      return sendApiError(res, 400, error.message);
    }
    const trimmedKey = String(account_key).trim();
    tlog('4', `account_key OK: ${trimmedKey}`);

    const { eventType, orderId } = extractTiktokOrderEvent(payload);
    tlog('5', 'Parsed event', { eventType, orderId, payloadOrderStatus: payload?.data?.order_status || null, shop_id: payload?.shop_id || null });
    if (eventType && eventType !== 'ORDER_STATUS_CHANGE') {
      tlog('5', `STOP: unsupported event type ${eventType} -> ignored`);
      return res.status(200).json({
        success: true,
        ignored: true,
        message: `Unsupported TikTok webhook event: ${eventType}`,
      });
    }
    if (!orderId) {
      tlog('5', 'STOP: no data.order_id in payload -> 400');
      return sendApiError(res, 400, 'Missing TikTok order id in webhook payload (data.order_id)');
    }

    tlog('6', 'Loading FinerWorks account connections (GET_INFO)...');
    const getInformation = await finerworksService.GET_INFO({ account_key: trimmedKey });
    const connections = getInformation?.user_account?.connections || [];
    const conn = Array.isArray(connections)
      ? connections.find((c) => c && c.name === 'TikTok Shop')
      : null;

    tlog('6', `TikTok Shop connection found: ${Boolean(conn)}, order_sync enabled: ${Boolean(conn && isOrderSyncEnabled(conn, 'TikTok Shop'))}`);
    if (!conn || !isOrderSyncEnabled(conn, 'TikTok Shop')) {
      tlog('6', 'STOP: no TikTok Shop connection or order_sync is off -> ignored');
      return res.status(200).json({
        success: true,
        ignored: true,
        message: 'Order sync is disabled for this TikTok Shop connection',
      });
    }

    const connData = parseConnectionData(conn);
    tlog('7', `Resolving TikTok auth (stored shop_cipher: ${connData.shop_cipher || 'none'}, token expires: ${connData.access_token_expires_at || 'unknown'})...`);
    const { accessToken, shopCipher } = await resolveTiktokShopAuth({
      account_key: trimmedKey,
      shop_cipher: connData.shop_cipher || null,
    });
    tlog('7', `TikTok auth resolved, shopCipher: ${shopCipher}`);

    tlog('8', `Fetching order ${orderId} from TikTok (GET /order/202309/orders)...`);

    const orderResp = await tiktokShopCall({
      method: 'GET',
      path: '/order/202309/orders',
      accessToken,
      shopCipher,
      extraParams: { ids: String(orderId).trim() },
    });
    tlog('8', `TikTok order fetch -> HTTP ${orderResp.status}, code ${orderResp.data?.code}, message: ${orderResp.data?.message}`);
    if (orderResp.status < 200 || orderResp.status >= 300 || orderResp.data?.code !== 0) {
      tlog('8', 'STOP: TikTok order fetch failed', summarizeTiktokHttpError({ response: orderResp }));
      return sendApiError(res, orderResp.status >= 400 ? orderResp.status : 502, 'Failed to fetch TikTok order details', {
        orderId: String(orderId),
        ...summarizeTiktokHttpError({ response: orderResp }),
      });
    }
    const tiktokOrder = orderResp.data?.data?.orders?.[0] || null;
    if (!tiktokOrder) {
      tlog('8', `STOP: TikTok returned no order for id ${orderId} -> 404`);
      return sendApiError(res, 404, `TikTok order not found for id: ${orderId}`);
    }
    const addr = tiktokOrder.recipient_address || {};
    tlog('8', 'TikTok order summary', {
      id: tiktokOrder.id,
      status: tiktokOrder.status,
      shipping_type: tiktokOrder.shipping_type,
      fulfillment_type: tiktokOrder.fulfillment_type,
      is_on_hold_order: tiktokOrder.is_on_hold_order,
      line_items: (tiktokOrder.line_items || []).map((li) => ({ seller_sku: li?.seller_sku, product_name: li?.product_name })),
      recipient_address: {
        name: addr.name ? (String(addr.name).includes('*') ? 'MASKED' : 'present') : 'EMPTY',
        address_line1: addr.address_line1 ? (String(addr.address_line1).includes('*') ? 'MASKED' : 'present') : 'EMPTY',
        postal_code: addr.postal_code || 'EMPTY',
        region_code: addr.region_code || 'EMPTY',
        district_info: (addr.district_info || []).map((d) => `${d?.address_level_name}: ${d?.address_name}`),
      },
    });

    const status = tiktokOrder?.status != null ? String(tiktokOrder.status).toUpperCase() : '';
    if (status !== 'AWAITING_SHIPMENT') {
      tlog('9', `STOP: order status is ${status || 'unknown'}, only AWAITING_SHIPMENT is submitted -> ignored`);
      return res.status(200).json({
        success: true,
        ignored: true,
        message: `TikTok order is not awaiting shipment yet (status: ${status || 'unknown'})`,
        orderId: tiktokOrder.id,
      });
    }

    tlog('9', 'Status is AWAITING_SHIPMENT, continuing');

    let shippingOptions = null;
    try {
      shippingOptions = await finerworksService.SHIPPING_OPTIONS_LIST();
      const opts = shippingOptions?.shipping_options ?? shippingOptions;
      tlog('10', `FinerWorks shipping options loaded: ${Array.isArray(opts) ? opts.length : 'n/a'}`);
    } catch (shipErr) {
      log('SHIPPING_OPTIONS_LIST failed: %s', shipErr?.message);
      tlog('10', `FinerWorks shipping options failed (falling back to default code): ${shipErr?.message}`);
    }

    const transformedOrder = transformTiktokOrderToFinerWorksPayload(tiktokOrder, {
      shippingOptions: shippingOptions?.shipping_options ?? shippingOptions,
    });
    tlog('11', 'Transformed to FinerWorks order', {
      order_po: transformedOrder.order_po,
      shipping_code: transformedOrder.shipping_code,
      item_skus: (transformedOrder.order_items || []).map((i) => i.product_sku),
      recipientMissingFields: transformedOrder.recipientMissingFields,
    });

    if (!transformedOrder.order_items?.length) {
      tlog('11', 'STOP: no line items with seller_sku starting with AP -> ignored');
      return res.status(200).json({
        success: true,
        ignored: true,
        message: 'No FinerWorks line items (TikTok seller_sku must start with AP)',
        orderId: tiktokOrder.id,
        order_po: transformedOrder.order_po,
      });
    }

    if (transformedOrder.recipientMissingFields?.length) {
      tlog('11', `STOP: recipient address missing fields ${transformedOrder.recipientMissingFields.join(', ')} -> 422`);
      return sendApiError(res, 422, 'TikTok order is missing required recipient address fields', {
        orderId: tiktokOrder.id,
        order_po: transformedOrder.order_po,
        missingFields: transformedOrder.recipientMissingFields,
      });
    }
    delete transformedOrder.recipientMissingFields;

    tlog('12', 'Looking up FinerWorks product_guid for each SKU (LIST_VIRTUAL_INVENTORY)...');
    transformedOrder.order_items = await enrichTiktokOrderItemsWithProductGuids(
      transformedOrder.order_items,
      trimmedKey
    );
    tlog('12', 'SKU -> product_guid', transformedOrder.order_items.map((i) => ({
      sku: i.product_sku,
      product_guid: i.product_guid,
      found_in_finerworks: i.product_guid !== '00000000-0000-0000-0000-000000000000',
    })));

    const fulfillmentUrl = buildTiktokFulfillmentWebhookUrl({
      account_key: trimmedKey,
      orderNumber: transformedOrder.order_po,
      orderId: tiktokOrder.id,
    });
    if (fulfillmentUrl) {
      transformedOrder.webhook_order_status_url = fulfillmentUrl;
    }
    tlog('13', `FinerWorks status callback URL: ${fulfillmentUrl || 'NOT SET (OFA_PUBLIC_API_BASE_URL / TIKTOK_ORDER_CREATE_WEBHOOK_URL missing)'}`);

    const finalPayload = {
      orders: [transformedOrder],
      validate_only: false,
      payment_token: process.env.TIKTOK_WEBHOOK_PAYMENT_TOKEN || 'xxxx',
      account_key: trimmedKey,
    };

    // Full payload sent to FinerWorks submit_orders_v2 (payment_token masked — it's a secret).
    console.log('[TikTok webhook] 14 FinerWorks finalPayload:', JSON.stringify(
      { ...finalPayload, payment_token: finalPayload.payment_token ? '***' : finalPayload.payment_token },
      null,
      2
    ));

    let submitData = null;
    try {
      log('Submitting TikTok order to FinerWorks order_po=%s', transformedOrder.order_po);
      tlog('15', 'Submitting to FinerWorks (submit_orders_v2)...');
      submitData = await finerworksService.SUBMIT_ORDERS(finalPayload);
      tlog('15', 'FinerWorks submit response:', submitData);
    } catch (submitErr) {
      const finerworksError = submitErr?.response?.data ?? submitErr?.message ?? null;
      tlog('15', `STOP: FinerWorks submit FAILED (HTTP ${submitErr?.response?.status || 'n/a'})`, finerworksError);
      log('SUBMIT_ORDERS failed: %s', submitErr?.message);
      console.error(JSON.stringify({
        level: 'ERROR',
        platform: 'tiktok',
        source: 'finerworks_api',
        function: 'tiktokOrderStatusChangeWebhook',
        account_key: trimmedKey,
        httpStatus: submitErr?.response?.status || null,
        message: 'Failed to submit TikTok order to FinerWorks',
        detail: { orderId: tiktokOrder.id, order_po: transformedOrder.order_po, finerworksError },
        timestamp: new Date().toISOString(),
      }));
      const status2 = submitErr?.response?.status === 400 ? 400 : 502;
      return sendApiError(res, status2, 'Failed to submit TikTok order to FinerWorks', {
        orderId: tiktokOrder.id,
        orderNumber: transformedOrder.order_po,
        finerworksStatus: submitErr?.response?.status || null,
        finerworksError,
      });
    }

    const successLog = JSON.stringify({
      level: 'INFO',
      platform: 'tiktok',
      method: req.method,
      api: req.originalUrl || req.url,
      function: 'tiktokOrderStatusChangeWebhook',
      operation: 'TikTok order created and submitted to FinerWorks successfully',
      account_key: trimmedKey,
      result: { orderId: tiktokOrder.id, order_po: transformedOrder.order_po },
      timestamp: new Date().toISOString(),
    });
    console.log(successLog);
    log('Success in tiktokOrderStatusChangeWebhook: %s', successLog);
    tlog('16', `DONE: order ${tiktokOrder.id} submitted to FinerWorks as order_po ${transformedOrder.order_po}`);
    return res.status(200).json({
      success: true,
      submitted: true,
      orderId: tiktokOrder.id,
      order_po: transformedOrder.order_po,
      account_key: trimmedKey,
      submitData,
    });
  } catch (err) {
    tlog('ERR', `Unexpected error: ${err?.message || err}`, err?.data || err?.response?.data || undefined);
    log('TikTok order status change webhook failed', err);
    const isTiktokError = err?.response?.config?.url?.includes('tiktok') || err?.config?.url?.includes('tiktok');
    const isFinerworksError = err?.response?.config?.url?.includes('finerworks.com') || err?.config?.url?.includes('finerworks.com');
    const errorSource = isTiktokError ? 'tiktok_api' : (isFinerworksError ? 'finerworks_api' : 'lambda');
    const errorJson = JSON.stringify({
      level: 'ERROR',
      platform: 'tiktok',
      source: errorSource,
      function: 'tiktokOrderStatusChangeWebhook',
      account_key: req.query?.account_key || req.query?.accountKey || 'unknown',
      httpStatus: err?.response?.status || err?.status || null,
      message: `TikTok order status change webhook failed: ${err?.message || 'Unknown error'}`,
      detail: err?.data || summarizeTiktokHttpError(err),
      timestamp: new Date().toISOString(),
    });
    console.error(errorJson);
    log('Formatted error in tiktokOrderStatusChangeWebhook: %s', errorJson);
    return sendApiError(res, err?.status || 500, err?.message || 'Unknown error', err?.data);
  }
};

/** Big Cartel sends the signature in `X-Webhook-Signature` (developers.bigcartel.com/api/v1,
 * Webhooks): hex(HMAC-SHA256(key=client_secret, message=raw request body)). The legacy
 * `x-bigcartel-signature` header is still accepted as a fallback. Node lowercases header names. */
function getBigcartelSignatureHeader(req) {
  return req.headers?.['x-webhook-signature'] || req.headers?.['x-bigcartel-signature'] || null;
}

/** Verifies Big Cartel's webhook signature: the signature header must equal
 * hex(HMAC-SHA256(key=client_secret, message=rawBody)) — computed over the raw request bytes. */
function verifyBigcartelWebhookSignature(rawBody, signatureHeader) {
  const secret = getBigcartelClientSecret();
  if (!secret || !signatureHeader) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const provided = String(signatureHeader).trim();
  if (expected.length !== provided.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(expected, 'utf8'), Buffer.from(provided, 'utf8'));
  } catch (_e) {
    return false;
  }
}

/**
 * Big Cartel order webhook receiver (registered when order_sync is enabled). Query: account_key.
 *
 * UNCONFIRMED, flagged for live testing (see this file's enableBigcartelOrderSync comment,
 * and bigcartel-orders.js / bigcartel-order-webhook.js): the webhook payload shape read here
 * (`payload.data.id` as the order id, `payload.event`/`payload.type` as the event name) is a
 * best-effort guess at a JSON:API-consistent shape, not a confirmed example from Big Cartel.
 * Re-fetches the full order from Big Cartel rather than trusting the webhook payload's own
 * fields, same defensive pattern as every other platform's webhook receiver in this codebase.
 * Refuses to auto-submit (sends a clear error instead of guessing) when the order's line items
 * don't carry a `sku` field at all — see transformBigcartelOrderToFinerWorksPayload.
 */
exports.bigcartelOrderWebhook = async (req, res) => {
  try {
    const rawBody = Buffer.isBuffer(req.rawBody) ? req.rawBody.toString('utf8') : '';
    log('Big Cartel order webhook received (raw)', rawBody, req.query);

    if (!verifyBigcartelWebhookSignature(rawBody, getBigcartelSignatureHeader(req))) {
      return sendApiError(res, 401, 'Invalid Big Cartel webhook signature');
    }

    const payload = req.body;
    const account_key = req.query?.account_key || req.query?.accountKey;
    const { valid, error } = validateAccountKey(account_key);
    if (!valid) {
      return sendApiError(res, 400, error.message);
    }
    const trimmedKey = String(account_key).trim();

    // Big Cartel's documented envelope is {account_id, type, payload: <order>}; the older
    // data.id / event shapes are still read as a fallback.
    const eventType = payload?.type || payload?.event || null;
    if (eventType && !String(eventType).startsWith('order.')) {
      return res.status(200).json({ success: true, ignored: true, message: `Unsupported Big Cartel webhook event: ${eventType}` });
    }
    const orderId =
      payload?.payload?.id || payload?.payload?.data?.id || payload?.data?.id || payload?.data?.order_id || payload?.order_id || null;
    if (!orderId) {
      return sendApiError(res, 400, 'Missing Big Cartel order id in webhook payload (payload.id)');
    }

    const getInformation = await finerworksService.GET_INFO({ account_key: trimmedKey });
    const connections = getInformation?.user_account?.connections || [];
    const conn = Array.isArray(connections) ? connections.find((c) => c && c.name === 'Big Cartel') : null;

    if (!conn || !isOrderSyncEnabled(conn, 'Big Cartel')) {
      return res.status(200).json({ success: true, ignored: true, message: 'Order sync is disabled for this Big Cartel connection' });
    }

    const { accessToken, accountId } = await resolveBigcartelAuth({ account_key: trimmedKey });
    const orderResp = await bigcartelApiCall({
      method: 'GET',
      path: `/v1/accounts/${accountId}/orders/${encodeURIComponent(orderId)}`,
      accessToken,
      params: { include: 'items' },
    });
    if (orderResp.status === 404) {
      return sendApiError(res, 404, `Big Cartel order not found for id: ${orderId}`);
    }
    if (orderResp.status < 200 || orderResp.status >= 300) {
      const summary = summarizeBigcartelHttpError({ response: orderResp });
      return sendApiError(res, orderResp.status >= 400 ? orderResp.status : 502, `Failed to fetch Big Cartel order details: ${summary.message}`, {
        orderId: String(orderId),
        ...summary,
      });
    }

    const bigcartelOrder = flattenJsonApiResource(orderResp.data?.data);
    if (!bigcartelOrder) {
      return sendApiError(res, 404, `Big Cartel order not found for id: ${orderId}`);
    }
    const included = Array.isArray(orderResp.data?.included) ? orderResp.data.included.map(flattenJsonApiResource) : [];
    const lineItems = included.filter((i) => i?.type === 'order_line_items');
    if (lineItems.length) {
      // Big Cartel has no native sku field anywhere (see bigcartel-orders.js header comment) —
      // resolveLineItemSkus reads the merchant's `SKU:` marker from each product's description
      // and combines it with the variant's option name, so transformBigcartelOrderToFinerWorksPayload
      // below has an actual sku to filter line items by.
      bigcartelOrder.items = await resolveLineItemSkus({ accessToken, accountId, lineItems });
    }

    let shippingOptions = null;
    try {
      shippingOptions = await finerworksService.SHIPPING_OPTIONS_LIST();
    } catch (shipErr) {
      log('SHIPPING_OPTIONS_LIST failed: %s', shipErr?.message);
    }

    const transformedOrder = transformBigcartelOrderToFinerWorksPayload(bigcartelOrder, {
      shippingOptions: shippingOptions?.shipping_options ?? shippingOptions,
    });

    if (transformedOrder.skuFieldMissing) {
      return sendApiError(res, 422, 'Cannot determine which Big Cartel order line items belong to FinerWorks: none of this order\'s products have a "SKU:<value>" marker at the end of their Big Cartel product description. Add one to each FinerWorks-fulfilled product\'s description (see the Big Cartel Connection doc) and this order can be resubmitted.', {
        orderId: bigcartelOrder.id,
        order_po: transformedOrder.order_po,
      });
    }

    if (!transformedOrder.order_items?.length) {
      return res.status(200).json({
        success: true,
        ignored: true,
        message: 'No FinerWorks line items (Big Cartel SKU must start with AP)',
        orderId: bigcartelOrder.id,
        order_po: transformedOrder.order_po,
      });
    }

    if (transformedOrder.recipientMissingFields?.length) {
      return sendApiError(res, 422, 'Big Cartel order is missing required recipient address fields', {
        orderId: bigcartelOrder.id,
        order_po: transformedOrder.order_po,
        missingFields: transformedOrder.recipientMissingFields,
      });
    }
    delete transformedOrder.recipientMissingFields;
    delete transformedOrder.skuFieldMissing;

    transformedOrder.order_items = await enrichBigcartelOrderItemsWithProductGuids(transformedOrder.order_items, trimmedKey);

    const fulfillmentUrl = buildBigcartelFulfillmentWebhookUrl({
      account_key: trimmedKey,
      orderNumber: transformedOrder.order_po,
      orderId: bigcartelOrder.id,
    });
    if (fulfillmentUrl) transformedOrder.webhook_order_status_url = fulfillmentUrl;

    const finalPayload = {
      orders: [transformedOrder],
      validate_only: false,
      payment_token: process.env.BIGCARTEL_WEBHOOK_PAYMENT_TOKEN || 'xxxx',
      account_key: trimmedKey,
    };

    let submitData = null;
    try {
      log('Submitting Big Cartel order to FinerWorks order_po=%s', transformedOrder.order_po);
      submitData = await finerworksService.SUBMIT_ORDERS(finalPayload);
    } catch (submitErr) {
      log('SUBMIT_ORDERS failed: %s', submitErr?.message);
      const finerworksErrorBody = submitErr?.response?.data;
      if (finerworksErrorBody !== undefined) {
        const status = submitErr?.response?.status;
        return res.status(status >= 400 && status < 600 ? status : 502).json(finerworksErrorBody);
      }
      return sendApiError(res, submitErr);
    }

    const successLog = JSON.stringify({
      level: 'INFO',
      platform: 'bigcartel',
      method: req.method,
      api: req.originalUrl || req.url,
      function: 'bigcartelOrderWebhook',
      operation: 'Big Cartel order created and submitted to FinerWorks successfully',
      account_key: trimmedKey,
      result: { orderId: bigcartelOrder.id, order_po: transformedOrder.order_po },
      timestamp: new Date().toISOString(),
    });
    console.log(successLog);
    log('Success in bigcartelOrderWebhook: %s', successLog);
    return res.status(200).json({
      success: true,
      submitted: true,
      orderId: bigcartelOrder.id,
      order_po: transformedOrder.order_po,
      account_key: trimmedKey,
      submitData,
    });
  } catch (err) {
    log('Big Cartel order webhook failed', err);
    const isBigcartelError = err?.response?.config?.url?.includes('bigcartel') || err?.config?.url?.includes('bigcartel');
    const isFinerworksError = err?.response?.config?.url?.includes('finerworks.com') || err?.config?.url?.includes('finerworks.com');
    const errorSource = isBigcartelError ? 'bigcartel_api' : (isFinerworksError ? 'finerworks_api' : 'lambda');
    const errorJson = JSON.stringify({
      level: 'ERROR',
      platform: 'bigcartel',
      source: errorSource,
      function: 'bigcartelOrderWebhook',
      account_key: req.query?.account_key || req.query?.accountKey || 'unknown',
      httpStatus: err?.response?.status || err?.status || null,
      message: `Big Cartel order webhook failed: ${err?.message || 'Unknown error'}`,
      detail: err?.data || summarizeBigcartelHttpError(err),
      timestamp: new Date().toISOString(),
    });
    console.error(errorJson);
    log('Formatted error in bigcartelOrderWebhook: %s', errorJson);
    return sendApiError(res, err);
  }
};

/**
 * Single Big Cartel webhook endpoint: POST /webhooks/bigcartel?account_key=...
 *
 * Big Cartel sends every event for an app to the one `webhook_url` set in the app's settings on
 * the developer dashboard (developers.bigcartel.com/api/v1, Webhooks), as
 * {account_id, type, payload}, signed with X-Webhook-Signature. This verifies the signature and
 * routes by `type`: order.* -> bigcartelOrderWebhook, product.* -> product linking
 * (bigcartel-products.js), everything else is acknowledged with 200 so Big Cartel doesn't retry.
 *
 * account_key: Big Cartel identifies the shop only by `account_id`, and there is no
 * account_id -> account_key lookup yet, so account_key is read from the query string. Events
 * arriving without one are acknowledged and logged, not processed.
 */
exports.bigcartelWebhook = async (req, res) => {
  try {
    const rawBody = Buffer.isBuffer(req.rawBody) ? req.rawBody.toString('utf8') : '';
    if (!verifyBigcartelWebhookSignature(rawBody, getBigcartelSignatureHeader(req))) {
      return sendApiError(res, 401, 'Invalid Big Cartel webhook signature');
    }
    const eventType = String(req.body?.type || req.body?.event || '');
    const bigcartelAccountId = req.body?.account_id != null ? String(req.body.account_id) : null;
    const account_key = req.query?.account_key || req.query?.accountKey || null;
    log('Big Cartel webhook received type=%s account_id=%s', eventType, bigcartelAccountId);

    if (!account_key) {
      console.warn(JSON.stringify({
        level: 'WARN',
        platform: 'bigcartel',
        function: 'bigcartelWebhook',
        message: 'Big Cartel webhook has no account_key; cannot map Big Cartel account_id to a FinerWorks account',
        eventType,
        bigcartelAccountId,
        timestamp: new Date().toISOString(),
      }));
      return res.status(200).json({ success: true, ignored: true, message: 'No account_key on webhook URL', eventType, bigcartelAccountId });
    }
    const { valid, error } = validateAccountKey(account_key);
    if (!valid) return sendApiError(res, 400, error.message);

    if (eventType.startsWith('order.')) {
      return exports.bigcartelOrderWebhook(req, res);
    }
    if (eventType.startsWith('product.')) {
      const { handleBigcartelProductWebhookEvent } = require('./bigcartel-products');
      const { status, body } = await handleBigcartelProductWebhookEvent({
        eventType,
        bigcartelAccountId,
        payload: req.body?.payload,
        account_key: String(account_key).trim(),
      });
      console.log(JSON.stringify({
        level: status >= 400 ? 'ERROR' : 'INFO',
        platform: 'bigcartel',
        function: 'bigcartelWebhook',
        operation: 'Big Cartel product webhook processed',
        account_key: String(account_key).trim(),
        eventType,
        result: body,
        timestamp: new Date().toISOString(),
      }));
      return res.status(status).json(body);
    }
    return res.status(200).json({ success: true, ignored: true, message: `Unhandled Big Cartel webhook event: ${eventType || 'unknown'}` });
  } catch (err) {
    console.error(JSON.stringify({
      level: 'ERROR',
      platform: 'bigcartel',
      source: err?.response ? 'bigcartel_api' : 'lambda',
      function: 'bigcartelWebhook',
      account_key: req.query?.account_key || 'unknown',
      httpStatus: err?.response?.status || err?.status || null,
      message: `Big Cartel webhook failed: ${err?.message || 'Unknown error'}`,
      detail: err?.data || summarizeBigcartelHttpError(err),
      timestamp: new Date().toISOString(),
    }));
    return sendApiError(res, err?.status || 500, err?.message || 'Unknown error', err?.data);
  }
};
