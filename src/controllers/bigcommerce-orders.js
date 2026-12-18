const axios = require('axios');
const debug = require('debug');
const finerworksService = require('../helpers/finerworks-service');
const { sendApiError } = require('../helpers/api-error');
const { logIncomingRequest } = require('../helpers/request-log');
const { getBigcommerceConnection, bigcommerceAuthHeaders, BIGCOMMERCE_API_BASE } = require('./bigcommerce-auth');
const {
  isBigcommerceOrderReadyForFulfillment,
  buildBigcommerceOrderPo,
  isFinerWorksSku,
  transformBigcommerceOrderToFinerWorksPayload,
  enrichOrderItemsWithProductGuids,
  buildBigcommerceFulfillmentWebhookUrl,
  isAlreadyInFinerWorks,
} = require('../helpers/bigcommerce-order-webhook');

const log = debug('app:bigcommerceOrders');

/** BigCommerce V2 Orders API caps `limit` at 250. */
const MAX_PAGE_LIMIT = 250;
const MAX_PAGES = 40;
const DETAIL_CONCURRENCY = 5;

/** Raw call against the merchant's store. Never throws on HTTP status (validateStatus: all). */
async function bigcommerceApiCall({ connection, method = 'GET', path, params, body }) {
  return axios({
    method,
    url: `${BIGCOMMERCE_API_BASE}/stores/${connection.store_hash}${path}`,
    params,
    data: body,
    headers: bigcommerceAuthHeaders(connection),
    timeout: 30000,
    validateStatus: () => true,
  });
}

function bigcommerceHttpError(message, r) {
  const data = r?.data;
  const detail = Array.isArray(data)
    ? data.map((e) => e?.message || e?.title).filter(Boolean).join('; ')
    : data?.title || data?.message || data?.error || (typeof data === 'string' ? data.slice(0, 300) : null);
  const err = new Error(detail ? `${message}: ${detail}` : message);
  err.status = r?.status >= 400 && r?.status < 500 ? r.status : 502;
  err.data = { bigcommerceStatus: r?.status ?? null, detail: detail || null };
  return err;
}

async function resolveConnection(account_key) {
  const key = String(account_key || '').trim();
  if (!key) {
    const err = new Error('Missing required parameter: account_key');
    err.status = 400;
    throw err;
  }
  const connection = await getBigcommerceConnection(key);
  if (!connection) {
    const err = new Error('No BigCommerce connection found for this account_key. Connect BigCommerce first.');
    err.status = 400;
    throw err;
  }
  return { account_key: key, connection };
}

/** GET a V2 sub-resource list; BigCommerce answers 204 (no body) when it is empty. */
async function getV2List(connection, path, params) {
  const r = await bigcommerceApiCall({ connection, path, params });
  if (r.status === 204 || r.status === 404) return [];
  if (r.status < 200 || r.status >= 300) throw bigcommerceHttpError(`BigCommerce GET ${path} failed`, r);
  return Array.isArray(r.data) ? r.data : [];
}

/** The order plus its line items and shipping addresses, or null when the order doesn't exist. */
async function fetchBigcommerceOrderDetails(connection, orderId) {
  const id = encodeURIComponent(String(orderId).trim());
  const r = await bigcommerceApiCall({ connection, path: `/v2/orders/${id}` });
  if (r.status === 404 || r.status === 204) return null;
  if (r.status < 200 || r.status >= 300) throw bigcommerceHttpError(`Failed to fetch BigCommerce order ${orderId}`, r);
  const [products, shipping_addresses] = await Promise.all([
    getV2List(connection, `/v2/orders/${id}/products`),
    getV2List(connection, `/v2/orders/${id}/shipping_addresses`),
  ]);
  return { ...r.data, products, shipping_addresses, order_po: buildBigcommerceOrderPo(r.data) };
}

async function mapWithConcurrency(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

function toRfc2822(dateInput, endOfDay = false) {
  if (!dateInput) return null;
  const s = String(dateInput).trim();
  const d = /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T${endOfDay ? '23:59:59' : '00:00:00'}Z`) : new Date(s);
  return Number.isNaN(d.getTime()) ? null : d.toUTCString();
}

/**
 * Validates, maps and submits one BigCommerce order to FinerWorks. Shared by the order webhook
 * and anything else that pushes orders. Never throws for business outcomes; returns
 * { status: 'submitted' | 'skipped' | 'failed', reason, order_po, ... }. Throws only for
 * transient errors (BigCommerce/FinerWorks unreachable) so a webhook can ask for a retry.
 */
async function submitBigcommerceOrderToFinerWorks({ account_key, connection, orderId }) {
  const order = await fetchBigcommerceOrderDetails(connection, orderId);
  if (!order) return { status: 'skipped', reason: `BigCommerce order ${orderId} not found`, orderId: String(orderId) };

  const readiness = isBigcommerceOrderReadyForFulfillment(order);
  if (!readiness.ready) return { status: 'skipped', reason: readiness.reason, orderId: String(order.id), order_po: order.order_po };

  let shippingOptions = null;
  try {
    shippingOptions = await finerworksService.SHIPPING_OPTIONS_LIST();
  } catch (shipErr) {
    log('SHIPPING_OPTIONS_LIST failed: %s', shipErr?.message);
  }

  const transformed = transformBigcommerceOrderToFinerWorksPayload(order, order.products, order.shipping_addresses, {
    shippingOptions: shippingOptions?.shipping_options ?? shippingOptions,
  });
  if (!transformed.order_items.length) {
    return { status: 'skipped', reason: 'no FinerWorks line items (BigCommerce SKU must start with AP)', orderId: String(order.id), order_po: transformed.order_po };
  }
  if (transformed.recipientMissingFields.length) {
    return {
      status: 'failed',
      reason: 'BigCommerce order is missing required shipping address fields',
      missingFields: transformed.recipientMissingFields,
      orderId: String(order.id),
      order_po: transformed.order_po,
    };
  }
  delete transformed.recipientMissingFields;

  if ((await isAlreadyInFinerWorks(transformed.order_po, account_key)) === true) {
    return { status: 'skipped', reason: 'already submitted to FinerWorks', orderId: String(order.id), order_po: transformed.order_po };
  }

  transformed.order_items = await enrichOrderItemsWithProductGuids(transformed.order_items, account_key);
  const fulfillmentUrl = buildBigcommerceFulfillmentWebhookUrl({ account_key, orderNumber: transformed.order_po, orderId: order.id });
  if (fulfillmentUrl) transformed.webhook_order_status_url = fulfillmentUrl;

  const finalPayload = {
    orders: [transformed],
    validate_only: false,
    payment_token: process.env.BIGCOMMERCE_WEBHOOK_PAYMENT_TOKEN || 'xxxx',
    account_key,
  };

  try {
    const submitData = await finerworksService.SUBMIT_ORDERS(finalPayload);
    return { status: 'submitted', orderId: String(order.id), order_po: transformed.order_po, submitData };
  } catch (submitErr) {
    const status = submitErr?.response?.status;
    if (status >= 400 && status < 500) {
      return { status: 'failed', reason: 'FinerWorks rejected the order', orderId: String(order.id), order_po: transformed.order_po, finerworks: submitErr.response.data ?? null, httpStatus: status };
    }
    throw submitErr;
  }
}

/**
 * POST /bigcommerce/orders — lists orders from the merchant's store, newest first.
 * Body: account_key (required), startDate / endDate (YYYY-MM-DD or ISO, optional),
 *   status_id (optional), page (default 1), limit (default 50, max 250),
 *   fetch_all (optional: walk every page), include_details (default true: add line items and
 *   shipping addresses to each order).
 */
const getBigcommerceOrders = async (req, res) => {
  try {
    logIncomingRequest(log, {
      method: req.method,
      path: req.originalUrl || req.url,
      functionName: 'getBigcommerceOrders',
      accountKey: req.body?.account_key || req.query?.account_key,
      body: req.body,
      query: req.query,
    });
    const src = { ...req.query, ...req.body };
    const { account_key, connection } = await resolveConnection(src.account_key);

    const limit = Math.min(Math.max(Number(src.limit) || 50, 1), MAX_PAGE_LIMIT);
    const firstPage = Math.max(Number(src.page) || 1, 1);
    const fetchAll = src.fetch_all === true || src.fetch_all === 'true';
    const includeDetails = !(src.include_details === false || src.include_details === 'false');

    const params = { limit, sort: 'date_created:desc' };
    const minDate = toRfc2822(src.startDate || src.start_date);
    const maxDate = toRfc2822(src.endDate || src.end_date, true);
    if (minDate) params.min_date_created = minDate;
    if (maxDate) params.max_date_created = maxDate;
    if (src.status_id != null && src.status_id !== '') params.status_id = Number(src.status_id);

    const orders = [];
    let page = firstPage;
    for (let n = 0; n < MAX_PAGES; n++) {
      const batch = await getV2List(connection, '/v2/orders', { ...params, page });
      orders.push(...batch);
      if (!fetchAll || batch.length < limit) break;
      page += 1;
    }

    const result = includeDetails
      ? await mapWithConcurrency(orders, DETAIL_CONCURRENCY, async (o) => {
        const id = encodeURIComponent(String(o.id));
        const [products, shipping_addresses] = await Promise.all([
          getV2List(connection, `/v2/orders/${id}/products`),
          getV2List(connection, `/v2/orders/${id}/shipping_addresses`),
        ]);
        return { ...o, products, shipping_addresses, order_po: buildBigcommerceOrderPo(o) };
      })
      : orders.map((o) => ({ ...o, order_po: buildBigcommerceOrderPo(o) }));

    console.log(JSON.stringify({
      level: 'INFO',
      platform: 'bigcommerce',
      method: req.method,
      api: req.originalUrl || req.url,
      function: 'getBigcommerceOrders',
      operation: 'BigCommerce orders fetched successfully',
      account_key,
      result: { count: result.length, page: firstPage, fetchAll, includeDetails },
      timestamp: new Date().toISOString(),
    }));
    return res.status(200).json({ success: true, count: result.length, page: firstPage, limit, orders: result });
  } catch (err) {
    console.error(JSON.stringify({
      level: 'ERROR',
      platform: 'bigcommerce',
      source: err?.data?.bigcommerceStatus ? 'bigcommerce_api' : 'lambda',
      function: 'getBigcommerceOrders',
      account_key: req.body?.account_key || req.query?.account_key || 'unknown',
      httpStatus: err?.status || null,
      message: `Failed to fetch BigCommerce orders: ${err?.message || 'Unknown error'}`,
      detail: err?.data || null,
      timestamp: new Date().toISOString(),
    }));
    return sendApiError(res, err?.status || 500, err?.message || 'Failed to fetch BigCommerce orders', err?.data);
  }
};

/**
 * POST /bigcommerce/order-by-id — one order with its line items and shipping addresses.
 * Body: account_key, order_id (or orderId).
 */
const getBigcommerceOrderById = async (req, res) => {
  try {
    const src = { ...req.query, ...req.body };
    const orderId = src.order_id ?? src.orderId ?? src.order_number ?? src.orderNumber;
    if (orderId == null || String(orderId).trim() === '') {
      return sendApiError(res, 400, 'Missing required parameter: order_id');
    }
    const { account_key, connection } = await resolveConnection(src.account_key);
    const order = await fetchBigcommerceOrderDetails(connection, String(orderId).replace(/^BC/i, ''));
    if (!order) return sendApiError(res, 404, `BigCommerce order not found for id: ${orderId}`);

    console.log(JSON.stringify({
      level: 'INFO',
      platform: 'bigcommerce',
      method: req.method,
      api: req.originalUrl || req.url,
      function: 'getBigcommerceOrderById',
      operation: 'BigCommerce order fetched successfully',
      account_key,
      result: { order_id: order.id, status: order.status },
      timestamp: new Date().toISOString(),
    }));
    return res.status(200).json({ success: true, order });
  } catch (err) {
    console.error(JSON.stringify({
      level: 'ERROR',
      platform: 'bigcommerce',
      source: err?.data?.bigcommerceStatus ? 'bigcommerce_api' : 'lambda',
      function: 'getBigcommerceOrderById',
      account_key: req.body?.account_key || req.query?.account_key || 'unknown',
      httpStatus: err?.status || null,
      message: `Failed to fetch BigCommerce order: ${err?.message || 'Unknown error'}`,
      detail: err?.data || null,
      timestamp: new Date().toISOString(),
    }));
    return sendApiError(res, err?.status || 500, err?.message || 'Failed to fetch BigCommerce order', err?.data);
  }
};

/** FinerWorks carrier name -> BigCommerce shipping_provider (blank = custom/other carrier). */
function bigcommerceShippingProvider(carrier) {
  const c = String(carrier || '').toLowerCase();
  if (c.includes('usps') || c.includes('postal')) return 'usps';
  if (c.includes('fedex')) return 'fedex';
  if (c.includes('ups')) return 'ups';
  if (c.includes('canada post')) return 'canadapost';
  if (c.includes('royal mail')) return 'royalmail';
  if (c.includes('australia post') || c.includes('auspost')) return 'auspost';
  return '';
}

/**
 * POST /bigcommerce/fulfill-order — creates a BigCommerce shipment with the tracking number,
 * which moves the order to Shipped (or Partially Shipped). FinerWorks calls this through the
 * order's webhook_order_status_url (account_key, orderNumber, order_id in the query string).
 *
 * Body/query: account_key, order_id (required); trackingNumber / tracking_number (optional:
 * looked up from FinerWorks by orderNumber when missing); orderNumber / order_po; carrier.
 * Only the FinerWorks (AP-SKU) line items are put on the shipment; if the order has none,
 * every line item is. Re-sending the same tracking number is a no-op.
 */
const fulfillBigcommerceOrderWithTrackingInfo = async (req, res) => {
  try {
    const src = { ...req.query, ...req.body };
    const orderIdRaw = src.order_id ?? src.orderId;
    if (orderIdRaw == null || String(orderIdRaw).trim() === '') {
      return sendApiError(res, 400, 'Missing required parameter: order_id');
    }
    const orderId = String(orderIdRaw).replace(/^BC/i, '').trim();
    const { account_key, connection } = await resolveConnection(src.account_key);
    const orderNumber = src.orderNumber || src.order_po || `BC${orderId}`;

    let trackingNumber = src.trackingNumber || src.tracking_number || null;
    let carrier = src.carrier || src.shipping_provider || null;
    if (!trackingNumber) {
      const statusData = await finerworksService.GET_ORDER_STATUS({ order_pos: [orderNumber], account_key });
      const shipment = statusData?.orders?.[0]?.shipments?.[0] || null;
      trackingNumber = shipment?.tracking_number || null;
      carrier = carrier || shipment?.carrier || shipment?.shipping_carrier || null;
    }
    if (!trackingNumber) {
      return sendApiError(res, 400, 'Missing required parameter: trackingNumber (or an orderNumber FinerWorks has shipped)');
    }

    const order = await fetchBigcommerceOrderDetails(connection, orderId);
    if (!order) return sendApiError(res, 404, `BigCommerce order not found for id: ${orderId}`);

    const existing = await getV2List(connection, `/v2/orders/${encodeURIComponent(orderId)}/shipments`);
    const duplicate = existing.find((s) => String(s?.tracking_number || '') === String(trackingNumber));
    if (duplicate) {
      return res.status(200).json({ success: true, alreadyFulfilled: true, message: 'BigCommerce order already has a shipment with this tracking number', shipment: duplicate });
    }

    const address = order.shipping_addresses[0];
    if (!address?.id) return sendApiError(res, 422, 'BigCommerce order has no shipping address to ship to');

    const shippedQty = new Map();
    for (const s of existing) {
      for (const it of Array.isArray(s?.items) ? s.items : []) {
        shippedQty.set(String(it.order_product_id), (shippedQty.get(String(it.order_product_id)) || 0) + Number(it.quantity || 0));
      }
    }
    const finerworksItems = order.products.filter((p) => isFinerWorksSku(p?.sku));
    const items = (finerworksItems.length ? finerworksItems : order.products)
      .map((p) => ({ order_product_id: p.id, quantity: Number(p.quantity || 0) - (shippedQty.get(String(p.id)) || 0) }))
      .filter((i) => i.quantity > 0);
    if (!items.length) {
      return res.status(200).json({ success: true, alreadyFulfilled: true, message: 'All line items on this BigCommerce order are already shipped' });
    }

    const provider = bigcommerceShippingProvider(carrier);
    const r = await bigcommerceApiCall({
      connection,
      method: 'POST',
      path: `/v2/orders/${encodeURIComponent(orderId)}/shipments`,
      body: {
        order_address_id: address.id,
        tracking_number: String(trackingNumber),
        shipping_provider: provider,
        ...(provider ? {} : carrier ? { tracking_carrier: String(carrier).toLowerCase() } : {}),
        comments: 'Fulfilled by FinerWorks',
        items,
      },
    });
    if (r.status < 200 || r.status >= 300) throw bigcommerceHttpError('Failed to create BigCommerce shipment', r);

    console.log(JSON.stringify({
      level: 'INFO',
      platform: 'bigcommerce',
      method: req.method,
      api: req.originalUrl || req.url,
      function: 'fulfillBigcommerceOrderWithTrackingInfo',
      operation: 'BigCommerce order fulfilled with tracking info successfully',
      account_key,
      result: { order_id: orderId, trackingNumber, carrier, items: items.length },
      timestamp: new Date().toISOString(),
    }));
    return res.status(200).json({ success: true, message: 'BigCommerce order fulfilled with tracking info', shipment: r.data });
  } catch (err) {
    console.error(JSON.stringify({
      level: 'ERROR',
      platform: 'bigcommerce',
      source: err?.data?.bigcommerceStatus ? 'bigcommerce_api' : err?.response ? 'finerworks_api' : 'lambda',
      function: 'fulfillBigcommerceOrderWithTrackingInfo',
      account_key: req.body?.account_key || req.query?.account_key || 'unknown',
      order_id: req.body?.order_id || req.query?.order_id || 'unknown',
      httpStatus: err?.status || err?.response?.status || null,
      message: `BigCommerce order fulfillment failed: ${err?.message || 'Unknown error'}`,
      detail: err?.data || null,
      timestamp: new Date().toISOString(),
    }));
    return sendApiError(res, err?.status || err?.response?.status || 500, err?.message || 'BigCommerce order fulfillment failed', err?.data);
  }
};

module.exports = {
  bigcommerceApiCall,
  fetchBigcommerceOrderDetails,
  submitBigcommerceOrderToFinerWorks,
  getBigcommerceOrders,
  getBigcommerceOrderById,
  fulfillBigcommerceOrderWithTrackingInfo,
};
