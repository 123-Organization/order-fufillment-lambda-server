const finerworksService = require('../helpers/finerworks-service');
const { sendApiError } = require('../helpers/api-error');
const {
  resolveBigcartelAuth,
  bigcartelApiCall,
  flattenJsonApiResource,
  summarizeBigcartelHttpError,
  extractSkuFromDescription,
  buildOptionSku,
} = require('./bigcartel-orders');
const { getBigcartelConnection } = require('./bigcartel-auth');
const debug = require('debug');
const log = debug('app:bigcartelProducts');

/**
 * Big Cartel product sync is LINK-ONLY, unlike every other platform's sync in this codebase.
 *
 * Big Cartel's public API (developers.bigcartel.com/api/v1) has no endpoint to create a product,
 * add product options (variants) or upload images — Products only supports list, get, update
 * (name/description/status/on_sale/permalink/password) and reposition. So OFA can't push
 * FinerWorks products into a Big Cartel shop; the merchant creates them in Big Cartel admin, and
 * this sync links each one to its FinerWorks SKU:
 *
 *   1. Fetch every product in the shop (options come back in the JSON:API `included` array).
 *   2. Optionally write a `SKU:<base>` marker onto products listed in `assign_skus` (PATCH
 *      description) — the same marker bigcartel-orders.js reads to resolve order line items.
 *   3. Derive each option's SKU with buildOptionSku (base SKU, plus the option name when the
 *      product has more than one option) and match it against the FinerWorks products posted.
 *   4. Write bigcartel_product_id / bigcartel_variant_id (the option id) back to FinerWorks
 *      virtual inventory, same as square_product_id / ebay_product_id for other platforms.
 */

const PRODUCTS_PAGE_LIMIT = 100;
const MAX_PAGES = 50;

function normalizeSku(v) {
  if (v == null) return null;
  const s = String(v).trim();
  return s || null;
}

function skuKey(sku) {
  return String(sku).trim().toUpperCase();
}

function pickName(p) {
  return (
    (p?.name && String(p.name).trim()) ||
    (p?.title && String(p.title).trim()) ||
    (p?.product_name && String(p.product_name).trim()) ||
    (p?.sku && String(p.sku).trim()) ||
    'Untitled'
  );
}

function pickQty(p) {
  const q = Number(p?.quantity_in_stock ?? p?.quantity ?? p?.inventory_quantity ?? 0);
  return Number.isFinite(q) && q >= 0 ? Math.round(q) : 0;
}

function bigcartelError(message, response) {
  const summary = summarizeBigcartelHttpError({ response });
  const err = new Error(`${message}: ${summary.message}`);
  err.status = response?.status >= 400 ? response.status : 502;
  err.data = summary;
  return err;
}

/** Flattens one product resource and attaches its options from the response's `included`. */
function productWithOptions(resource, optionsById) {
  const product = flattenJsonApiResource(resource);
  if (!product) return null;
  const refs = Array.isArray(resource?.relationships?.options?.data) ? resource.relationships.options.data : [];
  product.options = refs.map((ref) => optionsById.get(String(ref.id)) || { id: String(ref.id), name: null });
  return product;
}

function optionsByIdFrom(body) {
  const included = Array.isArray(body?.included) ? body.included : [];
  return new Map(
    included
      .filter((i) => i?.type === 'product_options')
      .map((i) => [String(i.id), flattenJsonApiResource(i)])
  );
}

async function fetchAllBigcartelProducts({ accessToken, accountId }) {
  const products = [];
  let offset = 0;
  for (let page = 0; page < MAX_PAGES; page++) {
    const r = await bigcartelApiCall({
      method: 'GET',
      path: `/v1/accounts/${accountId}/products`,
      accessToken,
      params: { 'page[limit]': PRODUCTS_PAGE_LIMIT, 'page[offset]': offset },
    });
    if (r.status < 200 || r.status >= 300) throw bigcartelError('Big Cartel product list failed', r);
    const data = Array.isArray(r.data?.data) ? r.data.data : [];
    const optionsById = optionsByIdFrom(r.data);
    for (const res of data) {
      const p = productWithOptions(res, optionsById);
      if (p) products.push(p);
    }
    // Advance by what actually came back, in case Big Cartel caps page[limit] below ours.
    offset += data.length;
    const total = Number(r.data?.meta?.count);
    if (!data.length || (Number.isFinite(total) && offset >= total)) break;
  }
  return products;
}

async function fetchBigcartelProduct({ accessToken, accountId, productId }) {
  const r = await bigcartelApiCall({
    method: 'GET',
    path: `/v1/accounts/${accountId}/products/${encodeURIComponent(productId)}`,
    accessToken,
  });
  if (r.status === 404) return null;
  if (r.status < 200 || r.status >= 300) throw bigcartelError(`Failed to fetch Big Cartel product ${productId}`, r);
  return productWithOptions(r.data?.data, optionsByIdFrom(r.data));
}

/** Every SKU a Big Cartel product resolves to, one entry per option. Empty when the description
 * has no `SKU:` marker. */
function skuEntriesForProduct(product) {
  const base = extractSkuFromDescription(product?.description);
  if (!base) return [];
  const options = Array.isArray(product.options) && product.options.length ? product.options : [null];
  const optionCount = Array.isArray(product.options) ? product.options.length : 0;
  return options.map((o) => ({
    sku: buildOptionSku(base, o?.name, optionCount),
    product_id: String(product.id),
    product_name: product.name || null,
    option_id: o?.id != null ? String(o.id) : null,
    option_name: o?.name || null,
  }));
}

/** SKU -> Big Cartel product/option. A SKU two products both resolve to is ambiguous and is
 * recorded in `duplicates` rather than linked to either. */
function indexBigcartelSkus(products) {
  const bySku = new Map();
  const duplicates = new Map();
  const withoutSku = [];
  for (const p of products) {
    const entries = skuEntriesForProduct(p);
    if (!entries.length) {
      withoutSku.push({ product_id: String(p.id), name: p.name || null });
      continue;
    }
    for (const e of entries) {
      const key = skuKey(e.sku);
      if (duplicates.has(key)) {
        duplicates.get(key).push(e);
      } else if (bySku.has(key)) {
        duplicates.set(key, [bySku.get(key), e]);
        bySku.delete(key);
      } else {
        bySku.set(key, e);
      }
    }
  }
  return { bySku, duplicates, withoutSku };
}

/**
 * Appends `SKU:<sku>` to a product's description so the SKU marker convention can be set from
 * OFA instead of by hand. Refuses to overwrite a different marker that's already there — that
 * text is the merchant's, and silently replacing it would relink their orders.
 */
async function assignSkuMarker({ accessToken, accountId, product, sku }) {
  const existing = extractSkuFromDescription(product.description);
  if (existing && skuKey(existing) === skuKey(sku)) return { product_id: String(product.id), sku, changed: false };
  if (existing) {
    const err = new Error(`Product already has a different SKU marker (SKU:${existing}); change it in Big Cartel admin`);
    err.status = 409;
    throw err;
  }
  const current = typeof product.description === 'string' ? product.description.replace(/\s+$/, '') : '';
  const description = current ? `${current}\n\nSKU:${sku}` : `SKU:${sku}`;
  const r = await bigcartelApiCall({
    method: 'PATCH',
    path: `/v1/accounts/${accountId}/products/${encodeURIComponent(product.id)}`,
    accessToken,
    body: { data: { id: String(product.id), type: 'products', attributes: { description } } },
  });
  if (r.status < 200 || r.status >= 300) throw bigcartelError(`Failed to update Big Cartel product ${product.id}`, r);
  product.description = r.data?.data?.attributes?.description ?? description;
  return { product_id: String(product.id), sku, changed: true };
}

/** Writes the Big Cartel ids onto one FinerWorks virtual inventory row. */
async function linkVirtualInventory(accountKey, src, match) {
  return finerworksService.UPDATE_VIRTUAL_INVENTORY({
    virtual_inventory: [
      {
        sku: normalizeSku(src.sku),
        asking_price: src?.asking_price ?? src?.per_item_price ?? src?.price_details?.product_price ?? src?.total_price ?? 0,
        name: pickName(src),
        description: src?.description_long ?? src?.description_short ?? '',
        quantity_in_stock: pickQty(src),
        track_inventory: true,
        third_party_integrations: {
          ...(src?.third_party_integrations || {}),
          bigcartel_product_id: match.product_id,
          ...(match.option_id ? { bigcartel_variant_id: match.option_id } : {}),
        },
      },
    ],
    account_key: String(accountKey).trim(),
  });
}

function isLinkedTo(src, match) {
  const tpi = src?.third_party_integrations || {};
  return (
    String(tpi.bigcartel_product_id || '') === match.product_id &&
    String(tpi.bigcartel_variant_id || '') === String(match.option_id || '')
  );
}

/**
 * POST /bigcartel/sync-products — link FinerWorks products to existing Big Cartel products.
 * Body: account_key, productList/productsList (required, same shape as other platforms' syncs).
 * Optional:
 *   assign_skus: [{ product_id, sku }] — write `SKU:<sku>` onto those Big Cartel products first
 *     (sku is the BASE SKU; for a multi-option product each option's SKU is base + option name).
 *   dry_run: true — report matches without writing anything to Big Cartel or FinerWorks.
 *   force: true — relink products that already carry a bigcartel_product_id.
 */
const syncBigcartelProducts = async (req, res) => {
  try {
    const account_key = req.body?.account_key || req.query?.account_key;
    const rawProducts =
      (Array.isArray(req.body?.productList) ? req.body.productList : null) ||
      (Array.isArray(req.body?.productsList) ? req.body.productsList : []);
    if (!rawProducts.length) return sendApiError(res, 400, 'productList / productsList must be a non-empty array');
    const dryRun = req.body?.dry_run === true;
    const force = req.body?.force === true;
    const assignSkus = Array.isArray(req.body?.assign_skus) ? req.body.assign_skus : [];

    const { accessToken, accountId } = await resolveBigcartelAuth({ account_key });
    const products = await fetchAllBigcartelProducts({ accessToken, accountId });
    const productsById = new Map(products.map((p) => [String(p.id), p]));

    const skuAssignments = [];
    for (const a of assignSkus) {
      const productId = a?.product_id != null ? String(a.product_id).trim() : '';
      const sku = normalizeSku(a?.sku);
      const product = productsById.get(productId);
      if (!productId || !sku) {
        skuAssignments.push({ product_id: productId || null, sku, success: false, error: 'product_id and sku are required' });
      } else if (!product) {
        skuAssignments.push({ product_id: productId, sku, success: false, error: 'Big Cartel product not found in this shop' });
      } else if (dryRun) {
        skuAssignments.push({ product_id: productId, sku, success: true, dryRun: true });
      } else {
        try {
          skuAssignments.push({ ...(await assignSkuMarker({ accessToken, accountId, product, sku })), success: true });
        } catch (e) {
          skuAssignments.push({ product_id: productId, sku, success: false, error: e?.message || 'Unknown error' });
        }
      }
    }
    if (dryRun) {
      // Preview the assignments as if they had been written, so the match report reflects them.
      for (const a of skuAssignments) {
        const p = a.success && productsById.get(a.product_id);
        if (p && !extractSkuFromDescription(p.description)) p.description = `${p.description || ''}\n\nSKU:${a.sku}`;
      }
    }

    const { bySku, duplicates, withoutSku } = indexBigcartelSkus(products);
    const results = [];
    const matchedKeys = new Set();
    let linked = 0;
    let alreadyLinked = 0;
    let unmatched = 0;
    let failed = 0;

    for (const src of rawProducts) {
      const sku = normalizeSku(src?.sku);
      if (!sku) {
        failed += 1;
        results.push({ sku: null, success: false, error: 'Product has no sku' });
        continue;
      }
      const key = skuKey(sku);
      if (duplicates.has(key)) {
        failed += 1;
        results.push({
          sku,
          success: false,
          error: 'More than one Big Cartel product resolves to this SKU; fix the SKU: markers so only one does',
          bigcartelMatches: duplicates.get(key),
        });
        continue;
      }
      const match = bySku.get(key);
      if (!match) {
        unmatched += 1;
        results.push({ sku, success: false, status: 'unmatched', error: 'No Big Cartel product option resolves to this SKU' });
        continue;
      }
      matchedKeys.add(key);
      const base = { sku, bigcartelProductId: match.product_id, bigcartelVariantId: match.option_id, bigcartelProductName: match.product_name, bigcartelOptionName: match.option_name };
      const existingId = src?.third_party_integrations?.bigcartel_product_id;
      if (isLinkedTo(src, match) || (existingId && !force)) {
        alreadyLinked += 1;
        results.push({ ...base, success: true, status: 'already_linked', ...(String(existingId) !== match.product_id ? { linkedProductId: String(existingId), hint: 'Pass force: true to relink' } : {}) });
        continue;
      }
      if (dryRun) {
        linked += 1;
        results.push({ ...base, success: true, status: 'would_link' });
        continue;
      }
      try {
        const result = await linkVirtualInventory(account_key, src, match);
        linked += 1;
        results.push({ ...base, success: true, status: 'linked', virtualInventoryUpdate: result });
      } catch (e) {
        failed += 1;
        results.push({ ...base, success: false, error: `FinerWorks virtual inventory update failed: ${e?.message || 'Unknown error'}` });
      }
    }

    // Big Cartel options with a SKU that no posted FinerWorks product claimed.
    const unmatchedBigcartel = [...bySku.entries()].filter(([k]) => !matchedKeys.has(k)).map(([, e]) => e);

    console.log(JSON.stringify({
      level: 'INFO',
      platform: 'bigcartel',
      method: req.method,
      api: req.originalUrl || req.url,
      function: 'syncBigcartelProducts',
      operation: 'Big Cartel products sync completed',
      account_key: String(account_key).trim(),
      result: { linked, alreadyLinked, unmatched, failed, bigcartelProducts: products.length, dryRun },
      timestamp: new Date().toISOString(),
    }));
    return res.status(200).json({
      success: failed === 0,
      dryRun,
      linked,
      alreadyLinked,
      unmatched,
      failed,
      bigcartelProductCount: products.length,
      ...(skuAssignments.length ? { skuAssignments } : {}),
      results,
      unmatchedBigcartel,
      bigcartelProductsWithoutSku: withoutSku,
    });
  } catch (err) {
    console.error(JSON.stringify({
      level: 'ERROR',
      platform: 'bigcartel',
      source: err?.data ? 'bigcartel_api' : 'lambda',
      function: 'syncBigcartelProducts',
      account_key: req.body?.account_key || req.query?.account_key || 'unknown',
      httpStatus: err?.response?.status || err?.status || null,
      message: `Failed to sync Big Cartel products: ${err?.message || 'Unknown error'}`,
      detail: err?.data || summarizeBigcartelHttpError(err),
      timestamp: new Date().toISOString(),
    }));
    return sendApiError(res, err?.status || 500, err?.message || 'Unknown error', err?.data);
  }
};

/**
 * Handles a product.created / product.updated / product.deleted webhook event (already
 * signature-verified and routed by bigcartelWebhook in platform-order-sync.js).
 *
 * Re-fetches the product rather than trusting the payload, then links every FinerWorks SKU its
 * options resolve to — so a merchant who adds or edits a `SKU:` marker in Big Cartel admin gets
 * linked without running /bigcartel/sync-products again. product.deleted is acknowledged only:
 * FinerWorks can't be searched by bigcartel_product_id, so stale links are left for the next
 * sync (and order sync ignores products that no longer exist).
 *
 * Returns { status, body } — 2xx for anything Big Cartel shouldn't retry, 5xx for transient
 * failures so Big Cartel's retry (up to 7 days) picks them up.
 */
async function handleBigcartelProductWebhookEvent({ eventType, bigcartelAccountId, payload, account_key }) {
  const productId = payload?.id ?? payload?.data?.id ?? null;
  if (eventType === 'product.deleted') {
    return { status: 200, body: { success: true, ignored: true, message: 'product.deleted acknowledged; links are cleared on the next sync', productId } };
  }
  if (!productId) return { status: 400, body: { success: false, message: 'Missing product id in Big Cartel webhook payload' } };

  const conn = await getBigcartelConnection(account_key);
  if (!conn?.access_token || !conn?.account_id) {
    return { status: 200, body: { success: true, ignored: true, message: 'No Big Cartel connection for this account' } };
  }
  if (bigcartelAccountId && String(bigcartelAccountId) !== String(conn.account_id)) {
    return { status: 200, body: { success: true, ignored: true, message: 'Webhook account_id does not match this account\'s Big Cartel connection' } };
  }

  const product = await fetchBigcartelProduct({ accessToken: conn.access_token, accountId: conn.account_id, productId });
  if (!product) return { status: 200, body: { success: true, ignored: true, message: `Big Cartel product ${productId} no longer exists` } };

  const entries = skuEntriesForProduct(product);
  if (!entries.length) {
    return { status: 200, body: { success: true, ignored: true, message: 'Product description has no SKU: marker', productId: String(productId) } };
  }

  const resp = await finerworksService.LIST_VIRTUAL_INVENTORY({ sku_filter: entries.map((e) => e.sku), account_key });
  const fwProducts = Array.isArray(resp?.products) ? resp.products : [];
  const fwBySku = new Map(fwProducts.filter((p) => normalizeSku(p?.sku)).map((p) => [skuKey(p.sku), p]));

  const results = [];
  for (const e of entries) {
    const src = fwBySku.get(skuKey(e.sku));
    if (!src) {
      results.push({ sku: e.sku, status: 'not_in_finerworks' });
    } else if (isLinkedTo(src, e)) {
      results.push({ sku: e.sku, status: 'already_linked' });
    } else {
      try {
        await linkVirtualInventory(account_key, src, e);
        results.push({ sku: e.sku, status: 'linked', bigcartelVariantId: e.option_id });
      } catch (err) {
        log('product webhook link failed sku=%s: %s', e.sku, err?.message);
        return { status: 502, body: { success: false, message: `FinerWorks virtual inventory update failed for ${e.sku}: ${err?.message || 'Unknown error'}`, results } };
      }
    }
  }
  return { status: 200, body: { success: true, productId: String(productId), results } };
}

module.exports = {
  syncBigcartelProducts,
  handleBigcartelProductWebhookEvent,
  fetchAllBigcartelProducts,
  indexBigcartelSkus,
  skuEntriesForProduct,
};
