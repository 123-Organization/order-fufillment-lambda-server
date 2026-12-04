const axios = require('axios');
const crypto = require('crypto');
const finerworksService = require('../helpers/finerworks-service');
const debug = require('debug');
const { sendApiError } = require('../helpers/api-error');
const { logIncomingRequest, redactAndTruncate } = require('../helpers/request-log');
const {
  shopifyGraphql,
  legacyIdFromGid,
  toGid,
  listShopifyWebhooks: listShopifyWebhookSubscriptions,
  deleteShopifyWebhook: deleteShopifyWebhookSubscription,
} = require('../helpers/shopify-webhook-api');
const log = debug('app:shopifyOrders');

const normalizeShopDomain = (shopInput) => {
  if (!shopInput) return null;
  let shopDomain = shopInput.trim().toLowerCase();
  if (!shopDomain.includes('.')) {
    shopDomain = `${shopDomain}.myshopify.com`;
  }
  if (!shopDomain.endsWith('.myshopify.com')) {
    // If user passed full domain that isn't myshopify subdomain, keep as-is
    // but most Shopify Admin API calls expect *.myshopify.com
    // We'll assume provided input is correct in that case
    return shopDomain;
  }
  return shopDomain;
};

/** Match Shopify shipping line to a shipping option id. Sets code to option.id (never shipping_code).
 *  Tries: (1) title vs shipping_method, (2) Shopify carrier code (edge.node.code) vs shipping_code. */
const matchShippingOptionId = (title, options, carrierCodeFromShopify = null) => {
  console.log('title====', title);
  console.log('options====', options);
  console.log('carrierCodeFromShopify====', carrierCodeFromShopify);
  if (!Array.isArray(options) || !options.length) return null;
  const opts = options;
  // console.log("opts====",opts);

  const byTitle = (t) => {
    if (!t) return null;
    const exact = opts.find((o) => o?.shipping_method === t);
    console.log('exact===', exact);
    if (exact) return exact.id;
    const prefix = opts.find((o) => String(o?.shipping_method || '').startsWith(t));
    console.log('prefix=====', prefix);
    if (prefix) return prefix.id;
    const contains = opts.find((o) =>
      String(o?.shipping_method || '')
        .toLowerCase()
        .includes(t.toLowerCase())
    );
    return contains ? contains.id : null;
  };

  const idByTitle = byTitle(title != null ? String(title).trim() : '');
  console.log('idByTitle====', idByTitle);
  if (idByTitle != null) return idByTitle;

  const code = carrierCodeFromShopify != null ? String(carrierCodeFromShopify).trim() : '';
  console.log('code=====', code);
  if (code) {
    console.log('enetered the code====');
    const byCode = opts.find((o) => String(o?.shipping_code || '').trim() === code);
    if (byCode) return byCode.id;
  }
  return null;
};

const SHIPPING_FEES_URL =
  process.env.SHIPPING_FEES_URL || 'https://shopify.finerworks.com/api/shipping-fees';

const getShopShippingMarkupPercent = async (shopInput) => {
  const shop = normalizeShopDomain(shopInput);
  if (!shop) return null;

  try {
    const resp = await axios.get(SHIPPING_FEES_URL, {
      params: { shop },
      timeout: 8000,
    });

    const data = resp?.data;
    const percent =
      data?.success === true &&
        data?.hasMarkup === true &&
        String(data?.markup?.type).toLowerCase() === 'percent'
        ? Number(data?.markup?.value)
        : null;

    if (!Number.isFinite(percent) || percent <= 0) return null;
    return percent;
  } catch (err) {
    // If the markup service is down, we still want to return base rates.
    console.error(
      'Failed to fetch shipping markup percent:',
      err?.response?.data || err?.message || err
    );
    return null;
  }
};

// Reusable GraphQL mutation for creating a Shopify product
// NOTE: media is provided as a separate argument, NOT inside ProductInput.
const PRODUCT_CREATE_MUTATION = `
  mutation productCreate($input: ProductInput!, $media: [CreateMediaInput!]) {
    productCreate(input: $input, media: $media) {
      product {
        id
        title
        handle
        status
        media(first: 5) {
          nodes {
            ... on MediaImage {
              id
              image {
                url
                altText
              }
            }
          }
        }
        variants(first: 1) {
          nodes {
            id
            sku
            inventoryItem {
              id
            }
          }
        }
      }
      userErrors {
        field
        message
      }
    }
  }
`;

// Map incoming inventory product to Shopify ProductInput
const mapInventoryProductToShopifyInput = (product) => {
  const labels = Array.isArray(product?.labels) ? product.labels : [];

  const findLabelValue = (key) => {
    const entry = labels.find((l) => String(l.key).toLowerCase() === String(key).toLowerCase());
    return entry ? entry.value : null;
  };

  const title =
    product?.name ||
    findLabelValue('title') ||
    product?.sku ||
    product?.product_code ||
    'Untitled Product';
  const descriptionHtml = product?.description_long || product?.description_short || '';
  const productType = findLabelValue('type') || null;

  const tags = labels.map((l) => `${l.key}: ${l.value}`);

  // Optional: product options (for variants) can be precomputed and attached
  // to the product object as `product.productOptions` by higher-level logic
  // (for example, based on grouped variants sharing the same image_guid).
  const productOptions = Array.isArray(product?.productOptions) ? product.productOptions : null;

  // NOTE:
  // New Shopify Product APIs (2024-04+) no longer allow variants/images/media
  // on ProductInput. We create a basic product here, then attach media and
  // inventory separately.
  const input = {
    title,
    descriptionHtml,
    status: 'ACTIVE',
    tags: tags.length ? tags : undefined,
    productType: productType || undefined,
    productOptions: productOptions || undefined,
    // Add product_guid as a custom metafield for every product when present
    metafields:
      product?.product_guid != null && String(product.product_guid).trim() !== ''
        ? [
          {
            namespace: 'custom',
            key: 'product_guid',
            type: 'single_line_text_field',
            value: String(product.product_guid).trim(),
          },
        ]
        : undefined,
  };

  // Remove undefined fields to keep the payload clean
  Object.keys(input).forEach((key) => {
    if (input[key] === undefined || input[key] === null) {
      delete input[key];
    }
  });

  return input;
};

// Low-level helper to call Shopify productCreate
const createShopifyProduct = async ({ shopDomain, accessToken, apiVersion, product }) => {
  const endpoint = `https://${shopDomain}/admin/api/${apiVersion}/graphql.json`;
  const headers = {
    'X-Shopify-Access-Token': accessToken,
    'Content-Type': 'application/json',
  };

  const input = mapInventoryProductToShopifyInput(product);

  // Build media array from product image URLs (if any)
  const media = [];
  if (product?.image_url_1) {
    media.push({
      alt: product?.name || product?.sku || null,
      mediaContentType: 'IMAGE',
      originalSource: product.image_url_1,
    });
  }

  let resp;
  try {
    resp = await axios.post(
      endpoint,
      {
        query: PRODUCT_CREATE_MUTATION,
        variables: {
          input,
          // If no media, pass null so GraphQL can accept optional variable
          media: media.length ? media : null,
        },
      },
      { headers }
    );
  } catch (err) {
    const status = err?.response?.status || 500;
    const message =
      (err?.response?.data && (err.response.data.errors || err.response.data.error)) ||
      err.message ||
      'Request failed';
    const error = new Error(typeof message === 'string' ? message : JSON.stringify(message));
    error.status = status;
    throw error;
  }

  if (resp.data.errors) {
    const message = Array.isArray(resp.data.errors)
      ? resp.data.errors.map((e) => e.message).join('; ')
      : 'Unknown GraphQL error';
    const error = new Error(message);
    error.status = 502;
    throw error;
  }

  const createPayload = resp.data?.data?.productCreate;
  if (!createPayload) {
    const error = new Error('Invalid Shopify response for productCreate');
    error.status = 502;
    throw error;
  }

  if (Array.isArray(createPayload.userErrors) && createPayload.userErrors.length > 0) {
    const message = createPayload.userErrors
      .map((e) => `${e.field ? e.field.join('.') : 'error'}: ${e.message}`)
      .join('; ');
    const error = new Error(message);
    error.status = 400;
    throw error;
  }

  return createPayload.product;
};

// (Image media is now attached via the productCreate media argument; no separate mutation needed here.)

// Query to get available locations (we'll choose a sensible default in code)
const LOCATIONS_QUERY = `
{
  locations(first: 20) {
    edges {
      node {
        id
        name
      }
    }
  }
}
`;

const formatShopifyRequestError = (err, fallback = 'Shopify request failed') => {
  if (err?.response?.data) {
    const data = err.response.data;
    if (Array.isArray(data.errors) && data.errors.length) {
      const message = data.errors
        .map((e) => (typeof e === 'string' ? e : e?.message))
        .filter(Boolean)
        .join('; ');
      if (message) return message;
    }
    if (typeof data.errors === 'string' && data.errors.trim()) {
      return data.errors;
    }
    if (data.error) {
      return typeof data.error === 'string' ? data.error : JSON.stringify(data.error);
    }
  }
  if (err?.message && String(err.message).trim()) {
    return String(err.message).trim();
  }
  return fallback;
};

const fetchOnlineFulfillmentLocations = async ({ shopDomain, accessToken, apiVersion }) => {
  const version = String(apiVersion || process.env.SHOPIFY_API_VERSION || '2025-10').trim();
  const endpoint = `https://${shopDomain}/admin/api/${version}/graphql.json`;
  const headers = {
    'X-Shopify-Access-Token': accessToken,
    'Content-Type': 'application/json',
  };

  try {
    const resp = await axios.post(
      endpoint,
      {
        query: LOCATIONS_QUERY,
        variables: {},
      },
      { headers }
    );

    if (Array.isArray(resp.data?.errors) && resp.data.errors.length) {
      const message = resp.data.errors
        .map((e) => (typeof e === 'string' ? e : e?.message))
        .filter(Boolean)
        .join('; ');
      const error = new Error(message || 'Shopify GraphQL error while fetching locations');
      error.status = 502;
      throw error;
    }

    const edges = resp.data?.data?.locations?.edges || [];
    if (!edges.length) {
      return [];
    }

    const locations = edges.map((e) => e?.node).filter((node) => node?.id);
    locations.sort((a, b) => {
      const aIsShop = String(a.name || '')
        .toLowerCase()
        .includes('shop location');
      const bIsShop = String(b.name || '')
        .toLowerCase()
        .includes('shop location');
      if (aIsShop !== bIsShop) return aIsShop ? -1 : 1;
      return String(a.name || '').localeCompare(String(b.name || ''));
    });

    return locations.map((node) => node.id);
  } catch (err) {
    const error = new Error(formatShopifyRequestError(err, 'Failed to fetch Shopify locations'));
    error.status = err?.response?.status || err?.status || 500;
    throw error;
  }
};

const fetchPrimaryLocation = async (params) => {
  const locationIds = await fetchOnlineFulfillmentLocations(params);
  return locationIds[0] || null;
};

const resolveQuantityInStock = (src, defaultQty = 10) => {
  if (typeof src?.quantity_in_stock === 'number') return src.quantity_in_stock;
  if (typeof src?.quantity === 'number') return src.quantity;
  return defaultQty;
};

// Query to list delivery (shipping) profiles via GraphQL Admin API
const DELIVERY_PROFILES_QUERY = `
{
  deliveryProfiles(first: 50) {
    edges {
      node {
        id
        name
      }
    }
  }
}
`;

// Fetch a delivery profile GID by its human-readable name (e.g. "FinerWorks Shipping")
const fetchDeliveryProfileGidByName = async ({
  shopDomain,
  accessToken,
  apiVersion,
  profileName,
}) => {
  const endpoint = `https://${shopDomain}/admin/api/${apiVersion}/graphql.json`;
  const headers = {
    'X-Shopify-Access-Token': accessToken,
    'Content-Type': 'application/json',
  };

  try {
    const resp = await axios.post(
      endpoint,
      {
        query: DELIVERY_PROFILES_QUERY,
        variables: {},
      },
      { headers }
    );
    if (resp.data.errors) {
      const message = Array.isArray(resp.data.errors)
        ? resp.data.errors.map((e) => e.message).join('; ')
        : 'Unknown GraphQL error';
      const error = new Error(message);
      error.status = 502;
      throw error;
    }

    const edges = resp.data?.data?.deliveryProfiles?.edges || [];
    if (!edges.length) {
      return null;
    }

    const matchEdge = edges.find(
      (e) => e?.node?.name && e.node.name.trim().toLowerCase() === profileName.trim().toLowerCase()
    );

    return matchEdge?.node?.id || null;
  } catch (err) {
    const status = err?.response?.status || 500;
    const message =
      (err?.response?.data && (err.response.data.errors || err.response.data.error)) ||
      err.message ||
      'Request failed';
    const error = new Error(typeof message === 'string' ? message : JSON.stringify(message));
    error.status = status;
    throw error;
  }
};

// GraphQL mutation to associate variants with a given delivery (shipping) profile
const DELIVERY_PROFILE_UPDATE_MUTATION = `
  mutation deliveryProfileUpdate($id: ID!, $profile: DeliveryProfileInput!) {
    deliveryProfileUpdate(id: $id, profile: $profile) {
      profile {
        id
      }
      userErrors {
        field
        message
      }
    }
  }
`;

const assignVariantsToShippingProfile = async ({
  shopDomain,
  accessToken,
  apiVersion,
  deliveryProfileGid,
  variantGids,
}) => {
  if (!deliveryProfileGid || !Array.isArray(variantGids) || !variantGids.length) {
    return null;
  }

  const endpoint = `https://${shopDomain}/admin/api/${apiVersion}/graphql.json`;
  const headers = {
    'X-Shopify-Access-Token': accessToken,
    'Content-Type': 'application/json',
  };

  try {
    const resp = await axios.post(
      endpoint,
      {
        query: DELIVERY_PROFILE_UPDATE_MUTATION,
        variables: {
          id: deliveryProfileGid,
          profile: {
            variantsToAssociate: variantGids,
          },
        },
      },
      { headers }
    );

    if (resp.data.errors) {
      const message = Array.isArray(resp.data.errors)
        ? resp.data.errors.map((e) => e.message).join('; ')
        : 'Unknown GraphQL error';
      const error = new Error(message);
      error.status = 502;
      throw error;
    }

    const payload = resp.data?.data?.deliveryProfileUpdate;
    if (!payload) {
      const error = new Error('Invalid Shopify response for deliveryProfileUpdate');
      error.status = 502;
      throw error;
    }

    if (Array.isArray(payload.userErrors) && payload.userErrors.length > 0) {
      const message = payload.userErrors
        .map((e) => `${e.field ? e.field.join('.') : 'error'}: ${e.message}`)
        .join('; ');
      const error = new Error(message);
      error.status = 400;
      throw error;
    }

    return payload.profile || null;
  } catch (err) {
    const status = err?.response?.status || 500;
    const message =
      (err?.response?.data && (err.response.data.errors || err.response.data.error)) ||
      err.message ||
      'Request failed';
    const error = new Error(typeof message === 'string' ? message : JSON.stringify(message));
    error.status = status;
    throw error;
  }
};

const dissociateVariantsFromShippingProfile = async ({
  shopDomain,
  accessToken,
  apiVersion,
  deliveryProfileGid,
  variantGids,
}) => {
  if (!deliveryProfileGid || !Array.isArray(variantGids) || !variantGids.length) {
    return null;
  }

  const endpoint = `https://${shopDomain}/admin/api/${apiVersion}/graphql.json`;
  const headers = {
    'X-Shopify-Access-Token': accessToken,
    'Content-Type': 'application/json',
  };

  try {
    const resp = await axios.post(
      endpoint,
      {
        query: DELIVERY_PROFILE_UPDATE_MUTATION,
        variables: {
          id: deliveryProfileGid,
          profile: {
            variantsToDissociate: variantGids,
          },
        },
      },
      { headers }
    );

    if (resp.data.errors) {
      const message = Array.isArray(resp.data.errors)
        ? resp.data.errors.map((e) => e.message).join('; ')
        : 'Unknown GraphQL error';
      const error = new Error(message);
      error.status = 502;
      throw error;
    }

    const payload = resp.data?.data?.deliveryProfileUpdate;
    if (!payload) {
      const error = new Error('Invalid Shopify response for deliveryProfileUpdate');
      error.status = 502;
      throw error;
    }

    if (Array.isArray(payload.userErrors) && payload.userErrors.length > 0) {
      const message = payload.userErrors
        .map((e) => `${e.field ? e.field.join('.') : 'error'}: ${e.message}`)
        .join('; ');
      const error = new Error(message);
      error.status = 400;
      throw error;
    }

    return payload.profile || null;
  } catch (err) {
    const error = new Error(formatShopifyRequestError(err, 'Failed to update Shopify delivery profile'));
    error.status = err?.response?.status || err?.status || 500;
    throw error;
  }
};

/**
 * By default keep synced products on Shopify's General shipping profile (which has active rates).
 * Assigning to "FinerWorks Shipping" without configured zone rates causes storefront "Sold out".
 */
const applyFinerWorksShippingProfileForVariants = async ({
  shopDomain,
  accessToken,
  apiVersion,
  deliveryProfileGid,
  variantGids,
  assignToFinerWorksProfile,
}) => {
  if (!deliveryProfileGid || !Array.isArray(variantGids) || !variantGids.length) {
    return null;
  }

  if (assignToFinerWorksProfile) {
    return assignVariantsToShippingProfile({
      shopDomain,
      accessToken,
      apiVersion,
      deliveryProfileGid,
      variantGids,
    });
  }

  return dissociateVariantsFromShippingProfile({
    shopDomain,
    accessToken,
    apiVersion,
    deliveryProfileGid,
    variantGids,
  });
};

// Create a new shipping profile restricted to US and CA via Shopify GraphQL Admin API.
const createUsCanadaShippingProfile = async (req, res) => {
  try {
    logIncomingRequest(log, {
      method: req.method,
      path: req.originalUrl || req.url,
      functionName: 'createUsCanadaShippingProfile',
      accountKey: req.body?.account_key || req.query?.account_key,
      body: req.body,
      query: req.query,
    });
    let accessToken = req.body?.access_token || req.headers['x-shopify-access-token'];
    const authHeader = req.headers?.authorization || req.headers?.Authorization;

    if (!accessToken && authHeader && authHeader.startsWith('Bearer ')) {
      accessToken = authHeader.slice(7).trim();
    }

    const storeName =
      req.body?.storeName ||
      req.body?.shop ||
      req.body?.store ||
      req.query?.storeName ||
      req.query?.shop;

    const profileName = req.body?.profileName || req.body?.name || 'US-CA Shipping Profile';
    const apiVersion = process.env.SHOPIFY_API_VERSION || '2025-10';

    if (!accessToken || !storeName) {
      log('createUsCanadaShippingProfile rejected: missing access_token/storeName');
      return sendApiError(res, 400, "Missing required parameters: access_token and storeName");
    }

    const shopDomain = normalizeShopDomain(storeName);
    if (!shopDomain || !shopDomain.match(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/)) {
      log('createUsCanadaShippingProfile rejected: invalid storeName %s', storeName);
      return sendApiError(res, 400, "Invalid storeName. Expected shopname or shopname.myshopify.com");
    }

    // Fetch primary location to attach to the delivery profile location group.
    let primaryLocationId = null;
    try {
      primaryLocationId = await fetchPrimaryLocation({ shopDomain, accessToken, apiVersion });
    } catch (locErr) {
      log('createUsCanadaShippingProfile: failed to fetch primary location for shop=%s: %s', shopDomain, locErr?.message || locErr);
      return sendApiError(res, locErr);
    }

    if (!primaryLocationId) {
      log('createUsCanadaShippingProfile rejected: no Shopify locations found for shop=%s', shopDomain);
      return sendApiError(res, 400, "No Shopify locations found; cannot create delivery profile");
    }

    const endpoint = `https://${shopDomain}/admin/api/${apiVersion}/graphql.json`;
    const headers = {
      'X-Shopify-Access-Token': accessToken,
      'Content-Type': 'application/json',
    };

    const mutation = `
      mutation createDeliveryProfile($profile: DeliveryProfileInput!) {
        deliveryProfileCreate(profile: $profile) {
          profile {
            id
            name
          }
          userErrors {
            field
            message
          }
        }
      }
    `;

    const variables = {
      profile: {
        name: profileName,
        locationGroupsToCreate: [
          {
            locationsToAdd: [primaryLocationId],
            zonesToCreate: [
              {
                name: 'United States',
                countries: [
                  {
                    code: 'US',
                    provinces: [
                      { code: 'AL' },
                      { code: 'AK' },
                      { code: 'AZ' },
                      { code: 'AR' },
                      { code: 'CA' },
                      { code: 'CO' },
                      { code: 'CT' },
                      { code: 'DE' },
                      { code: 'FL' },
                      { code: 'GA' },
                      { code: 'HI' },
                      { code: 'ID' },
                      { code: 'IL' },
                      { code: 'IN' },
                      { code: 'IA' },
                      { code: 'KS' },
                      { code: 'KY' },
                      { code: 'LA' },
                      { code: 'ME' },
                      { code: 'MD' },
                      { code: 'MA' },
                      { code: 'MI' },
                      { code: 'MN' },
                      { code: 'MS' },
                      { code: 'MO' },
                      { code: 'MT' },
                      { code: 'NE' },
                      { code: 'NV' },
                      { code: 'NH' },
                      { code: 'NJ' },
                      { code: 'NM' },
                      { code: 'NY' },
                      { code: 'NC' },
                      { code: 'ND' },
                      { code: 'OH' },
                      { code: 'OK' },
                      { code: 'OR' },
                      { code: 'PA' },
                      { code: 'RI' },
                      { code: 'SC' },
                      { code: 'SD' },
                      { code: 'TN' },
                      { code: 'TX' },
                      { code: 'UT' },
                      { code: 'VT' },
                      { code: 'VA' },
                      { code: 'WA' },
                      { code: 'WV' },
                      { code: 'WI' },
                      { code: 'WY' },
                      { code: 'DC' },
                    ],
                  },
                ],
              },
              {
                name: 'Canada',
                countries: [
                  {
                    code: 'CA',
                    provinces: [
                      { code: 'AB' },
                      { code: 'BC' },
                      { code: 'MB' },
                      { code: 'NB' },
                      { code: 'NL' },
                      { code: 'NS' },
                      { code: 'NT' },
                      { code: 'NU' },
                      { code: 'ON' },
                      { code: 'PE' },
                      { code: 'QC' },
                      { code: 'SK' },
                      { code: 'YT' },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    };

    const resp = await axios.post(endpoint, { query: mutation, variables }, { headers });

    if (resp.data.errors) {
      const message = Array.isArray(resp.data.errors)
        ? resp.data.errors.map((e) => e.message).join('; ')
        : 'Unknown GraphQL error';
      log('createUsCanadaShippingProfile: Shopify GraphQL error for shop=%s: %s', shopDomain, message);
      const error = new Error(message);
      error.status = 502;
      throw error;
    }

    const payload = resp.data?.data?.deliveryProfileCreate;
    if (!payload) {
      log('createUsCanadaShippingProfile: invalid Shopify response for shop=%s', shopDomain);
      return sendApiError(res, 502, "Invalid Shopify response for deliveryProfileCreate");
    }

    if (Array.isArray(payload.userErrors) && payload.userErrors.length > 0) {
      const message = payload.userErrors
        .map((e) => `${e.field ? e.field.join('.') : 'error'}: ${e.message}`)
        .join('; ');
      log('createUsCanadaShippingProfile rejected by Shopify for shop=%s: %s', shopDomain, message);
      return sendApiError(res, 400, message);
    }

    const successLog = JSON.stringify({
      level: 'INFO',
      platform: 'shopify',
      method: req.method,
      api: req.originalUrl || req.url,
      function: 'createUsCanadaShippingProfile',
      operation: 'US/CA delivery profile created successfully',
      account_key: req.body?.account_key || 'unknown',
      result: { shopDomain, profileId: payload.profile?.id || null },
      timestamp: new Date().toISOString(),
    });
    console.log(successLog);
    log('Success in createUsCanadaShippingProfile: %s', successLog);

    return res.status(200).json({
      success: true,
      shopDomain,
      profile: payload.profile,
    });
  } catch (err) {
    const errorJson = JSON.stringify({
      level: 'ERROR',
      platform: 'shopify',
      source: 'shopify_api',
      function: 'createUsCanadaShippingProfile',
      account_key: req.body?.account_key || 'unknown',
      httpStatus: err?.response?.status || err?.status || null,
      message: `Failed to create US/CA delivery profile: ${err?.message || 'Unknown error'}`,
      detail: err?.response?.data?.message || null,
      timestamp: new Date().toISOString(),
    });
    console.error(errorJson);
    log('Formatted error in createUsCanadaShippingProfile: %s', errorJson);
    return sendApiError(res, err);
  }
};

// Query and mutation helpers to publish products to a sales channel (e.g., Online Store)
// NOTE: Keep this query minimal to stay compatible with older API versions.
const PUBLICATIONS_QUERY = `
{
  publications(first: 20) {
    edges {
      node {
        id
        name
      }
    }
  }
}
`;

const PUBLISHABLE_PUBLISH_MUTATION = `
  mutation publishProduct($id: ID!, $input: [PublicationInput!]!) {
    publishablePublish(id: $id, input: $input) {
      publishable {
        ... on Product {
          id
        }
      }
      userErrors {
        field
        message
      }
    }
  }
`;

const fetchPrimaryPublication = async ({ shopDomain, accessToken, apiVersion }) => {
  const endpoint = `https://${shopDomain}/admin/api/${apiVersion}/graphql.json`;
  const headers = {
    'X-Shopify-Access-Token': accessToken,
    'Content-Type': 'application/json',
  };

  try {
    const resp = await axios.post(
      endpoint,
      {
        query: PUBLICATIONS_QUERY,
        variables: {},
      },
      { headers }
    );

    if (resp.data.errors) {
      const message = Array.isArray(resp.data.errors)
        ? resp.data.errors.map((e) => e.message).join('; ')
        : 'Unknown GraphQL error';
      const error = new Error(message);
      error.status = 502;
      throw error;
    }

    const edges = resp.data?.data?.publications?.edges || [];
    if (!edges.length) return null;

    // Prefer a publication whose name mentions "online store" (case-insensitive), otherwise first
    const onlineStorePub = edges.find(
      (e) =>
        e?.node?.name &&
        typeof e.node.name === 'string' &&
        e.node.name.toLowerCase().includes('online store')
    );

    const chosen = onlineStorePub || edges[0];
    return chosen.node.id;
  } catch (err) {
    const status = err?.response?.status || 500;
    const message =
      (err?.response?.data && (err.response.data.errors || err.response.data.error)) ||
      err.message ||
      'Request failed';
    const error = new Error(typeof message === 'string' ? message : JSON.stringify(message));
    error.status = status;
    throw error;
  }
};

const publishProductToPrimaryChannel = async ({
  shopDomain,
  accessToken,
  apiVersion,
  productId,
}) => {
  if (!productId) return null;

  const endpoint = `https://${shopDomain}/admin/api/${apiVersion}/graphql.json`;
  const headers = {
    'X-Shopify-Access-Token': accessToken,
    'Content-Type': 'application/json',
  };

  const publicationId = await fetchPrimaryPublication({ shopDomain, accessToken, apiVersion });
  if (!publicationId) {
    const error = new Error('No active publications found to publish product');
    error.status = 400;
    throw error;
  }

  const variables = {
    id: productId,
    input: [
      {
        publicationId,
        // publishDate: null // publish immediately
      },
    ],
  };

  try {
    const resp = await axios.post(
      endpoint,
      {
        query: PUBLISHABLE_PUBLISH_MUTATION,
        variables,
      },
      { headers }
    );

    if (resp.data.errors) {
      const message = Array.isArray(resp.data.errors)
        ? resp.data.errors.map((e) => e.message).join('; ')
        : 'Unknown GraphQL error';
      const error = new Error(message);
      error.status = 502;
      throw error;
    }

    const payload = resp.data?.data?.publishablePublish;
    if (!payload) {
      const error = new Error('Invalid Shopify response for publishablePublish');
      error.status = 502;
      throw error;
    }

    if (Array.isArray(payload.userErrors) && payload.userErrors.length > 0) {
      const message = payload.userErrors
        .map((e) => `${e.field ? e.field.join('.') : 'error'}: ${e.message}`)
        .join('; ');
      const error = new Error(message);
      error.status = 400;
      throw error;
    }

    return payload.publishable;
  } catch (err) {
    const status = err?.response?.status || 500;
    const message =
      (err?.response?.data && (err.response.data.errors || err.response.data.error)) ||
      err.message ||
      'Request failed';
    const error = new Error(typeof message === 'string' ? message : JSON.stringify(message));
    error.status = status;
    throw error;
  }
};

// Mutation to activate (stock) an inventory item at a location
const INVENTORY_ACTIVATE_MUTATION = `
  mutation inventoryActivate($inventoryItemId: ID!, $locationId: ID!) {
    inventoryActivate(inventoryItemId: $inventoryItemId, locationId: $locationId) {
      inventoryLevel {
        id
      }
      userErrors {
        field
        message
      }
    }
  }
`;

const ensureInventoryItemStockedAtLocation = async ({
  shopDomain,
  accessToken,
  apiVersion,
  inventoryItemId,
  locationId,
}) => {
  const endpoint = `https://${shopDomain}/admin/api/${apiVersion}/graphql.json`;
  const headers = {
    'X-Shopify-Access-Token': accessToken,
    'Content-Type': 'application/json',
  };

  const variables = {
    inventoryItemId,
    locationId,
  };

  try {
    const resp = await axios.post(
      endpoint,
      {
        query: INVENTORY_ACTIVATE_MUTATION,
        variables,
      },
      { headers }
    );

    if (resp.data.errors) {
      const message = Array.isArray(resp.data.errors)
        ? resp.data.errors.map((e) => e.message).join('; ')
        : 'Unknown GraphQL error';
      const error = new Error(message);
      error.status = 502;
      throw error;
    }

    const payload = resp.data?.data?.inventoryActivate;
    if (!payload) {
      const error = new Error('Invalid Shopify response for inventoryActivate');
      error.status = 502;
      throw error;
    }

    if (Array.isArray(payload.userErrors) && payload.userErrors.length > 0) {
      const message = payload.userErrors
        .map((e) => `${e.field ? e.field.join('.') : 'error'}: ${e.message}`)
        .join('; ');
      const error = new Error(message);
      error.status = 400;
      throw error;
    }

    return payload.inventoryLevel;
  } catch (err) {
    const status = err?.response?.status || 500;
    const message =
      (err?.response?.data && (err.response.data.errors || err.response.data.error)) ||
      err.message ||
      'Request failed';
    const error = new Error(typeof message === 'string' ? message : JSON.stringify(message));
    error.status = status;
    throw error;
  }
};

// Mutation to set inventory quantity using the newer InventorySetQuantities API.
// From Admin API 2026-04: ignoreCompareQuantity/compareQuantity are gone, every quantity must
// carry changeFromQuantity (null skips the compare-and-set check), and an @idempotent key is
// required. This call is pinned to SHOPIFY_INVENTORY_API_VERSION (>= 2026-04) for that shape,
// independent of SHOPIFY_API_VERSION used elsewhere.
const INVENTORY_API_VERSION = process.env.SHOPIFY_INVENTORY_API_VERSION || '2026-10';
const INVENTORY_SET_QUANTITIES_MUTATION = `
  mutation inventorySetQuantities($input: InventorySetQuantitiesInput!, $idempotencyKey: String!) {
    inventorySetQuantities(input: $input) @idempotent(key: $idempotencyKey) {
      inventoryAdjustmentGroup {
        id
        createdAt
        changes {
          quantityAfterChange
          delta
          item {
            id
          }
        }
      }
      userErrors {
        field
        message
      }
    }
  }
`;

const setInventoryQuantity = async ({
  shopDomain,
  accessToken,
  inventoryItemId,
  locationId,
  quantity,
}) => {
  const endpoint = `https://${shopDomain}/admin/api/${INVENTORY_API_VERSION}/graphql.json`;
  const headers = {
    'X-Shopify-Access-Token': accessToken,
    'Content-Type': 'application/json',
  };

  const variables = {
    input: {
      name: 'available',
      reason: 'correction',
      quantities: [
        {
          inventoryItemId,
          locationId,
          quantity,
          // Mandatory from 2026-04; null = set unconditionally (what ignoreCompareQuantity did).
          changeFromQuantity: null,
        },
      ],
    },
    idempotencyKey: crypto.randomUUID(),
  };

  try {
    const resp = await axios.post(
      endpoint,
      {
        query: INVENTORY_SET_QUANTITIES_MUTATION,
        variables,
      },
      { headers }
    );

    if (resp.data.errors) {
      const message = Array.isArray(resp.data.errors)
        ? resp.data.errors.map((e) => e.message).join('; ')
        : 'Unknown GraphQL error';
      const error = new Error(message);
      error.status = 502;
      throw error;
    }

    const adjustPayload = resp.data?.data?.inventorySetQuantities;
    if (!adjustPayload) {
      const error = new Error('Invalid Shopify response for inventorySetQuantities');
      error.status = 502;
      throw error;
    }

    if (Array.isArray(adjustPayload.userErrors) && adjustPayload.userErrors.length > 0) {
      const message = adjustPayload.userErrors
        .map((e) => `${e.field ? e.field.join('.') : 'error'}: ${e.message}`)
        .join('; ');
      const error = new Error(message);
      error.status = 400;
      throw error;
    }

    return adjustPayload.inventoryAdjustmentGroup;
  } catch (err) {
    const error = new Error(formatShopifyRequestError(err, 'Failed to set Shopify inventory quantity'));
    error.status = err?.response?.status || err?.status || 500;
    throw error;
  }
};

const applyInventoryToShopifyVariants = async ({
  shopDomain,
  accessToken,
  apiVersion,
  variantSources,
  locationIds,
}) => {
  const results = [];
  const errors = [];

  if (!Array.isArray(variantSources) || !variantSources.length || !locationIds?.length) {
    return { results, errors };
  }

  for (const entry of variantSources) {
    const { inventoryItemId, quantity, trackInventory, sku } = entry || {};
    if (!inventoryItemId || trackInventory === false) continue;

    for (const locationId of locationIds) {
      try {
        await ensureInventoryItemStockedAtLocation({
          shopDomain,
          accessToken,
          apiVersion,
          inventoryItemId,
          locationId,
        });

        const adjustResult = await setInventoryQuantity({
          shopDomain,
          accessToken,
          inventoryItemId,
          locationId,
          quantity,
        });

        results.push({ sku: sku || null, locationId, result: adjustResult });
      } catch (invErr) {
        errors.push({
          sku: sku || null,
          locationId,
          error: invErr.message || 'Unknown inventory error',
        });
      }
    }
  }

  return { results, errors };
};

// Mutation to create variants in bulk for a product (used here to set SKU/price)
// NOTE: With the new Product APIs, we replace the standalone default variant
// created by productCreate using strategy: REMOVE_STANDALONE_VARIANT.
const PRODUCT_VARIANTS_BULK_CREATE_MUTATION = `
  mutation productVariantsBulkCreate($productId: ID!, $variants: [ProductVariantsBulkInput!]!, $strategy: ProductVariantsBulkCreateStrategy!) {
    productVariantsBulkCreate(productId: $productId, variants: $variants, strategy: $strategy) {
      productVariants {
        id
        sku
        price
        inventoryItem {
          id
        }
      }
      userErrors {
        field
        message
      }
    }
  }
`;

const createOrReplaceVariantFromPayload = async ({
  shopDomain,
  accessToken,
  apiVersion,
  productId,
  variants,
  locationIds = [],
}) => {
  if (!productId) return null;

  const endpoint = `https://${shopDomain}/admin/api/${apiVersion}/graphql.json`;
  const headers = {
    'X-Shopify-Access-Token': accessToken,
    'Content-Type': 'application/json',
  };

  const variantInputs = [];
  if (Array.isArray(variants)) {
    for (const v of variants) {
      if (!v) continue;
      const { sku, price, optionValues, quantity, trackInventory } = v;
      const variantInput = {};

      if (price !== undefined && price !== null) {
        variantInput.price = String(price);
      }

      const shouldTrackInventory = trackInventory !== false;
      if (sku || shouldTrackInventory) {
        variantInput.inventoryItem = {
          ...(sku ? { sku: String(sku) } : {}),
          tracked: shouldTrackInventory,
        };
      }

      const stockLocationIds =
        Array.isArray(v.locationIds) && v.locationIds.length ? v.locationIds : locationIds;
      if (
        shouldTrackInventory &&
        typeof quantity === 'number' &&
        Number.isFinite(quantity) &&
        stockLocationIds.length
      ) {
        variantInput.inventoryQuantities = stockLocationIds.map((locationId) => ({
          availableQuantity: quantity,
          locationId,
        }));
        variantInput.inventoryPolicy = 'DENY';
      }

      if (Array.isArray(optionValues) && optionValues.length) {
        variantInput.optionValues = optionValues.map((ov) => ({
          optionName: ov.optionName,
          name: ov.name,
        }));
      }

      // Skip empty entries
      if (!variantInput.price && !variantInput.inventoryItem && !variantInput.optionValues) {
        continue;
      }

      variantInputs.push(variantInput);
    }
  }

  // Nothing to create
  if (!variantInputs.length) return null;

  const variables = {
    productId,
    strategy: 'REMOVE_STANDALONE_VARIANT',
    variants: variantInputs,
  };

  try {
    const resp = await axios.post(
      endpoint,
      {
        query: PRODUCT_VARIANTS_BULK_CREATE_MUTATION,
        variables,
      },
      { headers }
    );

    if (resp.data.errors) {
      const message = Array.isArray(resp.data.errors)
        ? resp.data.errors.map((e) => e.message).join('; ')
        : 'Unknown GraphQL error';
      const error = new Error(message);
      error.status = 502;
      throw error;
    }

    const payload = resp.data?.data?.productVariantsBulkCreate;
    if (!payload) {
      const error = new Error('Invalid Shopify response for productVariantsBulkCreate');
      error.status = 502;
      throw error;
    }

    if (Array.isArray(payload.userErrors) && payload.userErrors.length > 0) {
      const message = payload.userErrors
        .map((e) => `${e.field ? e.field.join('.') : 'error'}: ${e.message}`)
        .join('; ');
      const error = new Error(message);
      error.status = 400;
      throw error;
    }

    return payload.productVariants || [];
  } catch (err) {
    const status = err?.response?.status || 500;
    const message =
      (err?.response?.data && (err.response.data.errors || err.response.data.error)) ||
      err.message ||
      'Request failed';
    const error = new Error(typeof message === 'string' ? message : JSON.stringify(message));
    error.status = status;
    throw error;
  }
};

/**
 * Returns a Set of SKUs that already exist in the Shopify store (as variant SKU).
 * Used to avoid creating duplicate products for the same SKU.
 * @param {{ shopDomain: string, accessToken: string, apiVersion: string, skuList: string[] }}
 * @returns {Promise<Set<string>>}
 */
const fetchExistingSkusInShop = async ({ shopDomain, accessToken, apiVersion, skuList }) => {
  const existing = new Set();
  if (!shopDomain || !accessToken || !Array.isArray(skuList) || skuList.length === 0) {
    return existing;
  }
  const endpoint = `https://${shopDomain}/admin/api/${apiVersion}/graphql.json`;
  const headers = {
    'X-Shopify-Access-Token': accessToken,
    'Content-Type': 'application/json',
  };
  const query = `
    query productVariantsBySku($query: String!) {
      productVariants(first: 1, query: $query) {
        edges {
          node {
            sku
          }
        }
      }
    }
  `;
  for (const sku of skuList) {
    const s = sku != null ? String(sku).trim() : '';
    if (!s) continue;
    try {
      const resp = await axios.post(
        endpoint,
        {
          query,
          variables: { query: `sku:${s.replace(/"/g, '\\"')}` },
        },
        { headers }
      );
      const edges = resp?.data?.data?.productVariants?.edges;
      if (Array.isArray(edges) && edges.length > 0) {
        existing.add(s);
      }
    } catch (_) {
      // Per-SKU failure: do not add to existing; we may still try to create (API might error on duplicate).
    }
  }
  return existing;
};

const fetchShopifyVariantsBySkus = async ({ shopDomain, accessToken, apiVersion, skuList }) => {
  const bySku = new Map();
  if (!shopDomain || !accessToken || !Array.isArray(skuList) || skuList.length === 0) {
    return bySku;
  }

  const endpoint = `https://${shopDomain}/admin/api/${apiVersion}/graphql.json`;
  const headers = {
    'X-Shopify-Access-Token': accessToken,
    'Content-Type': 'application/json',
  };
  const query = `
    query productVariantsBySku($query: String!) {
      productVariants(first: 1, query: $query) {
        edges {
          node {
            id
            sku
            product {
              id
            }
            inventoryItem {
              id
              tracked
            }
          }
        }
      }
    }
  `;

  for (const sku of skuList) {
    const s = sku != null ? String(sku).trim() : '';
    if (!s) continue;
    try {
      const resp = await axios.post(
        endpoint,
        {
          query,
          variables: { query: `sku:${s.replace(/"/g, '\\"')}` },
        },
        { headers }
      );
      const node = resp?.data?.data?.productVariants?.edges?.[0]?.node;
      if (node?.id) {
        bySku.set(s, {
          variantId: node.id,
          sku: node.sku || s,
          productId: node.product?.id || null,
          inventoryItemId: node.inventoryItem?.id || null,
          tracked: node.inventoryItem?.tracked,
        });
      }
    } catch (_) {
      // Per-SKU lookup failure; caller decides fallback behavior.
    }
  }

  return bySku;
};

const normalizeOrderId = (orderId) => {
  if (!orderId) return null;
  // If it's already a GID, return as-is
  if (orderId.startsWith('gid://shopify/Order/')) {
    return orderId;
  }
  // If it's a numeric ID, convert to GID
  if (/^\d+$/.test(orderId)) {
    return `gid://shopify/Order/${orderId}`;
  }
  // Otherwise assume it's already in the correct format
  return orderId;
};

// const buildOrdersQuery = (startDate, endDate, first = 10, after = null) => {
//   const normalizeDateTime = (value, isEnd) => {
//     if (!value) return null;
//     // If caller passed a full datetime, use as-is; else add day bounds in UTC
//     if (value.includes('T')) return value;
//     return `${value}T${isEnd ? '23:59:59' : '00:00:00'}Z`;
//   };
//   const isoStart = normalizeDateTime(startDate, false);
//   const isoEnd = normalizeDateTime(endDate, true);
//   const searchClauses = [];
//   if (isoStart) searchClauses.push(`created_at:>=${isoStart}`);
//   if (isoEnd) searchClauses.push(`created_at:<=${isoEnd}`);
//     searchClauses.push('status:open');

//   const queryFilter = searchClauses.length ? `, query: \"${searchClauses.join(' ')}\"` : '';

//   return `
// {
//   orders(first: ${first}${after ? `, after: \"${after}\"` : ''}${queryFilter}, sortKey: CREATED_AT, reverse: true) {
//     edges {
//       cursor
//       node {
//         id
//         name
//         createdAt
//         updatedAt
//         totalPriceSet {
//           shopMoney {
//             amount
//             currencyCode
//           }
//         }
//         subtotalPriceSet {
//           shopMoney {
//             amount
//             currencyCode
//           }
//         }
//         totalTaxSet {
//           shopMoney {
//             amount
//             currencyCode
//           }
//         }
//          totalShippingPriceSet {
//           shopMoney {
//             amount
//             currencyCode
//           }
//         }
//         currencyCode
//         displayFinancialStatus
//         displayFulfillmentStatus
//         customer { id

//         }
//          shippingAddress {

//           city
//           province
//           country
//           company
//         }
//         shippingLine{
//             title
//             originalPrice{
//               amount
//             }

//         }
//         customer {
//           id
//           tags
//         }
//           fulfillments {
//           id
//           status
//           createdAt
//           trackingInfo {
//             number
//             url
//             company
//           }
//         }
//         shippingLines(first: 10) {
//           edges {
//             node {
//               title
//               code
//               carrierIdentifier
//               originalPriceSet { shopMoney { amount currencyCode } }
//               discountedPriceSet { shopMoney { amount currencyCode } }
//               requestedFulfillmentService { id serviceName }
//             }
//           }
//         }
//         lineItems(first: 100) {
//           edges {
//             node {
//               id
//               title
//               quantity
//               originalUnitPriceSet {
//                 shopMoney {
//                   amount
//                   currencyCode
//                 }
//               }
//               variant {
//                 id
//                 title
//                 sku
//                 image {
//                   url
//                   altText
//                 }
//                 product {
//                   id
//                   title
//                    featuredImage {
//                     url
//                     altText
//                   }
//                 }
//               }
//             }
//           }
//         }
//       }
//     }
//     pageInfo {
//       hasNextPage
//       endCursor
//     }
//   }
// }
// `;
// };
const buildOrdersQuery = (startDate, endDate, first = 10, after = null) => {
  const normalizeDateTime = (value, isEnd) => {
    if (!value) return null;
    // If caller passed a full datetime, use as-is; else add day bounds in UTC
    if (value.includes('T')) return value;
    return `${value}T${isEnd ? '23:59:59' : '00:00:00'}Z`;
  };
  const isoStart = normalizeDateTime(startDate, false);
  const isoEnd = normalizeDateTime(endDate, true);
  const searchClauses = [];
  if (isoStart) searchClauses.push(`created_at:>=${isoStart}`);
  if (isoEnd) searchClauses.push(`created_at:<=${isoEnd}`);
  searchClauses.push('status:open');

  const queryFilter = searchClauses.length ? `, query: "${searchClauses.join(' ')}"` : '';

  return `
{
  orders(first: ${first}${after ? `, after: "${after}"` : ''}${queryFilter}, sortKey: CREATED_AT, reverse: true) {
    edges {
      cursor
      node {
        id
        name
        createdAt
        updatedAt
        totalPriceSet {
          shopMoney {
            amount
            currencyCode
          }
        }
        subtotalPriceSet {
          shopMoney {
            amount
            currencyCode
          }
        }
        totalTaxSet {
          shopMoney {
            amount
            currencyCode
          }
        }
        totalShippingPriceSet {
          shopMoney {
            amount
            currencyCode
          }
        }
        currencyCode
        displayFinancialStatus
        displayFulfillmentStatus
        confirmed
        processedAt
        customerLocale
        
        # Customer Details
        customer { 
          id
          displayName
          createdAt
          updatedAt
          tags
          emailMarketingConsent {
            marketingState
            marketingOptInLevel
          }
          smsMarketingConsent {
            marketingState
            marketingOptInLevel
          }
          note
          metafields(first: 5) {
            edges {
              node {
                id
                key
                value
              }
            }
          }
          # Protected fields - remove if you get errors:
          firstName
          lastName
          email
          phone
          defaultAddress {
            address1
            address2
            city
            province
            provinceCode
            country
            countryCodeV2
            zip
            phone
            company
            name
            formatted
            formattedArea
          }
          addresses(first: 5) {
            address1
            address2
            city
            province
            provinceCode
            country
            countryCodeV2
            zip
            phone
            company
            name
            formatted
            formattedArea
          }
        }
        
        # Shipping Address Details
        shippingAddress {
          name
          formatted
          formattedArea
          company
          city
          province
          provinceCode
          country
          countryCodeV2
          latitude
          longitude
          # Protected fields - remove if you get errors:
          firstName
          lastName
          address1
          address2
          zip
          phone
        }
        
        # Billing Address
        billingAddress {
          name
          formatted
          formattedArea
          company
          city
          province
          provinceCode
          country
          countryCodeV2
          # Protected fields - remove if you get errors:
          firstName
          lastName
          address1
          address2
          zip
          phone
        }
        
        # Shipping Information
        shippingLine {
          title
          originalPriceSet {
            shopMoney {
              amount
              currencyCode
            }
          }
          code
          carrierIdentifier
          requestedFulfillmentService {
            id
            serviceName
          }
          phone
          discountedPriceSet {
            shopMoney {
              amount
              currencyCode
            }
          }
          taxLines {
            priceSet {
              shopMoney {
                amount
                currencyCode
              }
            }
          }
        }
        
        # Fulfillment Details
        fulfillments {
          id
          status
          createdAt
          updatedAt
          deliveredAt
          estimatedDeliveryAt
          trackingInfo {
            number
            url
            company
          }
          fulfillmentLineItems(first: 5) {
            edges {
              node {
                lineItem {
                  id
                  title
                }
                quantity
              }
            }
          }
        }
        
        # Discount Information
        totalDiscountsSet {
          shopMoney {
            amount
            currencyCode
          }
        }
        discountApplications(first: 3) {
          edges {
            node {
              allocationMethod
              targetSelection
              targetType
              value {
                ... on MoneyV2 {
                  amount
                  currencyCode
                }
                ... on PricingPercentageValue {
                  percentage
                }
              }
            }
          }
        }
        
        # Shipping Lines
        shippingLines(first: 10) {
          edges {
            node {
              title
              code
              carrierIdentifier
              originalPriceSet { 
                shopMoney { 
                  amount 
                  currencyCode 
                } 
              }
              discountedPriceSet { 
                shopMoney { 
                  amount 
                  currencyCode 
                } 
              }
              requestedFulfillmentService { 
                id 
                serviceName 
              }
              taxLines {
                priceSet {
                  shopMoney {
                    amount
                    currencyCode
                  }
                }
              }
            }
          }
        }
        
        # Line Items with enhanced details and inventory locations (first: 50 to stay under query cost limit)
        lineItems(first: 50) {
          edges {
            node {
              id
              title
              sku
              quantity
              originalTotalSet {
                shopMoney {
                  amount
                  currencyCode
                }
              }
              originalUnitPriceSet { 
                shopMoney { 
                  amount 
                  currencyCode 
                } 
              }
              discountedTotalSet {
                shopMoney {
                  amount
                  currencyCode
                }
              }
              discountedUnitPriceSet {
                shopMoney {
                  amount
                  currencyCode
                }
              }
              variant {
                id
                title
                sku
                inventoryQuantity
                image { 
                  url 
                  altText 
                }
                product { 
                  id 
                  title 
                  handle
                  productType
                  vendor
                  featuredImage { 
                    url 
                    altText 
                  }
                  metafields(first: 3, namespace: "custom") {
                    edges {
                      node {
                        key
                        value
                      }
                    }
                  }
                }
                # Inventory locations for this variant
                inventoryItem {
                  id
                  inventoryLevels(first: 5) {
                    edges {
                      node {
                        location {
                          id
                          name
                          address {
                            address1
                            address2
                            city
                            province
                            country
                            zip
                          }
                        }
                      }
                    }
                  }
                }
              }
              taxLines {
                priceSet {
                  shopMoney {
                    amount
                    currencyCode
                  }
                }
              }
              discountAllocations {
                allocatedAmountSet {
                  shopMoney {
                    amount
                    currencyCode
                  }
                }
              }
            }
          }
        }
        
        # Order Notes and Attributes
        note
        
        # Metadata
        metafields(first: 5) {
          edges {
            node {
              id
              key
              value
            }
          }
        }
      }
    }
    pageInfo {
      hasNextPage
      endCursor
    }
  }
}
`;
};

// const buildOrdersQuery = (startDate, endDate, first = 10, after = null) => {
//   const normalizeDateTime = (value, isEnd) => {
//     if (!value) return null;
//     // If caller passed a full datetime, use as-is; else add day bounds in UTC
//     if (value.includes('T')) return value;
//     return `${value}T${isEnd ? '23:59:59' : '00:00:00'}Z`;
//   };
//   const isoStart = normalizeDateTime(startDate, false);
//   const isoEnd = normalizeDateTime(endDate, true);
//   const searchClauses = [];
//   if (isoStart) searchClauses.push(`created_at:>=${isoStart}`);
//   if (isoEnd) searchClauses.push(`created_at:<=${isoEnd}`);
//   const queryFilter = searchClauses.length ? `, query: \"${searchClauses.join(' ')}\"` : '';

//   return `
// {
//   orders(first: ${first}${after ? `, after: \"${after}\"` : ''}${queryFilter}, sortKey: CREATED_AT, reverse: true) {
//     edges {
//       cursor
//       node {
//         id
//         name
//         createdAt
//         updatedAt
//         totalPriceSet {
//           shopMoney {
//             amount
//             currencyCode
//           }
//         }
//         subtotalPriceSet {
//           shopMoney {
//             amount
//             currencyCode
//           }
//         }
//         totalTaxSet {
//           shopMoney {
//             amount
//             currencyCode
//           }
//         }
//         totalShippingPriceSet {
//           shopMoney {
//             amount
//             currencyCode
//           }
//         }
//         currencyCode
//         displayFinancialStatus
//         displayFulfillmentStatus
//         customer { id }
//         shippingAddress {
//           name
//           company
//           city
//           province
//           country
//           countryCodeV2
//           formattedArea
//           formatted
//         }
//         shippingLine {
//           title
//           originalPriceSet {
//             shopMoney {
//               amount
//               currencyCode
//             }
//           }
//           code
//           carrierIdentifier
//           discountAllocations {
//             allocatedAmountSet {
//               shopMoney {
//                 amount
//                 currencyCode
//               }
//             }
//           }
//         }
//         fulfillments {
//           id
//           status
//           createdAt
//           updatedAt
//           trackingInfo {
//             company
//             number
//             url
//           }
//           estimatedDeliveryAt
//         }
//         fulfillmentOrders(first: 5) {
//           edges {
//             node {
//               id
//               status
//               fulfillAt
//               fulfillBy
//               assignedLocation {
//                 name
//                 location {
//                   name
//                   address {
//                     address1
//                     address2
//                     city
//                     provinceCode
//                     countryCode
//                     zip
//                   }
//                 }
//               }
//             }
//           }
//         }
//         lineItems(first: 100) {
//           edges {
//             node {
//               id
//               title
//               quantity
//               originalUnitPriceSet {
//                 shopMoney {
//                   amount
//                   currencyCode
//                 }
//               }
//               variant {
//                 id
//                 title
//                 sku
//                 image {
//                   url
//                   altText
//                 }
//                 product {
//                   id
//                   title
//                    featuredImage {
//                     url
//                     altText
//                   }
//                 }
//               }
//             }
//           }
//         }
//       }
//     }
//     pageInfo {
//       hasNextPage
//       endCursor
//     }
//   }
// }
// `;
// };
const fetchAllOrders = async ({
  shopDomain,
  accessToken,
  apiVersion,
  query: overrideQuery,
  startDate,
  endDate,
}) => {
  const endpoint = `https://${shopDomain}/admin/api/${apiVersion}/graphql.json`;
  log('searchShopifyOrdersPage: endpoint=%s', endpoint);

  const headers = {
    'X-Shopify-Access-Token': accessToken,
    'Content-Type': 'application/json',
    // 'Accept': 'application/json'
  };

  const query = overrideQuery || buildOrdersQuery(startDate, endDate);
  const variables = {};
  let resp;
  try {
    resp = await axios.post(endpoint, { query, variables }, { headers });
  } catch (err) {
    log(
      'searchShopifyOrdersPage error: status=%s detail=%s',
      err?.response?.status,
      JSON.stringify(err?.response?.data || err?.message)
    );
    const status = err?.response?.status || 500;
    const message =
      (err?.response?.data && (err.response.data.errors || err.response.data.error)) ||
      err.message ||
      'Request failed';
    const error = new Error(typeof message === 'string' ? message : JSON.stringify(message));
    error.status = status;
    throw error;
  }
  log('searchShopifyOrdersPage: response received, status=%s', resp.status);
  if (resp.data.errors) {
    const message = Array.isArray(resp.data.errors)
      ? resp.data.errors.map((e) => e.message).join('; ')
      : 'Unknown GraphQL error';
    const error = new Error(message);
    error.status = 502;
    throw error;
  }
  const payload = resp.data.data && resp.data.data.orders ? resp.data.data.orders : null;
  if (!payload) return [];
  const orders = [];
  const pageEdges = payload.edges || [];
  for (const edge of pageEdges) {
    if (edge && edge.node) orders.push(edge.node);
  }
  return orders;
};

const getShopifyOrders = async (req, res) => {
  try {
    logIncomingRequest(log, {
      method: req.method,
      path: req.originalUrl || req.url,
      functionName: 'getShopifyOrders',
      accountKey: req.body?.account_key || req.query?.account_key,
      body: req.body,
      query: req.query,
    });
    let accessToken = req.body?.access_token || req.headers['x-shopify-access-token'];
    const authHeader = req.headers?.authorization || req.headers?.Authorization;
    const startDate =
      req.body?.startDate || req.body?.start_date || req.query?.startDate || req.query?.start_date;
    const endDate =
      req.body?.endDate || req.body?.end_date || req.query?.endDate || req.query?.end_date;

    if (!accessToken && authHeader && authHeader.startsWith('Bearer ')) {
      accessToken = authHeader.slice(7).trim();
    }
    const storeName =
      req.body?.storeName ||
      req.body?.shop ||
      req.body?.store ||
      req.query?.storeName ||
      req.query?.shop;
    const apiVersion = process.env.SHOPIFY_API_VERSION || '2025-10';

    if (!accessToken || !storeName) {
      return sendApiError(res, 400, "Missing required parameters: accessToken and storeName");
    }

    const shopDomain = normalizeShopDomain(storeName);
    console.log('shopDomain==============', shopDomain);
    if (!shopDomain || !shopDomain.match(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/)) {
      return sendApiError(res, 400, "Invalid storeName. Expected shopname or shopname.myshopify.com");
    }
    const shippingOptions = await finerworksService.SHIPPING_OPTIONS_LIST();
    console.log('shippingOptions====>>', shippingOptions);

    const query = req.body?.query; // optional override for custom queries
    let orders = await fetchAllOrders({
      shopDomain,
      accessToken,
      apiVersion,
      query,
      startDate,
      endDate,
    });

    // Filter orders to only those with at least one line item sourced from "Shop location"
    const TARGET_LOCATION_NAME = 'Shop location';
    orders = orders.filter((order) => {
      const lineItemEdges = order?.lineItems?.edges || [];
      return lineItemEdges.some((liEdge) => {
        const inventoryItem = liEdge?.node?.variant?.inventoryItem;
        const inventoryLevelEdges = inventoryItem?.inventoryLevels?.edges || [];
        return inventoryLevelEdges.some(
          (levelEdge) => levelEdge?.node?.location?.name === TARGET_LOCATION_NAME
        );
      });
    });

    // Keep only orders that are NOT submitted to FinerWorks yet:
    // - metafield missing, OR
    // - submittedToFinerWorks value is not "true"
    orders = orders.filter((order) => {
      const metafieldEdges = order?.metafields?.edges || [];
      const submittedMetafield = metafieldEdges.find(
        (edge) => edge?.node?.key === 'submittedToFinerWorks'
      );
      const rawValue = submittedMetafield?.node?.value;
      return String(rawValue).toLowerCase() !== 'true';
    });

    orders.forEach((order) => {
      order.shippingLines.edges.forEach((edge) => {
        const matchedId = matchShippingOptionId(
          edge.node?.title,
          shippingOptions.shipping_options,
          edge.node?.code
        );
        if (matchedId != null) edge.node.code = matchedId;
      });
      // Add product_guid to each line item's product from metafield (custom.product_guid)
      const lineItemEdges = order?.lineItems?.edges || [];
      lineItemEdges.forEach((liEdge) => {
        const product = liEdge?.node?.variant?.product;
        if (!product) return;
        const metafieldEdges = product?.metafields?.edges || [];
        const productGuidNode = metafieldEdges.find((e) => e?.node?.key === 'product_guid');
        product.product_guid = productGuidNode?.node?.value ?? null;
      });
    });
    const successLog = JSON.stringify({
      level: 'INFO',
      platform: 'shopify',
      method: req.method,
      api: req.originalUrl || req.url,
      function: 'getShopifyOrders',
      operation: 'Shopify orders list fetched successfully',
      shop: shopDomain,
      result: orders.length <= 20
        ? { count: orders.length, orderIds: orders.map(o => o?.id), orderNames: orders.map(o => o?.name) }
        : { count: orders.length, firstOrderIds: orders.slice(0, 5).map(o => o?.id), firstOrderNames: orders.slice(0, 5).map(o => o?.name) },
      timestamp: new Date().toISOString()
    });
    console.log('Success in getShopifyOrders: %s', successLog);
    log('Success in getShopifyOrders: %s', successLog);
    return res.status(200).json({ success: true, count: orders.length, orders });
  } catch (err) {
    const isShopifyError = err?.response?.config?.url?.includes('myshopify.com');
    const isFinerworksError = err?.response?.config?.url?.includes('finerworks.com') || err?.config?.url?.includes('finerworks.com');
    const errorJson = JSON.stringify({
      level: 'ERROR',
      platform: 'shopify',
      source: isShopifyError ? 'shopify_api' : (isFinerworksError ? 'finerworks_api' : 'lambda'),
      function: 'getShopifyOrders',
      shop: req.body?.storeName || req.query?.shop || 'unknown',
      account_key: req.body?.account_key || 'unknown',
      httpStatus: err?.response?.status || null,
      message: `Failed to fetch Shopify orders: ${err?.message || 'Unknown error'}`,
      detail: err?.response?.data?.errors?.[0]?.message || err?.response?.data?.message || null,
      timestamp: new Date().toISOString()
    });
    console.error(errorJson);
    log('Formatted error in getShopifyOrders: %s', errorJson);
    return sendApiError(res, err);
  }
};

// const buildOrderByNameQuery = (orderName) => {
//   const normalized = orderName && orderName.startsWith('#') ? orderName : `#${orderName}`;
//   return `
// {
//   orders(first: 1, query: \"name:${normalized}\") {
//     edges {
//       node {
//         id
//         name
//         createdAt
//         updatedAt
//         totalPriceSet { shopMoney { amount currencyCode } }
//         subtotalPriceSet { shopMoney { amount currencyCode } }
//         totalTaxSet { shopMoney { amount currencyCode } }
//         currencyCode
//         displayFinancialStatus
//         displayFulfillmentStatus
//         customer { id firstName lastName email }
//         lineItems(first: 100) {
//           edges {
//             node {
//               id
//               title
//               quantity
//               originalUnitPriceSet { shopMoney { amount currencyCode } }
//               variant {
//                 id
//                 title
//                 sku
//                 image { url altText }
//                 product { id title featuredImage { url altText } }
//               }
//             }
//           }
//         }
//       }
//     }
//   }
// }
// `;
// };

// const buildOrderByNameQuery = (orderName) => {
//   const normalized = orderName && orderName.startsWith('#') ? orderName : `#${orderName}`;
//   return `
// {
//   orders(first: 1, query: "name:${normalized}") {
//     edges {
//       node {
//         id
//         name
//         createdAt
//         updatedAt
//         totalPriceSet {
//           shopMoney {
//             amount
//             currencyCode
//           }
//         }
//         subtotalPriceSet {
//           shopMoney {
//             amount
//             currencyCode
//           }
//         }
//         totalTaxSet {
//           shopMoney {
//             amount
//             currencyCode
//           }
//         }
//         totalShippingPriceSet {
//           shopMoney {
//             amount
//             currencyCode
//           }
//         }
//         currencyCode
//         displayFinancialStatus
//         displayFulfillmentStatus
//         customer {
//           id
//           tags
//           firstName
//           addresses{
//             address1
//             address2
//           }
//         }
//         shippingAddress {
//           city
//           province
//           country
//           company
//         }
//         fulfillments {
//           id
//           status
//           createdAt
//           trackingInfo {
//             number
//             url
//             company
//           }
//         }
//         shippingLines(first: 10) {
//           edges {
//             node {
//               title
//               code
//               carrierIdentifier
//               originalPriceSet { shopMoney { amount currencyCode } }
//               discountedPriceSet { shopMoney { amount currencyCode } }
//               requestedFulfillmentService { id serviceName }
//             }
//           }
//         }
//         lineItems(first: 100) {
//           edges {
//             node {
//               id
//               title
//               sku
//               quantity
//               originalUnitPriceSet {
//                 shopMoney {
//                   amount
//                   currencyCode
//                 }
//               }
//               variant {
//                 id
//                 title
//                 sku
//                 image {
//                   url
//                   altText
//                 }
//                 product {
//                   id
//                   title
//                   featuredImage {
//                     url
//                     altText
//                   }
//                 }
//               }
//             }
//           }
//         }
//       }
//     }
//   }
// }
// `;
// };
// const buildOrderByNameQuery = (orderName) => {
//   const normalized = orderName && orderName.startsWith('#') ? orderName : `#${orderName}`;
//   return `
// {
//   orders(first: 1, query: "name:${normalized}") {
//     edges {
//       node {
//         id
//         name
//         createdAt
//         updatedAt
//         totalPriceSet {
//           shopMoney {
//             amount
//             currencyCode
//           }
//         }
//         subtotalPriceSet {
//           shopMoney {
//             amount
//             currencyCode
//           }
//         }
//         totalTaxSet {
//           shopMoney {
//             amount
//             currencyCode
//           }
//         }
//         totalShippingPriceSet {
//           shopMoney {
//             amount
//             currencyCode
//           }
//         }
//         currencyCode
//         displayFinancialStatus
//         displayFulfillmentStatus

//         # Customer Details
//         customer {
//           id
//           displayName
//           createdAt
//           updatedAt
//           tags
//           emailMarketingConsent {
//             marketingState
//             marketingOptInLevel
//           }
//           smsMarketingConsent {
//             marketingState
//             marketingOptInLevel
//           }
//           note
//           # Protected fields - remove if you get errors:
//           firstName
//           lastName
//           email
//           phone
//           defaultAddress {
//             address1
//             address2
//             city
//             province
//             country
//             zip
//             phone
//             company
//           }
//           addresses {
//             address1
//             address2
//             city
//             province
//             country
//             zip
//             phone
//             company
//             name
//           }
//         }

//         # Shipping Address Details
//         shippingAddress {
//           name
//           formatted
//           formattedArea
//           company
//           city
//           province
//           provinceCode
//           country
//           countryCodeV2
//           # Protected fields - remove if you get errors:
//           firstName
//           lastName
//           address1
//           address2
//           zip
//           phone
//         }

//         # Billing Address
//         billingAddress {
//           name
//           formatted
//           formattedArea
//           company
//           city
//           province
//           country
//           # Protected fields - remove if you get errors:
//           firstName
//           lastName
//           address1
//           address2
//           zip
//           phone
//         }

//         fulfillments {
//           id
//           status
//           createdAt
//           updatedAt
//           trackingInfo {
//             number
//             url
//             company
//           }
//           estimatedDeliveryAt
//         }

//         shippingLines(first: 10) {
//           edges {
//             node {
//               title
//               code
//               carrierIdentifier
//               originalPriceSet {
//                 shopMoney {
//                   amount
//                   currencyCode
//                 }
//               }
//               discountedPriceSet {
//                 shopMoney {
//                   amount
//                   currencyCode
//                 }
//               }
//               requestedFulfillmentService {
//                 id
//                 serviceName
//               }
//             }
//           }
//         }

//         lineItems(first: 100) {
//           edges {
//             node {
//               id
//               title
//               sku
//               quantity
//               originalUnitPriceSet {
//                 shopMoney {
//                   amount
//                   currencyCode
//                 }
//               }
//               variant {
//                 id
//                 title
//                 sku
//                 image {
//                   url
//                   altText
//                 }
//                 product {
//                   id
//                   title
//                   featuredImage {
//                     url
//                     altText
//                   }
//                 }
//               }
//             }
//           }
//         }
//       }
//     }
//   }
// }
// `;
// };

const buildOrderByNameQuery = (orderName) => {
  const normalized = orderName && orderName.startsWith('#') ? orderName : `#${orderName}`;
  return `
{
  orders(first: 1, query: "name:${normalized}") {
    edges {
      node {
        id
        name
        createdAt
        updatedAt
        totalPriceSet { 
          shopMoney { 
            amount 
            currencyCode 
          } 
        }
        subtotalPriceSet { 
          shopMoney { 
            amount 
            currencyCode 
          } 
        }
        totalTaxSet { 
          shopMoney { 
            amount 
            currencyCode 
          } 
        }
        totalShippingPriceSet { 
          shopMoney { 
            amount 
            currencyCode 
          } 
        }
        currencyCode
        displayFinancialStatus
        displayFulfillmentStatus
        confirmed
        processedAt
        customerLocale
        
        # Customer Details
        customer { 
          id
          displayName
          createdAt
          updatedAt
          tags
          emailMarketingConsent {
            marketingState
            marketingOptInLevel
          }
          smsMarketingConsent {
            marketingState
            marketingOptInLevel
          }
          note
          metafields(first: 5) {
            edges {
              node {
                id
                key
                value
              }
            }
          }
          # Protected fields - remove if you get errors:
          firstName
          lastName
          email
          phone
          defaultAddress {
            address1
            address2
            city
            province
            provinceCode
            country
            countryCodeV2
            zip
            phone
            company
            name
            formatted
            formattedArea
          }
          addresses(first: 5) {
            address1
            address2
            city
            province
            provinceCode
            country
            countryCodeV2
            zip
            phone
            company
            name
            formatted
            formattedArea
          }
        }
        
        # Shipping Address Details
        shippingAddress {
          name
          formatted
          formattedArea
          company
          city
          province
          provinceCode
          country
          countryCodeV2
          latitude
          longitude
          # Protected fields - remove if you get errors:
          firstName
          lastName
          address1
          address2
          zip
          phone
        }
        
        # Billing Address
        billingAddress {
          name
          formatted
          formattedArea
          company
          city
          province
          provinceCode
          country
          countryCodeV2
          # Protected fields - remove if you get errors:
          firstName
          lastName
          address1
          address2
          zip
          phone
        }
        
        # Shipping Information
        shippingLine {
          title
          originalPriceSet {
            shopMoney {
              amount
              currencyCode
            }
          }
          code
          carrierIdentifier
          requestedFulfillmentService {
            id
            serviceName
          }
          phone
          discountedPriceSet {
            shopMoney {
              amount
              currencyCode
            }
          }
          taxLines {
            priceSet {
              shopMoney {
                amount
                currencyCode
              }
            }
          }
        }
        
        # Fulfillment Details
        fulfillments {
          id
          status
          createdAt
          updatedAt
          deliveredAt
          estimatedDeliveryAt
          trackingInfo {
            number
            url
            company
          }
          fulfillmentLineItems(first: 10) {
            edges {
              node {
                lineItem {
                  id
                  title
                }
                quantity
              }
            }
          }
        }
      
        
        # Discount Information
        totalDiscountsSet {
          shopMoney {
            amount
            currencyCode
          }
        }
        discountApplications(first: 3) {
          edges {
            node {
              allocationMethod
              targetSelection
              targetType
              value {
                ... on MoneyV2 {
                  amount
                  currencyCode
                }
                ... on PricingPercentageValue {
                  percentage
                }
              }
            }
          }
        }
        
        # Shipping Lines
        shippingLines(first: 10) {
          edges {
            node {
              title
              code
              carrierIdentifier
              originalPriceSet { 
                shopMoney { 
                  amount 
                  currencyCode 
                } 
              }
              discountedPriceSet { 
                shopMoney { 
                  amount 
                  currencyCode 
                } 
              }
              requestedFulfillmentService { 
                id 
                serviceName 
              }
              taxLines {
                priceSet {
                  shopMoney {
                    amount
                    currencyCode
                  }
                }
              }
            }
          }
        }
        
        # Line Items with enhanced details
        lineItems(first: 100) {
          edges {
            node {
              id
              title
              sku
              quantity
              originalTotalSet {
                shopMoney {
                  amount
                  currencyCode
                }
              }
              originalUnitPriceSet { 
                shopMoney { 
                  amount 
                  currencyCode 
                } 
              }
              discountedTotalSet {
                shopMoney {
                  amount
                  currencyCode
                }
              }
              discountedUnitPriceSet {
                shopMoney {
                  amount
                  currencyCode
                }
              }
              variant {
                id
                title
                sku
                inventoryQuantity
                image { 
                  url 
                  altText 
                }
                product { 
                  id 
                  title 
                  handle
                  productType
                  vendor
                  featuredImage { 
                    url 
                    altText 
                  }
                  metafields(first: 3, namespace: "custom") {
                    edges {
                      node {
                        key
                        value
                      }
                    }
                  }
                }
              }
              taxLines {
                priceSet {
                  shopMoney {
                    amount
                    currencyCode
                  }
                }
              }
              discountAllocations {
                allocatedAmountSet {
                  shopMoney {
                    amount
                    currencyCode
                  }
                }
              }
            }
          }
        }
        
        # Order Notes and Attributes
        note
        
        # Metadata
        metafields(first: 5) {
          edges {
            node {
              id
              key
              value
            }
          }
        }
      }
    }
  }
}
`;
};
const fetchOrderByName = async ({ shopDomain, accessToken, apiVersion, orderName }) => {
  console.log('orderName====>>>>', orderName);
  const endpoint = `https://${shopDomain}/admin/api/${apiVersion}/graphql.json`;
  const headers = {
    'X-Shopify-Access-Token': accessToken,
    'Content-Type': 'application/json',
  };
  const query = buildOrderByNameQuery(orderName);
  let resp;
  let shippingOptions;
  try {
    resp = await axios.post(endpoint, { query, variables: {} }, { headers });
    console.log('resp==========', resp.data);
    shippingOptions = await finerworksService.SHIPPING_OPTIONS_LIST();
    console.log('shippingOptions=====>>>>', shippingOptions);
  } catch (err) {
    const status = err?.response?.status || 500;
    const message =
      (err?.response?.data && (err.response.data.errors || err.response.data.error)) ||
      err.message ||
      'Request failed';
    const error = new Error(typeof message === 'string' ? message : JSON.stringify(message));
    error.status = status;
    throw error;
  }
  if (resp.data.errors) {
    const message = Array.isArray(resp.data.errors)
      ? resp.data.errors.map((e) => e.message).join('; ')
      : 'Unknown GraphQL error';
    const error = new Error(message);
    error.status = 502;
    throw error;
  }
  const edges = resp?.data?.data?.orders?.edges || [];
  const node = edges.length > 0 ? edges[0].node : null;
  if (!node) return null;

  // Map shipping line to FinerWorks option id (same as /shopify/orders)
  node.shippingLines.edges.forEach((edge) => {
    const matchedId = matchShippingOptionId(
      edge.node?.title,
      shippingOptions.shipping_options,
      edge.node?.code
    );
    if (matchedId != null) edge.node.code = matchedId;
  });

  // Add product_guid to each line item's product from metafield (same as /shopify/orders)
  const lineItemEdges = node?.lineItems?.edges || [];
  lineItemEdges.forEach((liEdge) => {
    const product = liEdge?.node?.variant?.product;
    if (!product) return;
    const metafieldEdges = product?.metafields?.edges || [];
    const productGuidNode = metafieldEdges.find((e) => e?.node?.key === 'product_guid');
    product.product_guid = productGuidNode?.node?.value ?? null;
  });

  return node;
};

const getShopifyOrderByName = async (req, res) => {
  try {
    logIncomingRequest(log, {
      method: req.method,
      path: req.originalUrl || req.url,
      functionName: 'getShopifyOrderByName',
      accountKey: req.body?.account_key || req.query?.account_key,
      body: req.body,
      query: req.query,
    });
    let accessToken = req.body?.access_token || req.headers['x-shopify-access-token'];
    const authHeader = req.headers?.authorization || req.headers?.Authorization;
    if (!accessToken && authHeader && authHeader.startsWith('Bearer ')) {
      accessToken = authHeader.slice(7).trim();
    }
    const storeName =
      req.body?.storeName ||
      req.body?.shop ||
      req.body?.store ||
      req.query?.storeName ||
      req.query?.shop;
    const orderName =
      req.body?.orderName || req.body?.name || req.query?.orderName || req.query?.name;
    const apiVersion = process.env.SHOPIFY_API_VERSION || '2025-10';

    if (!accessToken || !storeName || !orderName) {
      return sendApiError(res, 400, "Missing required parameters: accessToken, storeName, orderName");
    }
    const shopDomain = normalizeShopDomain(storeName);
    if (!shopDomain || !shopDomain.match(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/)) {
      return sendApiError(res, 400, "Invalid storeName. Expected shopname or shopname.myshopify.com");
    }

    const order = await fetchOrderByName({ shopDomain, accessToken, apiVersion, orderName });
    if (!order) {
      return sendApiError(res, 404, "Order not found");
    }

    const orderMetafieldEdges = order?.metafields?.edges || [];
    const submittedToFinerworksMetafield = orderMetafieldEdges.find(
      (edge) => edge?.node?.key === 'submittedToFinerWorks'
    );
    if (String(submittedToFinerworksMetafield?.node?.value).toLowerCase() === 'true') {
      return sendApiError(res, 200, "This order is already submitted to FinerWorks");
    }

    const orderKeyCount = order && typeof order === 'object' ? Object.keys(order).length : 0;
    const orderSummary = orderKeyCount <= 20
      ? order
      : { id: order?.id, name: order?.name, displayFinancialStatus: order?.displayFinancialStatus, displayFulfillmentStatus: order?.displayFulfillmentStatus };
    const successLog = JSON.stringify({
      level: 'INFO',
      platform: 'shopify',
      method: req.method,
      api: req.originalUrl || req.url,
      function: 'getShopifyOrderByName',
      operation: 'Shopify order fetched by order name',
      shop: shopDomain,
      result: orderSummary,
      timestamp: new Date().toISOString()
    });
    console.log('Success in getShopifyOrderByName: %s', successLog);
    log('Success in getShopifyOrderByName: %s', successLog);
    return res.status(200).json({ success: true, order });
  } catch (err) {
    const isShopifyError = err?.response?.config?.url?.includes('myshopify.com');
    const isFinerworksError = err?.response?.config?.url?.includes('finerworks.com') || err?.config?.url?.includes('finerworks.com');
    const errorJson = JSON.stringify({
      level: 'ERROR',
      platform: 'shopify',
      source: isShopifyError ? 'shopify_api' : (isFinerworksError ? 'finerworks_api' : 'lambda'),
      function: 'getShopifyOrderByName',
      shop: req.body?.storeName || req.query?.shop || 'unknown',
      orderName: req.body?.orderName || req.body?.name || 'unknown',
      httpStatus: err?.response?.status || null,
      message: `Failed to fetch Shopify order by name: ${err?.message || 'Unknown error'}`,
      detail: err?.response?.data?.errors?.[0]?.message || err?.response?.data?.message || null,
      timestamp: new Date().toISOString()
    });
    console.error('Shopify API Error in getShopifyOrderByName: %s', errorJson);
    log('Formatted error in getShopifyOrderByName: %s', errorJson);
    return sendApiError(res, err);
  }
};

const buildFulfillmentMutation = (fulfillmentOrderId, lineItems, trackingInfo) => {
  // Build line items for fulfillment
  const fulfillmentLineItems =
    lineItems && lineItems.length > 0
      ? lineItems.map((item) => ({
        id: item.lineItemId,
        quantity: item.quantity || null,
      }))
      : null;

  // Build tracking info if provided
  const trackingInput = trackingInfo
    ? {
      number: trackingInfo.number || null,
      url: trackingInfo.url || null,
      company: trackingInfo.company || null,
    }
    : null;

  // If line items are specified, use them; otherwise fulfill all
  let lineItemsInput;
  if (fulfillmentLineItems && fulfillmentLineItems.length > 0) {
    const lineItemsStr = fulfillmentLineItems
      .map((item) => {
        const quantityStr =
          item.quantity !== null && item.quantity !== undefined ? item.quantity.toString() : 'null';
        return `{ id: "${item.id}", quantity: ${quantityStr} }`;
      })
      .join(', ');

    lineItemsInput = `lineItemsByFulfillmentOrder: [{
        fulfillmentOrderId: "${fulfillmentOrderId}",
        fulfillmentOrderLineItems: [${lineItemsStr}]
      }]`;
  } else {
    lineItemsInput = `lineItemsByFulfillmentOrder: [{
        fulfillmentOrderId: "${fulfillmentOrderId}"
      }]`;
  }

  let trackingInputStr = '';
  if (trackingInput) {
    const trackingParts = [];
    if (trackingInput.number) trackingParts.push(`number: "${trackingInput.number}"`);
    if (trackingInput.url) trackingParts.push(`url: "${trackingInput.url}"`);
    if (trackingInput.company) trackingParts.push(`company: "${trackingInput.company}"`);

    if (trackingParts.length > 0) {
      trackingInputStr = `, trackingInfo: { ${trackingParts.join(', ')} }`;
    }
  }

  return `
    mutation {
      fulfillmentCreateV2(
        fulfillment: {
          ${lineItemsInput}
          ${trackingInputStr}
          notifyCustomer: true
        }
      ) {
        fulfillment {
          id
          status
          createdAt
          trackingInfo {
            number
            url
            company
          }
        }
        userErrors {
          field
          message
        }
      }
    }
  `;
};

const getFulfillmentOrdersQuery = (orderId) => {
  return `
    {
      order(id: "${orderId}") {
        id
        name
        fulfillmentOrders(first: 10) {
          edges {
            node {
              id
              status
              requestStatus
              lineItems(first: 100) {
                edges {
                  node {
                    id
                    remainingQuantity
                    lineItem {
                      id
                      title
                      sku
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  `;
};

const fetchFulfillmentOrders = async ({ shopDomain, accessToken, apiVersion, orderId }) => {
  const endpoint = `https://${shopDomain}/admin/api/${apiVersion}/graphql.json`;
  const headers = {
    'X-Shopify-Access-Token': accessToken,
    'Content-Type': 'application/json',
  };
  const query = getFulfillmentOrdersQuery(orderId);

  try {
    const resp = await axios.post(endpoint, { query, variables: {} }, { headers });

    if (resp.data.errors) {
      const message = Array.isArray(resp.data.errors)
        ? resp.data.errors.map((e) => e.message).join('; ')
        : 'Unknown GraphQL error';
      const error = new Error(message);
      error.status = 502;
      throw error;
    }

    return resp.data.data?.order;
  } catch (err) {
    const status = err?.response?.status || err.status || 500;
    const message =
      (err?.response?.data && (err.response.data.errors || err.response.data.error)) ||
      err.message ||
      'Request failed';
    const error = new Error(typeof message === 'string' ? message : JSON.stringify(message));
    error.status = status;
    throw error;
  }
};

const createFulfillment = async ({
  shopDomain,
  accessToken,
  apiVersion,
  fulfillmentOrderId,
  lineItems,
  trackingInfo,
}) => {
  const endpoint = `https://${shopDomain}/admin/api/${apiVersion}/graphql.json`;
  const headers = {
    'X-Shopify-Access-Token': accessToken,
    'Content-Type': 'application/json',
  };

  const mutation = buildFulfillmentMutation(fulfillmentOrderId, lineItems, trackingInfo);

  try {
    const resp = await axios.post(endpoint, { query: mutation, variables: {} }, { headers });

    if (resp.data.errors) {
      const message = Array.isArray(resp.data.errors)
        ? resp.data.errors.map((e) => e.message).join('; ')
        : 'Unknown GraphQL error';
      const error = new Error(message);
      error.status = 502;
      throw error;
    }

    const fulfillmentData = resp.data.data?.fulfillmentCreateV2;

    if (fulfillmentData?.userErrors && fulfillmentData.userErrors.length > 0) {
      const errorMessages = fulfillmentData.userErrors
        .map((e) => `${e.field}: ${e.message}`)
        .join('; ');
      const error = new Error(errorMessages);
      error.status = 400;
      throw error;
    }

    return fulfillmentData?.fulfillment;
  } catch (err) {
    const status = err?.response?.status || err.status || 500;
    const message =
      (err?.response?.data && (err.response.data.errors || err.response.data.error)) ||
      err.message ||
      'Request failed';
    const error = new Error(typeof message === 'string' ? message : JSON.stringify(message));
    error.status = status;
    throw error;
  }
};

// Helper function to process a single order fulfillment
const processSingleOrderFulfillment = async ({
  orderData,
  shopDomain,
  accessToken,
  apiVersion,
}) => {
  const orderId = orderData?.orderId || orderData?.order_id || orderData?.id;
  const orderName = orderData?.orderName || orderData?.order_name || orderData?.name;
  const lineItems = orderData?.lineItems || orderData?.line_items;
  const trackingInfo = orderData?.trackingInfo || orderData?.tracking_info;

  if (!orderId && !orderName) {
    throw new Error('Missing required parameter: orderId or orderName');
  }

  let shopifyOrderId = orderId;

  // If orderName is provided instead of orderId, fetch the order first
  if (orderName && !orderId) {
    const order = await fetchOrderByName({ shopDomain, accessToken, apiVersion, orderName });
    if (!order) {
      throw new Error('Order not found');
    }
    shopifyOrderId = order.id;
  }

  // Normalize order ID to GID format
  shopifyOrderId = normalizeOrderId(shopifyOrderId);

  // Get fulfillment orders for the order
  const orderFulfillmentData = await fetchFulfillmentOrders({
    shopDomain,
    accessToken,
    apiVersion,
    orderId: shopifyOrderId,
  });

  if (
    !orderFulfillmentData ||
    !orderFulfillmentData.fulfillmentOrders ||
    orderFulfillmentData.fulfillmentOrders.edges.length === 0
  ) {
    throw new Error('No fulfillment orders found for this order');
  }

  // Get the first fulfillment order (or you could iterate through all)
  const fulfillmentOrder = orderFulfillmentData.fulfillmentOrders.edges[0].node;
  const fulfillmentOrderId = fulfillmentOrder.id;

  // Prepare line items - if not specified, fulfill all items with all remaining quantities
  let fulfillmentLineItems = null;
  if (lineItems && Array.isArray(lineItems) && lineItems.length > 0) {
    // Map provided line items to fulfillment order line items
    fulfillmentLineItems = lineItems.map((item) => {
      // Find matching fulfillment order line item
      const fulfillmentLineItem = fulfillmentOrder.lineItems.edges.find(
        (edge) => edge.node.lineItem.id === item.lineItemId || edge.node.lineItem.sku === item.sku
      );

      if (!fulfillmentLineItem) {
        throw new Error(`Line item not found: ${item.lineItemId || item.sku}`);
      }

      return {
        lineItemId: fulfillmentLineItem.node.id,
        quantity: item.quantity || fulfillmentLineItem.node.remainingQuantity,
      };
    });
  } else {
    // If no line items specified, fulfill ALL items with ALL remaining quantities
    fulfillmentLineItems = fulfillmentOrder.lineItems.edges
      .filter((edge) => edge.node.remainingQuantity > 0) // Only include items with remaining quantity
      .map((edge) => ({
        lineItemId: edge.node.id,
        quantity: edge.node.remainingQuantity, // Use full remaining quantity
      }));

    // Check if there are any items to fulfill
    if (fulfillmentLineItems.length === 0) {
      throw new Error('No items available to fulfill. All items may already be fulfilled.');
    }
  }

  // Create the fulfillment
  const fulfillment = await createFulfillment({
    shopDomain,
    accessToken,
    apiVersion,
    fulfillmentOrderId,
    lineItems: fulfillmentLineItems,
    trackingInfo,
  });

  return {
    success: true,
    message: 'Order fulfilled successfully',
    fulfillment,
    order: {
      id: orderFulfillmentData.id,
      name: orderFulfillmentData.name,
    },
  };
};

const fulfillShopifyOrder = async (req, res) => {
  try {
    logIncomingRequest(log, {
      method: req.method,
      path: req.originalUrl || req.url,
      functionName: 'fulfillShopifyOrder',
      accountKey: req.body?.account_key || req.query?.account_key,
      body: req.body,
      query: req.query,
    });
    let accessToken = req.body?.access_token || req.headers['x-shopify-access-token'];
    const authHeader = req.headers?.authorization || req.headers?.Authorization;

    if (!accessToken && authHeader && authHeader.startsWith('Bearer ')) {
      accessToken = authHeader.slice(7).trim();
    }

    // Detect if request body is an array or single object
    const isArrayRequest = Array.isArray(req.body);
    const ordersToProcess = isArrayRequest ? req.body : [req.body];

    const apiVersion = process.env.SHOPIFY_API_VERSION || '2025-10';

    // For single order requests, validate required parameters upfront
    if (!isArrayRequest) {
      const storeName =
        req.body?.storeName ||
        req.body?.shop ||
        req.body?.store ||
        req.query?.storeName ||
        req.query?.shop;

      if (!accessToken || !storeName) {
        return sendApiError(res, 400, "Missing required parameters: accessToken and storeName");
      }

      const shopDomain = normalizeShopDomain(storeName);
      if (!shopDomain || !shopDomain.match(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/)) {
        return sendApiError(res, 400, "Invalid storeName. Expected shopname or shopname.myshopify.com");
      }
    }

    // Process all orders
    const results = [];
    let hasErrors = false;

    for (let i = 0; i < ordersToProcess.length; i++) {
      const orderData = ordersToProcess[i];

      // For array requests, each order can have its own storeName and accessToken
      // If not provided, use the common ones from headers/query
      const orderAccessToken = orderData?.access_token || accessToken;
      const orderStoreName =
        orderData?.storeName ||
        orderData?.shop ||
        orderData?.store ||
        req.query?.storeName ||
        req.query?.shop;

      // Validate required parameters for this order
      if (!orderAccessToken) {
        results.push({
          success: false,
          error: 'Missing required parameter: accessToken',
          order: orderData?.orderName || orderData?.orderId || `Order at index ${i}`,
        });
        hasErrors = true;
        continue;
      }

      if (!orderStoreName) {
        results.push({
          success: false,
          error: 'Missing required parameter: storeName',
          order: orderData?.orderName || orderData?.orderId || `Order at index ${i}`,
        });
        hasErrors = true;
        continue;
      }

      const orderShopDomain = normalizeShopDomain(orderStoreName);

      if (!orderShopDomain || !orderShopDomain.match(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/)) {
        results.push({
          success: false,
          error: 'Invalid storeName for this order',
          order: orderData?.orderName || orderData?.orderId || `Order at index ${i}`,
        });
        hasErrors = true;
        continue;
      }

      try {
        const result = await processSingleOrderFulfillment({
          orderData: {
            ...orderData,
            access_token: orderAccessToken,
          },
          shopDomain: orderShopDomain,
          accessToken: orderAccessToken,
          apiVersion,
        });
        results.push(result);
      } catch (err) {
        hasErrors = true;
        results.push({
          success: false,
          error: err.message || 'Unknown error',
          order: orderData?.orderName || orderData?.orderId || `Order at index ${i}`,
        });
      }
    }

    // Return appropriate response format
    if (isArrayRequest) {
      // For array requests, always return array of results
      const statusCode = hasErrors ? (results.some((r) => r.success) ? 207 : 400) : 200; // 207 Multi-Status if mixed results
      if (!hasErrors) {
        const successLog = JSON.stringify({
          level: 'INFO',
          platform: 'shopify',
          method: req.method,
          api: req.originalUrl || req.url,
          function: 'fulfillShopifyOrder',
          operation: 'Shopify batch order fulfillment completed successfully',
          shop: req.body?.[0]?.storeName || req.query?.shop || 'unknown',
          result: {
            total: ordersToProcess.length,
            succeeded: results.filter((r) => r.success).length,
            failed: results.filter((r) => !r.success).length,
            orderNames: results.slice(0, 5).map(r => r.orderName || r.order || null),
          },
          timestamp: new Date().toISOString()
        });
        console.log(successLog);
        log('Success in fulfillShopifyOrder (batch): %s', successLog);
      }
      return res.status(statusCode).json({
        success: !hasErrors,
        message: hasErrors ? 'Some orders failed to fulfill' : 'All orders fulfilled successfully',
        results,
        total: ordersToProcess.length,
        succeeded: results.filter((r) => r.success).length,
        failed: results.filter((r) => !r.success).length,
      });
    } else {
      // For single order requests, maintain backward compatibility with original response format
      const result = results[0];
      if (result.success) {
        const successLog = JSON.stringify({
          level: 'INFO',
          platform: 'shopify',
          method: req.method,
          api: req.originalUrl || req.url,
          function: 'fulfillShopifyOrder',
          operation: 'Shopify order fulfilled successfully',
          shop: req.body?.storeName || req.body?.shop || req.query?.shop || 'unknown',
          result: {
            orderName: result.orderName || result.order || null,
            fulfillmentId: result.fulfillmentId || null,
            trackingNumber: result.trackingNumber || null,
          },
          timestamp: new Date().toISOString()
        });
        console.log(successLog);
        log('Success in fulfillShopifyOrder: %s', successLog);
        return res.status(200).json(result);
      } else {
        return sendApiError(res, 400, 'Failed to fulfill order');
      }
    }
  } catch (err) {
    const errorJson = JSON.stringify({
      level: 'ERROR',
      platform: 'shopify',
      source: 'shopify_api',
      function: 'fulfillShopifyOrder',
      shop: req.body?.storeName || req.query?.shop || 'unknown',
      httpStatus: err?.response?.status || null,
      message: `Shopify order fulfillment failed: ${err?.message || 'Unknown error'}`,
      detail: err?.response?.data?.errors?.[0]?.message || err?.response?.data?.message || null,
      timestamp: new Date().toISOString()
    });
    console.error('Shopify API Error in fulfillShopifyOrder: %s', errorJson);
    log('Formatted error in fulfillShopifyOrder: %s', errorJson);
    return sendApiError(res, err);
  }
};

// Build GraphQL mutation for setting order metafield
const buildMetafieldSetMutation = (orderId, namespace, key, value) => {
  // Escape special characters in GraphQL string values
  const escapeGraphQLString = (str) => {
    return String(str)
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/\n/g, '\\n')
      .replace(/\r/g, '\\r')
      .replace(/\t/g, '\\t');
  };

  return `
    mutation {
      metafieldsSet(metafields: [{
        ownerId: "${orderId}",
        namespace: "${escapeGraphQLString(namespace)}",
        key: "${escapeGraphQLString(key)}",
        value: "${escapeGraphQLString(value)}",
        type: "single_line_text_field"
      }]) {
        metafields {
          id
          namespace
          key
          value
        }
        userErrors {
          field
          message
        }
      }
    }
  `;
};

// Build GraphQL mutation for adding a tag to an order
const buildOrderTagsAddMutation = (orderId, tag) => {
  const escapeGraphQLString = (str) => {
    return String(str)
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/\n/g, '\\n')
      .replace(/\r/g, '\\r')
      .replace(/\t/g, '\\t');
  };

  const escapedTag = escapeGraphQLString(tag);

  return `
    mutation {
      tagsAdd(id: "${orderId}", tags: ["${escapedTag}"]) {
        node {
          id
        }
        userErrors {
          field
          message
        }
      }
    }
  `;
};

// Build GraphQL mutation for removing tags from an order
const buildOrderTagsRemoveMutation = (orderId, tags) => {
  const escapeGraphQLString = (str) => {
    return String(str)
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/\n/g, '\\n')
      .replace(/\r/g, '\\r')
      .replace(/\t/g, '\\t');
  };

  const escapedTags = tags.map((t) => `"${escapeGraphQLString(t)}"`).join(', ');

  return `
    mutation {
      tagsRemove(id: "${orderId}", tags: [${escapedTags}]) {
        node {
          id
        }
        userErrors {
          field
          message
        }
      }
    }
  `;
};

// Helper function to update a single order's metafield
const updateOrderMetafield = async ({
  shopDomain,
  accessToken,
  apiVersion,
  orderId,
  referenceNumber,
  namespace = 'custom',
  key = 'reference_number',
}) => {
  const endpoint = `https://${shopDomain}/admin/api/${apiVersion}/graphql.json`;
  const headers = {
    'X-Shopify-Access-Token': accessToken,
    'Content-Type': 'application/json',
  };

  // Normalize order ID to GID format
  const normalizedOrderId = normalizeOrderId(orderId);

  const mutation = buildMetafieldSetMutation(normalizedOrderId, namespace, key, referenceNumber);

  try {
    const resp = await axios.post(endpoint, { query: mutation, variables: {} }, { headers });

    if (resp.data.errors) {
      const message = Array.isArray(resp.data.errors)
        ? resp.data.errors.map((e) => e.message).join('; ')
        : 'Unknown GraphQL error';
      const error = new Error(message);
      error.status = 502;
      throw error;
    }

    const metafieldData = resp.data.data?.metafieldsSet;

    if (metafieldData?.userErrors && metafieldData.userErrors.length > 0) {
      const errorMessages = metafieldData.userErrors
        .map((e) => `${e.field}: ${e.message}`)
        .join('; ');
      const error = new Error(errorMessages);
      error.status = 400;
      throw error;
    }

    return {
      success: true,
      orderId: normalizedOrderId,
      metafield: metafieldData?.metafields?.[0] || null,
    };
  } catch (err) {
    const status = err?.response?.status || err.status || 500;
    const message =
      (err?.response?.data && (err.response.data.errors || err.response.data.error)) ||
      err.message ||
      'Request failed';
    const error = new Error(typeof message === 'string' ? message : JSON.stringify(message));
    error.status = status;
    throw error;
  }
};

const updateOrderBooleanMetafield = async ({
  shopDomain,
  accessToken,
  apiVersion,
  orderId,
  namespace = 'custom',
  key,
  value,
}) => {
  const endpoint = `https://${shopDomain}/admin/api/${apiVersion}/graphql.json`;
  const headers = {
    'X-Shopify-Access-Token': accessToken,
    'Content-Type': 'application/json',
  };

  const normalizeBoolean = (v) => (v ? 'true' : 'false');
  const escapeGraphQLString = (str) =>
    String(str)
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/\n/g, '\\n')
      .replace(/\r/g, '\\r')
      .replace(/\t/g, '\\t');

  const normalizedOrderId = normalizeOrderId(orderId);
  const mutation = `
    mutation {
      metafieldsSet(metafields: [{
        ownerId: "${normalizedOrderId}",
        namespace: "${escapeGraphQLString(namespace)}",
        key: "${escapeGraphQLString(key)}",
        value: "${normalizeBoolean(value)}",
        type: "boolean"
      }]) {
        metafields {
          id
          namespace
          key
          value
          type
        }
        userErrors {
          field
          message
        }
      }
    }
  `;

  const resp = await axios.post(endpoint, { query: mutation, variables: {} }, { headers });

  if (resp.data?.errors) {
    const message = Array.isArray(resp.data.errors)
      ? resp.data.errors.map((e) => e.message).join('; ')
      : 'Unknown GraphQL error';
    const error = new Error(message);
    error.status = 502;
    throw error;
  }

  const metafieldData = resp.data?.data?.metafieldsSet;
  if (metafieldData?.userErrors && metafieldData.userErrors.length > 0) {
    const errorMessages = metafieldData.userErrors
      .map((e) => `${e.field}: ${e.message}`)
      .join('; ');
    const error = new Error(errorMessages);
    error.status = 400;
    throw error;
  }

  return metafieldData?.metafields?.[0] || null;
};

// Helper to append a note to an order using Shopify GraphQL Admin API
const appendOrderNote = async ({ shopDomain, accessToken, apiVersion, orderId, noteToAppend }) => {
  if (!noteToAppend) return null;
  const endpoint = `https://${shopDomain}/admin/api/${apiVersion}/graphql.json`;
  const headers = {
    'X-Shopify-Access-Token': accessToken,
    'Content-Type': 'application/json',
  };

  const normalizedOrderId = normalizeOrderId(orderId);
  const escapedNote = String(noteToAppend)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t');

  const mutation = `
    mutation {
      orderUpdate(input: { id: "${normalizedOrderId}", note: "${escapedNote}" }) {
        order {
          id
          note
        }
        userErrors {
          field
          message
        }
      }
    }
  `;

  const resp = await axios.post(endpoint, { query: mutation, variables: {} }, { headers });

  if (resp.data.errors) {
    const message = Array.isArray(resp.data.errors)
      ? resp.data.errors.map((e) => e.message).join('; ')
      : 'Unknown GraphQL error';
    const error = new Error(message);
    error.status = 502;
    throw error;
  }

  const data = resp.data?.data?.orderUpdate;
  if (data?.userErrors && data.userErrors.length > 0) {
    const errorMessages = data.userErrors.map((e) => `${e.field}: ${e.message}`).join('; ');
    const error = new Error(errorMessages);
    error.status = 400;
    throw error;
  }

  return data?.order || null;
};

// Helper function to replace a single "status" tag on an order
// It first removes old status tags, then adds the new tag.
const updateOrderTags = async ({
  shopDomain,
  accessToken,
  apiVersion,
  orderId,
  tag,
  removeTags = [],
}) => {
  const endpoint = `https://${shopDomain}/admin/api/${apiVersion}/graphql.json`;
  const headers = {
    'X-Shopify-Access-Token': accessToken,
    'Content-Type': 'application/json',
  };

  const normalizedOrderId = normalizeOrderId(orderId);

  try {
    // 1) Remove old status tags if any
    if (removeTags && removeTags.length > 0) {
      const mutationRemove = buildOrderTagsRemoveMutation(normalizedOrderId, removeTags);
      const respRemove = await axios.post(
        endpoint,
        { query: mutationRemove, variables: {} },
        { headers }
      );

      if (respRemove.data.errors) {
        const message = Array.isArray(respRemove.data.errors)
          ? respRemove.data.errors.map((e) => e.message).join('; ')
          : 'Unknown GraphQL error';
        const error = new Error(message);
        error.status = 502;
        throw error;
      }

      const removeData = respRemove.data.data?.tagsRemove;
      if (removeData?.userErrors && removeData.userErrors.length > 0) {
        const errorMessages = removeData.userErrors
          .map((e) => `${e.field}: ${e.message}`)
          .join('; ');
        const error = new Error(errorMessages);
        error.status = 400;
        throw error;
      }
    }

    // 2) Add the new tag
    const mutationAdd = buildOrderTagsAddMutation(normalizedOrderId, tag);
    const respAdd = await axios.post(endpoint, { query: mutationAdd, variables: {} }, { headers });

    if (respAdd.data.errors) {
      const message = Array.isArray(respAdd.data.errors)
        ? respAdd.data.errors.map((e) => e.message).join('; ')
        : 'Unknown GraphQL error';
      const error = new Error(message);
      error.status = 502;
      throw error;
    }

    const tagsData = respAdd.data.data?.tagsAdd;
    if (tagsData?.userErrors && tagsData.userErrors.length > 0) {
      const errorMessages = tagsData.userErrors.map((e) => `${e.field}: ${e.message}`).join('; ');
      const error = new Error(errorMessages);
      error.status = 400;
      throw error;
    }

    return {
      success: true,
      orderId: normalizedOrderId,
      tag,
      removed: removeTags,
    };
  } catch (err) {
    const status = err?.response?.status || err.status || 500;
    const message =
      (err?.response?.data && (err.response.data.errors || err.response.data.error)) ||
      err.message ||
      'Request failed';
    const error = new Error(typeof message === 'string' ? message : JSON.stringify(message));
    error.status = status;
    throw error;
  }
};

// (Tracking/fulfillment helpers are implemented further below via createFulfillment/processSingleOrderFulfillment.)

// Endpoint to update order metafields with reference numbers
const updateOrderReferenceNumbers = async (req, res) => {
  try {
    logIncomingRequest(log, {
      method: req.method,
      path: req.originalUrl || req.url,
      functionName: 'updateOrderReferenceNumbers',
      accountKey: req.body?.account_key || req.query?.account_key,
      body: req.body,
      query: req.query,
    });
    let accessToken = req.body?.access_token || req.headers['x-shopify-access-token'];
    const authHeader = req.headers?.authorization || req.headers?.Authorization;

    if (!accessToken && authHeader && authHeader.startsWith('Bearer ')) {
      accessToken = authHeader.slice(7).trim();
    }

    // Validate request body is an array
    if (!Array.isArray(req.body.orders)) {
      return sendApiError(res, 400, "Request body must contain an \"orders\" array");
    }

    const orders = req.body.orders;
    const storeName =
      req.body?.storeName ||
      req.body?.shop ||
      req.body?.store ||
      req.query?.storeName ||
      req.query?.shop;
    const namespace = req.body?.namespace || 'custom';
    const metafieldKey = req.body?.metafieldKey || 'reference_number';
    const apiVersion = process.env.SHOPIFY_API_VERSION || '2025-10';

    if (!accessToken || !storeName) {
      return sendApiError(res, 400, "Missing required parameters: accessToken and storeName");
    }

    if (orders.length === 0) {
      return sendApiError(res, 400, "Orders array cannot be empty");
    }

    const shopDomain = normalizeShopDomain(storeName);
    if (!shopDomain || !shopDomain.match(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/)) {
      return sendApiError(res, 400, "Invalid storeName. Expected shopname or shopname.myshopify.com");
    }

    // Process all orders
    const results = [];
    let hasErrors = false;

    for (let i = 0; i < orders.length; i++) {
      const order = orders[i];
      let orderId = order?.orderId || order?.order_id || order?.id;
      const orderName = order?.orderName || order?.order_name || order?.name;
      const referenceNumber = order?.referenceNumber || order?.reference_number || order?.reference;

      // Validate required fields for each order
      if (!orderId && !orderName) {
        results.push({
          success: false,
          error: 'Missing required parameter: orderId or orderName',
          orderIndex: i,
          order: `Order at index ${i}`,
        });
        hasErrors = true;
        continue;
      }

      if (!referenceNumber) {
        results.push({
          success: false,
          error: 'Missing required parameter: referenceNumber',
          orderIndex: i,
          order: orderName || orderId || `Order at index ${i}`,
        });
        hasErrors = true;
        continue;
      }

      // Allow per-order access token and store name override
      const orderAccessToken = order?.access_token || accessToken;
      const orderStoreName = order?.storeName || order?.shop || order?.store || storeName;
      const orderShopDomain = normalizeShopDomain(orderStoreName);

      if (!orderShopDomain || !orderShopDomain.match(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/)) {
        results.push({
          success: false,
          error: 'Invalid storeName for this order',
          orderIndex: i,
          order: orderName || orderId || `Order at index ${i}`,
        });
        hasErrors = true;
        continue;
      }

      try {
        // If orderName is provided but not orderId, fetch the order first
        if (orderName && !orderId) {
          const fetchedOrder = await fetchOrderByName({
            shopDomain: orderShopDomain,
            accessToken: orderAccessToken,
            apiVersion,
            orderName,
          });
          if (!fetchedOrder) {
            throw new Error('Order not found');
          }
          orderId = fetchedOrder.id;
        }

        const result = await updateOrderMetafield({
          shopDomain: orderShopDomain,
          accessToken: orderAccessToken,
          apiVersion,
          orderId,
          referenceNumber: String(referenceNumber),
          namespace: order?.namespace || namespace,
          key: order?.metafieldKey || order?.metafield_key || metafieldKey,
        });

        results.push({
          ...result,
          orderIndex: i,
          order: orderName || orderId,
          referenceNumber: String(referenceNumber),
        });
      } catch (err) {
        hasErrors = true;
        results.push({
          success: false,
          error: err.message || 'Unknown error',
          orderIndex: i,
          order: orderName || orderId || `Order at index ${i}`,
          referenceNumber: referenceNumber ? String(referenceNumber) : null,
        });
      }
    }

    // Return results
    const statusCode = hasErrors ? (results.some((r) => r.success) ? 207 : 400) : 200; // 207 Multi-Status if mixed results
    if (!hasErrors) {
      const successLog = JSON.stringify({
        level: 'INFO',
        platform: 'shopify',
        method: req.method,
        api: req.originalUrl || req.url,
        function: 'updateOrderReferenceNumbers',
        operation: 'Shopify order reference numbers updated successfully',
        shop: shopDomain,
        result: {
          total: orders.length,
          succeeded: results.filter((r) => r.success).length,
          failed: results.filter((r) => !r.success).length,
          updatedOrders: results.slice(0, 5).map(r => ({ order: r.order, referenceNumber: r.referenceNumber })),
        },
        timestamp: new Date().toISOString()
      });
      console.log('Success in updateOrderReferenceNumbers: %s', successLog);
      log('Success in updateOrderReferenceNumbers: %s', successLog);
    }
    return res.status(statusCode).json({
      success: !hasErrors,
      message: hasErrors ? 'Some orders failed to update' : 'All orders updated successfully',
      results,
      total: orders.length,
      succeeded: results.filter((r) => r.success).length,
      failed: results.filter((r) => !r.success).length,
    });
  } catch (err) {
    const errorJson = JSON.stringify({
      level: 'ERROR',
      platform: 'shopify',
      source: 'shopify_api',
      function: 'updateOrderReferenceNumbers',
      shop: req.body?.storeName || req.query?.shop || 'unknown',
      httpStatus: err?.response?.status || null,
      message: `Failed to update Shopify order reference numbers: ${err?.message || 'Unknown error'}`,
      detail: err?.response?.data?.errors?.[0]?.message || err?.response?.data?.message || null,
      timestamp: new Date().toISOString()
    });
    console.error(errorJson);
    log('Error updating order reference numbers: %s', errorJson || 'Unknown error');
    return sendApiError(res, err);
  }
};

// Endpoint to update a single order's fulfillment status via metafield.
// Accepts: storeName, access_token, orderNumber/orderName, status
// Uses Shopify GraphQL Admin API under the hood to set a metafield on the Order.
const updateOrderFulfillmentStatus = async (req, res) => {
  try {
    logIncomingRequest(log, {
      method: req.method,
      path: req.originalUrl || req.url,
      functionName: 'updateOrderFulfillmentStatus',
      accountKey: req.body?.account_key || req.query?.account_key,
      body: req.body,
      query: req.query,
    });
    let accessToken = req.body?.access_token || req.headers['x-shopify-access-token'];
    const authHeader = req.headers?.authorization || req.headers?.Authorization;

    if (!accessToken && authHeader && authHeader.startsWith('Bearer ')) {
      accessToken = authHeader.slice(7).trim();
    }

    const storeName =
      req.body?.storeName ||
      req.body?.shop ||
      req.body?.store ||
      req.query?.storeName ||
      req.query?.shop;

    const orderNumber =
      req.body?.orderNumber ||
      req.body?.orderName ||
      req.body?.name ||
      req.query?.orderNumber ||
      req.query?.orderName ||
      req.query?.name;

    // Allow status and access token via query params as well (for webhook-style usage)
    if (!accessToken) {
      accessToken = req.query?.access_token || req.query?.token;
    }
    const selectOrderId = {
      order_pos: [orderNumber],
      account_key: req.query?.account_key,
    };
    console.log('selectOrderId=================>>>>>>>>>>>', selectOrderId);
    const orderStatusData = await finerworksService.GET_ORDER_STATUS(selectOrderId);
    console.log('orderStatusData=================>>>>>>>>>>>', orderStatusData);

    const statusValue =
      req.body?.status || req.query?.status || orderStatusData.orders[0].order_status_label;
    const orderObj = orderStatusData.orders[0];

    console.log('orderObj========', orderObj);
    console.log('statusValue========', statusValue);
    const namespace = req.body?.namespace || 'custom';
    const metafieldKey = req.body?.metafieldKey || 'fulfillment_status';
    const apiVersion = process.env.SHOPIFY_API_VERSION || '2025-10';

    // Map incoming status to the status we want to store/display
    const rawStatus = String(statusValue).trim();
    const rawStatusLower = rawStatus.toLowerCase();
    let effectiveStatus = rawStatus;

    // Custom mappings for metafield:
    // - "in progress"  -> "In progress"
    // - "shipped"      -> "Fulfilled"
    if (rawStatusLower === 'in progress' || rawStatusLower === 'in_progress') {
      effectiveStatus = 'In progress';
    } else if (rawStatusLower === 'shipped') {
      effectiveStatus = 'Fulfilled';
    }

    if (!accessToken || !storeName || !orderNumber || !statusValue) {
      return sendApiError(res, 400, "Missing required parameters: accessToken, storeName, orderNumber, status");
    }

    const shopDomain = normalizeShopDomain(storeName);
    if (!shopDomain || !shopDomain.match(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/)) {
      return sendApiError(res, 400, "Invalid storeName. Expected shopname or shopname.myshopify.com");
    }

    // Fetch order by name/number to get the GID
    const order = await fetchOrderByName({
      shopDomain,
      accessToken,
      apiVersion,
      orderName: orderStatusData.orders[0].order_po.replace(/\D/g, ''),
      // orderName: '1015'
    });
    console.log('order=======>>>>', order);

    if (!order || !order.id) {
      return sendApiError(res, 404, "Order not found");
    }

    // If tracking info is present from FinerWorks, create a fulfillment with tracking on the Shopify order
    // and also append tracking details to the order note so they are visible in the UI.
    try {
      const shipment = Array.isArray(orderObj?.shipments) ? orderObj.shipments[0] : null;
      const trackingNumber = shipment?.tracking_number;
      const trackingUrl = shipment?.tracking_url;
      const carrier = shipment?.carrier;

      if (trackingNumber && trackingUrl) {
        console.log('tracking present');

        // Try to create a fulfillment with tracking
        try {
          await processSingleOrderFulfillment({
            orderData: {
              orderId: order.id,
              trackingInfo: {
                number: trackingNumber,
                url: trackingUrl,
                company: carrier || null,
              },
            },
            shopDomain,
            accessToken,
            apiVersion,
          });
        } catch (fulfillmentErr) {
          log('processSingleOrderFulfillment (tracking) failed: %s', fulfillmentErr?.message);
        }

        // Also append tracking info into the Shopify order note (preserve existing content)
        try {
          const trackingNoteLines = [
            'Tracking information from FinerWorks',
            `Tracking Number: ${trackingNumber}`,
            `Tracking URL: ${trackingUrl}`,
            carrier ? `Carrier: ${carrier}` : null,
          ].filter(Boolean);

          const trackingNote = trackingNoteLines.join('\n');
          const existingNote = order?.note ? String(order.note) : '';
          const combinedNote = existingNote ? `${existingNote}\n\n${trackingNote}` : trackingNote;

          await appendOrderNote({
            shopDomain,
            accessToken,
            apiVersion,
            orderId: order.id,
            noteToAppend: combinedNote,
          });
        } catch (noteErr) {
          log('appendOrderNote (tracking) failed: %s', noteErr?.message);
        }
      }
    } catch (trackingErr) {
      log('tracking handling block failed: %s', trackingErr?.message);
    }

    const result = await updateOrderMetafield({
      shopDomain,
      accessToken,
      apiVersion,
      orderId: order.id,
      referenceNumber: String(effectiveStatus),
      namespace,
      key: metafieldKey,
    });

    // Update Shopify order tags so they show in the orders listing dashboard.
    // Tag value rules:
    // - "in progress" -> "In progress"
    // - "shipped"     -> "shipped"
    // - everything else -> same as effectiveStatus
    let tagValue = effectiveStatus;
    if (rawStatusLower === 'shipped') {
      tagValue = 'shipped';
    }

    const statusTagsToRemove = [
      'In progress',
      'in progress',
      'In Progress',
      'shipped',
      'Fulfilled',
      'fulfilled',
    ].filter((t) => t.toLowerCase() !== String(tagValue).toLowerCase());

    const tagUpdateResult = await updateOrderTags({
      shopDomain,
      accessToken,
      apiVersion,
      orderId: order.id,
      tag: String(tagValue),
      removeTags: statusTagsToRemove,
    });

    // Optionally trigger a real Shopify fulfillment so that the native
    // fulfillment status in the Shopify admin UI/order list is updated.
    let fulfillmentResult = null;
    const statusStr = rawStatusLower;
    const shouldFulfill =
      statusStr === 'shipped' ||
      statusStr === 'fulfilled' ||
      statusStr === 'complete' ||
      statusStr === 'completed';

    if (shouldFulfill) {
      try {
        fulfillmentResult = await processSingleOrderFulfillment({
          orderData: {
            orderName: order.name || orderNumber,
          },
          shopDomain,
          accessToken,
          apiVersion,
        });
      } catch (fulfillErr) {
        // If there are no remaining items to fulfill, treat as non-fatal
        const msg = fulfillErr?.message || '';
        if (!msg.includes('No items available to fulfill')) {
          throw fulfillErr;
        }
      }
    }

    const successLog = JSON.stringify({
      level: 'INFO',
      platform: 'shopify',
      method: req.method,
      api: req.originalUrl || req.url,
      function: 'updateOrderFulfillmentStatus',
      operation: 'Shopify order fulfillment status updated successfully',
      shop: shopDomain,
      account_key: req.query?.account_key || 'unknown',
      result: {
        orderId: result.orderId,
        orderNumber,
        status: String(effectiveStatus),
        metafieldKey,
        tagValue: tagUpdateResult?.tag || null,
      },
      timestamp: new Date().toISOString()
    });
    console.log('Success in updateOrderFulfillmentStatus: %s', successLog);
    log('Success in updateOrderFulfillmentStatus: %s', successLog);
    return res.status(200).json({
      success: true,
      message: 'Order fulfillment status updated successfully',
      orderId: result.orderId,
      status: String(effectiveStatus),
      metafield: result.metafield,
      tag: tagUpdateResult,
      fulfillment: fulfillmentResult,
    });
  } catch (err) {
    const isShopifyError = err?.response?.config?.url?.includes('myshopify.com');
    const isFinerworksError = err?.response?.config?.url?.includes('finerworks.com') || err?.config?.url?.includes('finerworks.com');
    console.error(JSON.stringify({
      level: 'ERROR',
      platform: 'shopify',
      source: isShopifyError ? 'shopify_api' : (isFinerworksError ? 'finerworks_api' : 'lambda'),
      function: 'updateOrderFulfillmentStatus',
      shop: req.body?.storeName || req.query?.shop || 'unknown',
      orderNumber: req.body?.orderNumber || req.body?.orderName || req.query?.orderNumber || 'unknown',
      account_key: req.query?.account_key || 'unknown',
      httpStatus: err?.response?.status || null,
      message: `Failed to update Shopify order fulfillment status: ${err?.message || 'Unknown error'}`,
      detail: err?.response?.data?.errors?.[0]?.message || err?.response?.data?.message || null,
      timestamp: new Date().toISOString()
    }));
    return sendApiError(res, err);
  }
};

// Helpers to build Shopify variant option values (e.g., Type, Media, Style).
//
// IMPORTANT:
// - For a multi-variant Shopify product, every variant must provide a value for
//   every defined product option, otherwise Shopify can reject the variant in
//   productVariantsBulkCreate.
// - Some FinerWorks items (e.g., Cards) may not have `media`/`style` labels, so
//   we derive fallback values (e.g., from `name` or `product_size`), and use
//   "N/A" where needed. We also ensure the product's `productOptions` include
//   these derived values.
const getLabelValue = (product, key) => {
  if (!product || !Array.isArray(product.labels)) return null;
  const entry = product.labels.find(
    (l) => l && l.key && String(l.key).toLowerCase() === String(key).toLowerCase()
  );
  return entry && entry.value != null ? String(entry.value) : null;
};

const deriveOptionValue = (product, optionName) => {
  const opt = String(optionName || '').toLowerCase();

  if (opt === 'type') {
    return getLabelValue(product, 'type') || 'Default';
  }

  if (opt === 'media') {
    const media = getLabelValue(product, 'media');
    if (media) return media;

    // Cards payload often includes a `name` label instead of `media`.
    const name = getLabelValue(product, 'name');
    if (name) return name;

    const w = product?.product_size?.width;
    const h = product?.product_size?.height;
    if (typeof w === 'number' && typeof h === 'number' && w > 0 && h > 0) {
      return `${w} x ${h}`;
    }

    return 'N/A';
  }

  if (opt === 'style') {
    return getLabelValue(product, 'style') || 'N/A';
  }

  // Unknown option name: keep Shopify happy with a value.
  return 'N/A';
};

const buildVariantOptionValues = (product, optionNames) => {
  const names =
    Array.isArray(optionNames) && optionNames.length ? optionNames : ['Type', 'Media', 'Style'];

  return names.map((name) => ({
    optionName: name,
    name: deriveOptionValue(product, name),
  }));
};

// Endpoint to create/sync products in Shopify using GraphQL Admin API.
// Expects payload:
// {
//   "account_key": "...",          // currently unused here
//   "productsList": [ { ... } ],   // array of products (see example in request)
//   "storeName": "shop.myshopify.com",
//   "access_token": "shpat_..."
// }
const syncShopifyProducts = async (req, res) => {
  try {
    let accessToken = req.body?.access_token || req.headers['x-shopify-access-token'];
    const authHeader = req.headers?.authorization || req.headers?.Authorization;

    if (!accessToken && authHeader && authHeader.startsWith('Bearer ')) {
      accessToken = authHeader.slice(7).trim();
    }

    const storeName =
      req.body?.storeName ||
      req.body?.shop ||
      req.body?.store ||
      req.query?.storeName ||
      req.query?.shop;

    const rawProducts = Array.isArray(req.body?.productsList) ? req.body.productsList : [];
    const apiVersion = String(process.env.SHOPIFY_API_VERSION || '2025-10').trim();
    const assignFinerWorksShippingProfile =
      req.body?.assign_finerworks_shipping_profile === true ||
      req.body?.assignFinerWorksShippingProfile === true;

    if (!accessToken || !storeName) {
      return sendApiError(res, 400, "Missing required parameters: accessToken and storeName");
    }

    if (!rawProducts.length) {
      return sendApiError(res, 400, "productsList must be a non-empty array");
    }

    const shopDomain = normalizeShopDomain(storeName);
    if (!shopDomain || !shopDomain.match(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/)) {
      return sendApiError(res, 400, "Invalid storeName. Expected shopname or shopname.myshopify.com");
    }

    // Variant logic applies only when the "primary" field is present on at least one product.
    // - If "primary" (or "primaryItem") is absent on all products → treat each as a single product; no grouping.
    // - If "primary" is present (true or false) on any product → group by image_guid and apply variant logic.
    const hasPrimaryField = rawProducts.some((p) => p && ('primary' in p || 'primaryItem' in p));

    let products = [];

    if (!hasPrimaryField) {
      // No primary field: treat every item as a single product; variant logic not applied.
      products = rawProducts.map((item) => (item ? { ...item } : item)).filter(Boolean);
    } else {
      // Primary field present: group by image_guid to determine primary items and their variants.
      // - If multiple items share the same image_guid, they are considered variants.
      //   Among them, the one with primaryItem === true or primary === true (when present) is the primary item,
      //   and the remaining items are attached under it as variants.
      // - If image_guid is unique or missing, the item is treated as an individual product.
      const imageGuidMap = new Map();

      for (const item of rawProducts) {
        const guid = item && item.image_guid;
        if (!guid) {
          products.push(item);
          continue;
        }

        if (!imageGuidMap.has(guid)) {
          imageGuidMap.set(guid, []);
        }
        imageGuidMap.get(guid).push(item);
      }

      for (const items of imageGuidMap.values()) {
        if (!Array.isArray(items) || !items.length) {
          continue;
        }

        if (items.length === 1) {
          products.push(items[0]);
          continue;
        }

        // More than one product with the same image_guid -> variants.
        // Choose the primary item when marked (primaryItem === true or primary === true), otherwise default to the first.
        let primary = items.find((p) => p && (p.primaryItem === true || p.primary === true));
        if (!primary) {
          primary = items[0];
        }

        const variants = items.filter((p) => p !== primary);
        if (variants.length) {
          primary.variants = variants;

          const allItems = [primary, ...variants];
          const optionNames = ['Type', 'Media', 'Style'];

          const uniqueValuesByOption = new Map();
          for (const optName of optionNames) {
            uniqueValuesByOption.set(optName, []);
          }

          for (const item of allItems) {
            if (!item) continue;
            for (const optName of optionNames) {
              const val = deriveOptionValue(item, optName);
              const list = uniqueValuesByOption.get(optName);
              if (list && !list.includes(val)) {
                list.push(val);
              }
            }
          }

          const productOptions = optionNames.map((optName) => ({
            name: optName,
            values: (uniqueValuesByOption.get(optName) || []).map((v) => ({
              name: v,
            })),
          }));

          primary.productOptions = productOptions;
        }

        products.push(primary);
      }
    }

    // Fetch fulfillment locations once for all inventory updates
    let onlineFulfillmentLocationIds = [];
    let primaryLocationId = null;
    try {
      onlineFulfillmentLocationIds = await fetchOnlineFulfillmentLocations({
        shopDomain,
        accessToken,
        apiVersion,
      });
      primaryLocationId = onlineFulfillmentLocationIds[0] || null;
    } catch (locErr) {
      return sendApiError(res, locErr);
    }

    if (!primaryLocationId) {
      return sendApiError(res, 400, "No Shopify locations found; cannot set inventory quantity");
    }

    // Stock a single primary location so quantity_in_stock maps to total available units.
    const inventoryLocationIds = [primaryLocationId];

    // Fetch the "FinerWorks Shipping" delivery profile once so we can associate created variants with it.
    let finerWorksShippingProfileGid = null;
    try {
      finerWorksShippingProfileGid = await fetchDeliveryProfileGidByName({
        shopDomain,
        accessToken,
        apiVersion,
        profileName: 'FinerWorks Shipping',
      });
      console.log('finerWorksShippingProfileGid========', finerWorksShippingProfileGid);
      if (!finerWorksShippingProfileGid) {
        console.warn(
          `Shopify shipping profile "FinerWorks Shipping" not found for shop ${shopDomain}; products will be created without a custom shipping profile.`
        );
      }
    } catch (profileErr) {
      // Do not block product creation if shipping profiles cannot be fetched; just log the issue.
      console.error(
        `Failed to fetch Shopify shipping profiles for shop ${shopDomain}:`,
        profileErr.message || profileErr
      );
    }

    // Collect all SKUs we are about to sync (primary + variants per product).
    const allSkusToSync = [];
    for (const p of products) {
      if (p?.sku != null) allSkusToSync.push(String(p.sku).trim());
      if (Array.isArray(p?.variants)) {
        for (const v of p.variants) {
          if (v?.sku != null) allSkusToSync.push(String(v.sku).trim());
        }
      }
    }
    const uniqueSkusToSync = [...new Set(allSkusToSync.filter(Boolean))];

    // Fetch which of these SKUs already exist in the Shopify store so we do not create duplicates.
    let existingSkusInShop = new Set();
    try {
      existingSkusInShop = await fetchExistingSkusInShop({
        shopDomain,
        accessToken,
        apiVersion,
        skuList: uniqueSkusToSync,
      });
    } catch (lookupErr) {
      console.warn(
        'Could not fetch existing SKUs from Shopify; will attempt sync and rely on API errors for duplicates:',
        lookupErr?.message
      );
    }

    const results = [];
    let hasErrors = false;

    for (let i = 0; i < products.length; i++) {
      const product = products[i];
      const variantSourceProducts = [
        product,
        ...(Array.isArray(product?.variants) ? product.variants : []),
      ];
      const productSkus = variantSourceProducts
        .map((s) => (s?.sku != null ? String(s.sku).trim() : ''))
        .filter(Boolean);

      const alreadyInShop = productSkus.filter((sku) => existingSkusInShop.has(sku));
      if (alreadyInShop.length > 0) {
        const resultEntry = {
          success: true,
          updated: true,
          index: i,
          sku: product?.sku || null,
          product_guid: product?.product_guid || null,
          reason: 'SKU(s) already exist in Shopify store; refreshing inventory and republishing',
          skusAlreadyInShop: alreadyInShop,
        };

        try {
          const variantsBySku = await fetchShopifyVariantsBySkus({
            shopDomain,
            accessToken,
            apiVersion,
            skuList: productSkus,
          });

          const inventoryTargets = [];
          const productIdsToRepublish = new Set();
          const variantGidsForShipping = [];

          for (const src of variantSourceProducts) {
            const srcSku = src?.sku != null ? String(src.sku).trim() : '';
            if (!srcSku) continue;
            const found = variantsBySku.get(srcSku);
            if (!found?.inventoryItemId) continue;
            if (found.productId) productIdsToRepublish.add(found.productId);
            if (found.variantId) variantGidsForShipping.push(found.variantId);

            inventoryTargets.push({
              sku: srcSku,
              inventoryItemId: found.inventoryItemId,
              quantity: resolveQuantityInStock(src),
              trackInventory: src?.track_inventory !== false,
            });
          }

          const { results: inventoryResults, errors: inventoryErrors } =
            await applyInventoryToShopifyVariants({
              shopDomain,
              accessToken,
              apiVersion,
              variantSources: inventoryTargets,
              locationIds: inventoryLocationIds,
            });

          resultEntry.inventoryAdjustments = inventoryResults;
          if (inventoryErrors.length) {
            hasErrors = true;
            resultEntry.inventoryErrors = inventoryErrors;
          }

          for (const productId of productIdsToRepublish) {
            try {
              const published = await publishProductToPrimaryChannel({
                shopDomain,
                accessToken,
                apiVersion,
                productId,
              });
              resultEntry.republished = published;
            } catch (publishErr) {
              hasErrors = true;
              resultEntry.publishError = publishErr.message || 'Unknown publish error';
            }
          }

          if (finerWorksShippingProfileGid && variantGidsForShipping.length) {
            try {
              const deliveryProfile = await applyFinerWorksShippingProfileForVariants({
                shopDomain,
                accessToken,
                apiVersion,
                deliveryProfileGid: finerWorksShippingProfileGid,
                variantGids: variantGidsForShipping,
                assignToFinerWorksProfile: assignFinerWorksShippingProfile,
              });
              resultEntry.shippingProfileAssignment = {
                deliveryProfileId: deliveryProfile?.id || finerWorksShippingProfileGid,
                variantGids: variantGidsForShipping,
                action: assignFinerWorksShippingProfile ? 'associated' : 'dissociated_to_general',
              };
            } catch (shippingErr) {
              hasErrors = true;
              resultEntry.shippingProfileError =
                shippingErr.message || 'Unknown shipping profile assignment error';
            }
          }

          const accountKey =
            req.body?.account_key || req.body?.accountKey || req.body?.accountkey || null;
          const firstProductId = productIdsToRepublish.values().next().value || null;
          const shopifyProductNumericId = firstProductId
            ? String(firstProductId).split('/').pop()
            : null;

          const virtualInventoryUpdates = [];
          const virtualInventoryUpdateErrors = [];

          for (const src of variantSourceProducts) {
            const srcSku = src?.sku ? String(src.sku) : null;
            if (!srcSku) continue;

            const item = {
              sku: srcSku,
              asking_price:
                src?.asking_price ??
                src?.per_item_price ??
                src?.price_details?.product_price ??
                src?.total_price ??
                0,
              name: src?.name || 'Untitled',
              description: src?.description_long || src?.description_short || '',
              quantity_in_stock: resolveQuantityInStock(src, 0),
              track_inventory: src?.track_inventory !== false,
              third_party_integrations: {
                ...(src?.third_party_integrations || {}),
                shopify_graphql_product_id: shopifyProductNumericId || firstProductId || null,
              },
            };

            try {
              const updateResult = await finerworksService.UPDATE_VIRTUAL_INVENTORY({
                virtual_inventory: [item],
                account_key: accountKey,
              });
              virtualInventoryUpdates.push({ sku: srcSku, result: updateResult });
            } catch (singleErr) {
              hasErrors = true;
              virtualInventoryUpdateErrors.push({
                sku: srcSku,
                error: singleErr.message || 'Unknown virtual inventory update error',
              });
            }
          }

          resultEntry.virtualInventoryUpdates = virtualInventoryUpdates;
          if (virtualInventoryUpdateErrors.length) {
            resultEntry.virtualInventoryUpdateErrors = virtualInventoryUpdateErrors;
          }
        } catch (refreshErr) {
          hasErrors = true;
          resultEntry.success = false;
          resultEntry.error = refreshErr.message || 'Failed to refresh existing Shopify product';
        }

        results.push(resultEntry);
        continue;
      }

      try {
        const created = await createShopifyProduct({
          shopDomain,
          accessToken,
          apiVersion,
          product,
        });

        const resultEntry = {
          success: true,
          index: i,
          sku: product?.sku || null,
          product_guid: product?.product_guid || null,
          shopifyProduct: created,
        };

        // Mark these SKUs as existing so we do not create them again in the same request.
        for (const sku of productSkus) {
          existingSkusInShop.add(sku);
        }

        // Build a list of source products for variants:
        // - The primary (grouped) item.
        // - Any additional variants attached via the `variants` array.
        const variantSourceProducts = [
          product,
          ...(Array.isArray(product?.variants) ? product.variants : []),
        ];
        const hasGroupedVariants = Array.isArray(product?.variants) && product.variants.length > 0;

        // Create/replace Shopify variants for each source product in a single bulk call.
        // The first entry corresponds to the primary item; the rest are its variants.
        const createdVariants = [];
        let createdVariant = null;
        try {
          const variantPayloads = [];

          for (const src of variantSourceProducts) {
            if (!src) continue;

            const variantPrice =
              src?.price_details?.product_price ??
              src?.per_item_price ??
              src?.asking_price ??
              src?.total_price ??
              null;

            variantPayloads.push({
              sku: src?.sku,
              price: variantPrice,
              quantity: src?.track_inventory !== false ? resolveQuantityInStock(src) : undefined,
              trackInventory: src?.track_inventory !== false,
              locationIds: inventoryLocationIds,
              // Only include optionValues when we're actually creating a multi-variant product.
              // For unique items, sending optionValues without defining product options causes:
              // "Option does not exist" and prevents variant creation.
              optionValues: hasGroupedVariants
                ? buildVariantOptionValues(
                  src,
                  Array.isArray(product?.productOptions)
                    ? product.productOptions.map((o) => o && o.name).filter(Boolean)
                    : undefined
                )
                : undefined,
            });
          }

          const variantsCreated = await createOrReplaceVariantFromPayload({
            shopDomain,
            accessToken,
            apiVersion,
            productId: created.id,
            variants: variantPayloads,
            locationIds: inventoryLocationIds,
          });

          if (Array.isArray(variantsCreated) && variantsCreated.length > 0) {
            createdVariants.push(...variantsCreated);
            createdVariant = createdVariants[0];
            resultEntry.createdVariant = createdVariant;
            if (createdVariants.length > 1) {
              resultEntry.additionalVariants = createdVariants.slice(1);
            }
          }
        } catch (variantErr) {
          hasErrors = true;
          resultEntry.variantUpdateError = variantErr.message || 'Unknown variant update error';
        }

        // Fallback: if no variants were (re)created via bulk mutation, but Shopify
        // returned a default standalone variant from productCreate, use it for
        // inventory and shipping profile association. This is especially important
        // for products that don't have any grouped variants (unique items).
        if (!createdVariants.length && created?.variants?.nodes && created.variants.nodes.length) {
          const defaultVariant = created.variants.nodes[0];
          if (defaultVariant) {
            createdVariants.push(defaultVariant);
            createdVariant = createdVariant || defaultVariant;
            if (!resultEntry.createdVariant) {
              resultEntry.createdVariant = defaultVariant;
            }
          }
        }

        // Set inventory for each created variant (matched by SKU), then publish to Online Store.
        if (createdVariants.length && primaryLocationId) {
          const srcBySku = new Map();
          for (const src of variantSourceProducts) {
            const srcSku = src?.sku != null ? String(src.sku).trim() : '';
            if (srcSku) srcBySku.set(srcSku, src);
          }

          const inventoryTargets = [];
          for (const variant of createdVariants) {
            const variantSku = variant?.sku != null ? String(variant.sku).trim() : '';
            const src = (variantSku && srcBySku.get(variantSku)) || product;
            const inventoryItemId = variant?.inventoryItem?.id;
            if (!inventoryItemId) continue;

            inventoryTargets.push({
              sku: variantSku || null,
              inventoryItemId,
              quantity: resolveQuantityInStock(src),
              trackInventory: src?.track_inventory !== false,
            });
          }

          const { results: inventoryResults, errors: inventoryErrors } =
            await applyInventoryToShopifyVariants({
              shopDomain,
              accessToken,
              apiVersion,
              variantSources: inventoryTargets,
              locationIds: inventoryLocationIds,
            });

          if (inventoryResults.length) {
            resultEntry.inventoryAdjustmentGroup = inventoryResults[0]?.result || null;
            if (inventoryResults.length > 1) {
              resultEntry.additionalInventoryAdjustments = inventoryResults.slice(1);
            }
          }
          if (inventoryErrors.length) {
            hasErrors = true;
            resultEntry.inventoryError = inventoryErrors[0]?.error || 'Unknown inventory error';
            if (inventoryErrors.length > 1) {
              resultEntry.additionalInventoryErrors = inventoryErrors.slice(1);
            }
          }
        }

        // Publish AFTER variant + inventory are configured so Online Store sees purchasable stock.
        try {
          const published = await publishProductToPrimaryChannel({
            shopDomain,
            accessToken,
            apiVersion,
            productId: created.id,
          });
          resultEntry.published = published;
        } catch (publishErr) {
          hasErrors = true;
          resultEntry.publishError = publishErr.message || 'Unknown publish error';
        }

        // Keep products on General shipping profile unless explicitly assigned to FinerWorks Shipping.
        if (finerWorksShippingProfileGid && createdVariants.length) {
          const variantGids = createdVariants.map((v) => v && v.id).filter(Boolean);

          if (variantGids.length) {
            try {
              const deliveryProfile = await applyFinerWorksShippingProfileForVariants({
                shopDomain,
                accessToken,
                apiVersion,
                deliveryProfileGid: finerWorksShippingProfileGid,
                variantGids,
                assignToFinerWorksProfile: assignFinerWorksShippingProfile,
              });
              resultEntry.shippingProfileAssignment = {
                deliveryProfileId: deliveryProfile?.id || finerWorksShippingProfileGid,
                variantGids,
                action: assignFinerWorksShippingProfile ? 'associated' : 'dissociated_to_general',
              };
            } catch (shippingErr) {
              hasErrors = true;
              resultEntry.shippingProfileError =
                shippingErr.message || 'Unknown shipping profile assignment error';
            }
          }
        }

        // After successfully creating the product/variant, updating inventory, and attempting
        // update the FinerWorks virtual inventory with the new Shopify IDs.
        try {
          const accountKey =
            req.body?.account_key || req.body?.accountKey || req.body?.accountkey || null;

          // When each product is distinct (no variant grouping): each item has its own
          // shopify_graphql_product_id. When variant logic applied: primary + variants
          // share the same product id (one Shopify product, multiple variants).
          const shopifyProductGid = created?.id || null;
          const shopifyProductNumericId = shopifyProductGid
            ? String(shopifyProductGid).split('/').pop()
            : null;

          // Extract numeric IDs from Shopify GIDs when possible, fallback to the raw GID.
          // We update virtual inventory for EVERY sku (primary + variants, or standalone).
          // IMPORTANT: Shopify may not return created variants in the same order we sent them,
          // so we match created variants back to payload items by SKU (not by index).
          const virtualInventoryItems = [];

          const variantBySku = new Map();
          for (const v of createdVariants) {
            const sku = v?.sku ? String(v.sku) : null;
            if (sku) {
              variantBySku.set(sku, v);
            }
          }

          for (const src of variantSourceProducts) {
            if (!src) continue;
            const srcSku = src?.sku ? String(src.sku) : null;
            if (!srcSku) continue;

            virtualInventoryItems.push({
              sku: srcSku,
              asking_price:
                src?.asking_price ??
                src?.per_item_price ??
                src?.price_details?.product_price ??
                src?.total_price ??
                0,
              name: src?.name || 'Untitled',
              description: src?.description_long || src?.description_short || '',
              quantity_in_stock:
                typeof src?.quantity_in_stock === 'number'
                  ? src.quantity_in_stock
                  : typeof src?.quantity === 'number'
                    ? src.quantity
                    : 0,
              track_inventory: true,
              third_party_integrations: {
                ...(src?.third_party_integrations || {}),
                shopify_graphql_product_id: shopifyProductNumericId || shopifyProductGid || null,
              },
            });
          }

          const finalPayload = {
            virtual_inventory: virtualInventoryItems,
            account_key: accountKey,
          };
          console.log('finalPayload==============', finalPayload);

          // NOTE: The upstream FinerWorks API can behave as if it only processes the first
          // item in `virtual_inventory`. To ensure every SKU is updated, call the endpoint
          // once per SKU using the same payload shape.
          const virtualInventoryUpdates = [];
          const virtualInventoryUpdateErrors = [];

          for (const item of virtualInventoryItems) {
            try {
              const onePayload = {
                virtual_inventory: [item],
                account_key: accountKey,
              };
              const updateResult = await finerworksService.UPDATE_VIRTUAL_INVENTORY(onePayload);
              console.log('updateResult====', updateResult);
              virtualInventoryUpdates.push({
                sku: item?.sku || null,
                result: updateResult,
              });
            } catch (singleErr) {
              hasErrors = true;
              virtualInventoryUpdateErrors.push({
                sku: item?.sku || null,
                error: singleErr.message || 'Unknown virtual inventory update error',
              });
            }
          }

          resultEntry.virtualInventoryUpdates = virtualInventoryUpdates;
          if (virtualInventoryUpdateErrors.length) {
            resultEntry.virtualInventoryUpdateErrors = virtualInventoryUpdateErrors;
          }
          resultEntry.virtualInventoryPayload = finalPayload;
        } catch (fwErr) {
          hasErrors = true;
          resultEntry.virtualInventoryUpdateError =
            fwErr.message || 'Unknown virtual inventory update error';
        }

        results.push(resultEntry);
      } catch (err) {
        hasErrors = true;
        results.push({
          success: false,
          index: i,
          sku: product?.sku || null,
          product_guid: product?.product_guid || null,
          error: err.message || 'Unknown error',
        });
      }
    }

    const statusCode = hasErrors ? (results.some((r) => r.success) ? 207 : 400) : 200;

    return res.status(statusCode).json({
      success: !hasErrors,
      total: products.length,
      succeeded: results.filter((r) => r.success).length,
      failed: results.filter((r) => !r.success).length,
      results,
    });
  } catch (err) {
    const errorJson = JSON.stringify({
      level: 'ERROR',
      platform: 'shopify',
      source: 'shopify_api',
      function: 'syncShopifyProducts',
      shop: req.body?.storeName || req.query?.shop || 'unknown',
      account_key: req.body?.account_key || req.body?.accountKey || 'unknown',
      httpStatus: err?.response?.status || null,
      message: `Shopify product sync failed: ${err?.message || 'Unknown error'}`,
      detail: err?.response?.data?.errors?.[0]?.message || err?.response?.data?.message || null,
      timestamp: new Date().toISOString()
    });
    console.error(errorJson);
    log('syncShopifyProducts error:', errorJson);
    return sendApiError(res, err);
  }
};


// ---------------------------------------------------------------------------------------------
// Carrier services via the GraphQL Admin API (carrierServices / carrierServiceCreate / Update /
// Delete) — replaces the REST carrier_services.json calls that were pinned to the unsupported
// 2024-01 version. Responses keep the REST carrier_service shape the frontend already reads.
// ---------------------------------------------------------------------------------------------
const CARRIER_SERVICE_FIELDS = `
  id
  name
  formattedName
  callbackUrl
  active
  supportsServiceDiscovery
`;

const CARRIER_SERVICES_QUERY = `
  query carrierServices($first: Int!, $after: String) {
    carrierServices(first: $first, after: $after) {
      edges { node { ${CARRIER_SERVICE_FIELDS} } }
      pageInfo { hasNextPage endCursor }
    }
  }
`;

const CARRIER_SERVICE_CREATE_MUTATION = `
  mutation carrierServiceCreate($input: DeliveryCarrierServiceCreateInput!) {
    carrierServiceCreate(input: $input) {
      carrierService { ${CARRIER_SERVICE_FIELDS} }
      userErrors { field message }
    }
  }
`;

const CARRIER_SERVICE_UPDATE_MUTATION = `
  mutation carrierServiceUpdate($input: DeliveryCarrierServiceUpdateInput!) {
    carrierServiceUpdate(input: $input) {
      carrierService { ${CARRIER_SERVICE_FIELDS} }
      userErrors { field message }
    }
  }
`;

const CARRIER_SERVICE_DELETE_MUTATION = `
  mutation carrierServiceDelete($id: ID!) {
    carrierServiceDelete(id: $id) {
      deletedId
      userErrors { field message }
    }
  }
`;

/** GraphQL DeliveryCarrierService -> REST carrier_service shape. */
const toRestCarrierService = (node) =>
  node
    ? {
        id: Number(legacyIdFromGid(node.id)) || legacyIdFromGid(node.id),
        admin_graphql_api_id: node.id,
        name: node.name ?? null,
        formatted_name: node.formattedName ?? null,
        callback_url: node.callbackUrl ?? null,
        active: node.active,
        service_discovery: node.supportsServiceDiscovery,
        carrier_service_type: 'api',
        format: 'json',
      }
    : null;

const fetchAllCarrierServices = async (accessToken, shopDomain) => {
  const nodes = [];
  let after = null;
  for (let page = 0; page < 10; page++) {
    const data = await shopifyGraphql(accessToken, shopDomain, CARRIER_SERVICES_QUERY, { first: 100, after });
    const conn = data.carrierServices || {};
    for (const { node } of conn.edges || []) if (node) nodes.push(node);
    if (!conn.pageInfo?.hasNextPage) break;
    after = conn.pageInfo.endCursor;
  }
  return nodes;
};

/** Accepts the REST-style body ({name, callback_url, service_discovery, active}) or camelCase. */
const toCarrierServiceInput = (cs) => ({
  name: cs?.name != null ? String(cs.name).trim() : null,
  callbackUrl: cs?.callback_url || cs?.callbackUrl || null,
  supportsServiceDiscovery: (cs?.service_discovery ?? cs?.supportsServiceDiscovery ?? true) !== false,
  active: (cs?.active ?? true) !== false,
});

/**
 * Create a Shopify Carrier Service for real-time shipping rates.
 *
 * Expects payload:
 * {
 *   "storeName": "shop-name.myshopify.com",   // or "shop-name"
 *   "access_token": "shpat_...",
 *   "carrier_service": {
 *     "name": "My Custom Carrier",
 *     "callback_url": "https://yourapp.com/shopify/carrier-rates",
 *     "service_discovery": true,
 *     "active": true,
 *     "format": "json" // optional, defaults to json
 *   }
 * }
 */
const createShopifyCarrierService = async (req, res) => {
  try {
    logIncomingRequest(log, {
      method: req.method,
      path: req.originalUrl || req.url,
      functionName: 'createShopifyCarrierService',
      accountKey: req.body?.account_key || req.query?.account_key,
      body: req.body,
      query: req.query,
    });
    let accessToken = req.body?.access_token || req.headers['x-shopify-access-token'];
    const authHeader = req.headers?.authorization || req.headers?.Authorization;

    if (!accessToken && authHeader && authHeader.startsWith('Bearer ')) {
      accessToken = authHeader.slice(7).trim();
    }

    const storeName =
      req.body?.storeName ||
      req.body?.shop ||
      req.body?.store ||
      req.query?.storeName ||
      req.query?.shop;

    const carrierService = req.body?.carrier_service || req.body?.carrierService || null;

    if (!accessToken || !storeName || !carrierService) {
      log('createShopifyCarrierService rejected: missing accessToken/storeName/carrier_service');
      return sendApiError(res, 400, "Missing required parameters: accessToken, storeName, carrier_service");
    }

    const shopDomain = normalizeShopDomain(storeName);
    if (!shopDomain || !shopDomain.match(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/)) {
      log('createShopifyCarrierService rejected: invalid storeName %s', storeName);
      return sendApiError(res, 400, "Invalid storeName. Expected shopname or shopname.myshopify.com");
    }

    const input = toCarrierServiceInput(carrierService);
    if (!input.name || !input.callbackUrl) {
      return sendApiError(res, 400, "carrier_service.name and carrier_service.callback_url are required");
    }

    // Idempotent: a carrier with this name already on the shop is updated instead of failing
    // the create (Shopify rejects duplicate names).
    const existing = (await fetchAllCarrierServices(accessToken, shopDomain)).find(
      (n) => String(n?.name || '').trim().toLowerCase() === input.name.toLowerCase()
    );
    let action;
    let node;
    if (existing) {
      const data = await shopifyGraphql(
        accessToken,
        shopDomain,
        CARRIER_SERVICE_UPDATE_MUTATION,
        { input: { id: existing.id, ...input } },
        { payloadKey: 'carrierServiceUpdate' }
      );
      action = 'updated';
      node = data.carrierServiceUpdate.carrierService;
    } else {
      const data = await shopifyGraphql(
        accessToken,
        shopDomain,
        CARRIER_SERVICE_CREATE_MUTATION,
        { input },
        { payloadKey: 'carrierServiceCreate' }
      );
      action = 'created';
      node = data.carrierServiceCreate.carrierService;
    }
    const restCarrierService = toRestCarrierService(node);

    const successLog = JSON.stringify({
      level: 'INFO',
      platform: 'shopify',
      method: req.method,
      api: req.originalUrl || req.url,
      function: 'createShopifyCarrierService',
      operation: `Shopify carrier service ${action} successfully`,
      shop: shopDomain,
      result: { carrierServiceId: restCarrierService?.id || null, action },
      timestamp: new Date().toISOString(),
    });
    console.log(successLog);
    log('Success in createShopifyCarrierService: %s', successLog);

    return res.status(200).json({
      success: true,
      action,
      carrier_service: restCarrierService,
      shopDomain,
      // Echo the input we sent to Shopify so callers can inspect it.
      requestPayload: { input },
      raw: { carrierService: node },
    });
  } catch (err) {
    const errorJson = JSON.stringify({
      level: 'ERROR',
      platform: 'shopify',
      source: 'shopify_api',
      function: 'createShopifyCarrierService',
      shop: req.body?.storeName || req.query?.shop || 'unknown',
      httpStatus: err?.response?.status || null,
      message: `Failed to create Shopify carrier service: ${err?.message || 'Unknown error'}`,
      detail: err?.response?.data?.errors?.[0] || err?.response?.data?.message || null,
      timestamp: new Date().toISOString()
    });
    console.error(errorJson);
    log('Formatted error in createShopifyCarrierService: %s', errorJson);
    return sendApiError(res, err);
  }
};

/**
 * List all Shopify carrier services for a store.
 *
 * Accepts:
 * - storeName / shop / store (body or query)
 * - access_token (body, header `x-shopify-access-token`, or Bearer)
 */
const listShopifyCarrierServices = async (req, res) => {
  try {
    logIncomingRequest(log, {
      method: req.method,
      path: req.originalUrl || req.url,
      functionName: 'listShopifyCarrierServices',
      accountKey: req.body?.account_key || req.query?.account_key,
      body: req.body,
      query: req.query,
    });
    let accessToken =
      req.body?.access_token || req.query?.access_token || req.headers['x-shopify-access-token'];
    const authHeader = req.headers?.authorization || req.headers?.Authorization;

    if (!accessToken && authHeader && authHeader.startsWith('Bearer ')) {
      accessToken = authHeader.slice(7).trim();
    }

    const storeName =
      req.body?.storeName ||
      req.body?.shop ||
      req.body?.store ||
      req.query?.storeName ||
      req.query?.shop;

    if (!accessToken || !storeName) {
      log('listShopifyCarrierServices rejected: missing accessToken/storeName');
      return sendApiError(res, 400, "Missing required parameters: accessToken, storeName");
    }

    const shopDomain = normalizeShopDomain(storeName);
    if (!shopDomain || !shopDomain.match(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/)) {
      log('listShopifyCarrierServices rejected: invalid storeName %s', storeName);
      return sendApiError(res, 400, "Invalid storeName. Expected shopname or shopname.myshopify.com");
    }

    const nodes = await fetchAllCarrierServices(accessToken, shopDomain);
    const carrierServices = nodes.map(toRestCarrierService);
    log('Success in listShopifyCarrierServices: shop=%s count=%d', shopDomain, carrierServices.length);

    return res.status(200).json({
      success: true,
      shopDomain,
      carrier_services: carrierServices,
      raw: { carrierServices: nodes },
    });
  } catch (err) {
    const errorJson = JSON.stringify({
      level: 'ERROR',
      platform: 'shopify',
      source: 'shopify_api',
      function: 'listShopifyCarrierServices',
      shop: req.body?.storeName || req.query?.shop || 'unknown',
      httpStatus: err?.response?.status || null,
      message: `Failed to list Shopify carrier services: ${err?.message || 'Unknown error'}`,
      detail: err?.response?.data?.message || null,
      timestamp: new Date().toISOString()
    });
    console.error(errorJson);
    log('Formatted error in listShopifyCarrierServices: %s', errorJson);
    return sendApiError(res, err);
  }
};

/**
 * Delete a Shopify carrier service by ID.
 *
 * Accepts:
 * - storeName / shop / store (body or query)
 * - access_token (body, header `x-shopify-access-token`, or Bearer)
 * - carrier_service_id / id (body or query)
 */
const deleteShopifyCarrierService = async (req, res) => {
  try {
    logIncomingRequest(log, {
      method: req.method,
      path: req.originalUrl || req.url,
      functionName: 'deleteShopifyCarrierService',
      accountKey: req.body?.account_key || req.query?.account_key,
      body: req.body,
      query: req.query,
    });
    let accessToken = req.body?.access_token || req.headers['x-shopify-access-token'];
    const authHeader = req.headers?.authorization || req.headers?.Authorization;

    if (!accessToken && authHeader && authHeader.startsWith('Bearer ')) {
      accessToken = authHeader.slice(7).trim();
    }

    const storeName =
      req.body?.storeName ||
      req.body?.shop ||
      req.body?.store ||
      req.query?.storeName ||
      req.query?.shop;

    const carrierServiceId =
      req.body?.carrier_service_id ||
      req.body?.id ||
      req.query?.carrier_service_id ||
      req.query?.id;

    if (!accessToken || !storeName || !carrierServiceId) {
      log('deleteShopifyCarrierService rejected: missing accessToken/storeName/carrier_service_id');
      return sendApiError(res, 400, "Missing required parameters: accessToken, storeName, carrier_service_id");
    }

    const shopDomain = normalizeShopDomain(storeName);
    if (!shopDomain || !shopDomain.match(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/)) {
      log('deleteShopifyCarrierService rejected: invalid storeName %s', storeName);
      return sendApiError(res, 400, "Invalid storeName. Expected shopname or shopname.myshopify.com");
    }

    await shopifyGraphql(
      accessToken,
      shopDomain,
      CARRIER_SERVICE_DELETE_MUTATION,
      { id: toGid('DeliveryCarrierService', carrierServiceId) },
      { payloadKey: 'carrierServiceDelete' }
    );
    log('Success in deleteShopifyCarrierService: shop=%s carrier_service_id=%s', shopDomain, carrierServiceId);

    return res.status(200).json({
      success: true,
      shopDomain,
      carrier_service_id: carrierServiceId,
      message: 'Carrier service deleted successfully',
    });
  } catch (err) {
    const errorJson = JSON.stringify({
      level: 'ERROR',
      platform: 'shopify',
      source: 'shopify_api',
      function: 'deleteShopifyCarrierService',
      shop: req.body?.storeName || req.query?.shop || 'unknown',
      httpStatus: err?.response?.status || null,
      message: `Failed to delete Shopify carrier service: ${err?.message || 'Unknown error'}`,
      detail: err?.response?.data?.message || null,
      timestamp: new Date().toISOString()
    });
    console.error(errorJson);
    log('Formatted error in deleteShopifyCarrierService: %s', errorJson);
    return sendApiError(res, err);
  }
};

/**
 * Shopify Carrier Service callback endpoint.
 *
 * This is the callback URL Shopify calls to retrieve live shipping rates.
 * It converts the Shopify request into a FinerWorks SHIPPING_OPTIONS_MULTIPLE
 * request and returns rates in Shopify's expected format.
 *
 * Expected incoming Shopify payload (simplified):
 * {
 *   "rate": {
 *     "origin": { ... },
 *     "destination": { ... },
 *     "items": [ ... ],
 *     "currency": "USD",
 *     "locale": "en"
 *   }
 * }
 *
 * Additionally, we support:
 * - account_key in query or body so we can call FinerWorks.
 */
// const shopifyCarrierServiceCallback = async (req, res) => {
//   try {
//     const rate = req.body?.rate;

//     if (!rate) {
//       return res.status(400).json({
//         error: 'Missing required rate object in request body'
//       });
//     }

//     // const accountKey = req.query?.account_key || req.body?.account_key || null;
//     // if (!accountKey) {
//     //   return res.status(400).json({
//     //     error: 'Missing required parameter: account_key'
//     //   });
//     // }

//     const currency = rate.currency || 'USD';

//     // Build FinerWorks SHIPPING_OPTIONS_MULTIPLE payload in the expected structure
//     const orderPo =
//       rate.id ||
//       rate.reference ||
//       `PO_${Date.now()}`;

//     const dest = rate.destination || {};

//     // Derive first/last name from destination name if possible
//     let firstName = null;
//     let lastName = null;
//     if (typeof dest.name === 'string' && dest.name.trim().length > 0) {
//       const parts = dest.name.trim().split(/\s+/);
//       firstName = parts[0];
//       lastName = parts.slice(1).join(' ') || null;
//     }

//     const recipient = {
//       first_name: firstName,
//       last_name: lastName,
//       company_name: dest.company || dest.company_name || null,
//       address_1: dest.address1 || dest.address_1 || null,
//       address_2: dest.address2 || dest.address_2 || null,
//       address_3: dest.address3 || dest.address_3 || null,
//       city: dest.city || null,
//       state_code: (dest.province_code || dest.province || '').toString().slice(0, 2).toUpperCase() || null,
//       province: '',
//       zip_postal_code: (dest.zip || dest.postal_code || '').toString() || null,
//       country_code: (dest.country_code || dest.country || '').toString().toLowerCase() || null,
//       phone: dest.phone || null,
//       email: dest.email || null,
//       address_order_po: orderPo
//     };

//     const items = Array.isArray(rate.items) ? rate.items : [];
//     const orderItems = items.map((item) => {
//       const title = item.name || item.title || null;
//       const sku = item.sku || item.variant_id || null;
//       return {
//         // product_order_po: orderPo,
//         product_qty: item.quantity || 1,
//         product_sku: sku,
//         product_image: {
//           product_url_file: "https://via.placeholder.com/150",
//           product_url_thumbnail: "https://via.placeholder.com/150"
//         },
//         product_title: title,
//         template: null,
//         product_guid: "1c9f4263-035a-437e-9975-ba81b18f5d94",
//         custom_data_1: null,
//         custom_data_2: null,
//         custom_data_3: null
//       };
//     });

//     const orderPayload = {
//       order_po: orderPo,
//       order_key: null,
//       recipient,
//       order_items: orderItems,
//       // Default shipping code; adjust if you need a different FinerWorks method
//       shipping_code: 'SD',
//       ship_by_date: null,
//       customs_tax_info: null,
//       gift_message: null,
//       test_mode: false,
//       webhook_order_status_url: null,
//       document_url: null,
//       acct_number_ups: null,
//       acct_number_fedex: null,
//       custom_data_1: null,
//       custom_data_2: null,
//       custom_data_3: null,
//       source: null
//     };

//     const fwPayload = {
//       orders: [orderPayload],
//       account_key: "04129d94-10b5-4d85-b584-584d936c8e73"
//     };
//     // console.log("fwPayload======>>>>>", fwPayload);
//     return res.status(200).json( fwPayload );

//     const fwResponse = await finerworksService.SHIPPING_OPTIONS_MULTIPLE(
//       fwPayload
//     );

//     const firstOrder =
//       fwResponse?.orders && Array.isArray(fwResponse.orders)
//         ? fwResponse.orders[0]
//         : null;

//     // FinerWorks returns shipping options under `options` for each order.
//     const shippingOptions = firstOrder?.options || [];

//     const rates = Array.isArray(shippingOptions)
//       ? shippingOptions.map((opt) => {
//           const methodName = opt.shipping_method || opt.name || 'Shipping';
//           const code =
//             opt.shipping_code ||
//             opt.shipping_class_code ||
//             opt.id ||
//             methodName.toLowerCase().replace(/\s+/g, '_');

//           // `rate` is the shipping charge in major currency units (e.g., dollars)
//           const price = opt.rate || 0;
//           // const totalPriceMinor = Math.round(Number(price));
//                     const totalPriceMinor = price

//           const description =
//             opt.transit_time && opt.carrier
//               ? `${opt.shipping_method} - ${opt.carrier} (${opt.transit_time})`
//               : opt.shipping_method || methodName;

//           return {
//             service_name: methodName,
//             service_code: String(code),
//             total_price: String(
//               Number.isFinite(totalPriceMinor) ? totalPriceMinor : 0
//             ),
//             currency,
//             description
//           };
//         })
//       : [];

//     // Final response to Shopify / frontend
//     return res.status(200).json({ rates });
//   } catch (err) {
//     console.error('Error in Shopify carrier service callback:', err);
//     return res.status(500).json({
//       error: 'Internal Server Error'
//     });
//   }
// };

const shopifyCarrierServiceCallback = async (req, res) => {
  try {
    log('shopifyCarrierServiceCallback hit');
    log('carrier-service/callback raw body=%s', JSON.stringify(req.body || {}));

    const rate = req.body?.rate;

    if (!rate) {
      return res.status(400).json({
        error: 'Missing required rate object in request body',
      });
    }

    // Resolve the account for the shop that is asking for rates. Shopify identifies it in the
    // X-Shopify-Shop-Domain header; the shop-less lookup is only a fallback when the header is
    // missing (it returns one fixed account, so with several shops it would price checkout
    // against the wrong account).
    const shopDomain = normalizeShopDomain(
      String(req.headers['x-shopify-shop-domain'] || req.query?.shop || '').trim()
    );
    let accountKey = null;
    try {
      let accountInfo = null;
      if (shopDomain) {
        accountInfo = await fetchAccountInfoByShopDomain(shopDomain);
      } else {
        console.warn(JSON.stringify({
          level: 'WARN',
          platform: 'shopify',
          function: 'shopifyCarrierServiceCallback',
          message: 'No X-Shopify-Shop-Domain header on carrier rate request; using shop-less account lookup',
          timestamp: new Date().toISOString(),
        }));
        accountInfo = await fetchAccountInfoByShop();
      }
      log('carrier-service/callback shop=%s account-info success=%s', shopDomain || 'none', accountInfo?.success);
      if (accountInfo?.success === true && accountInfo?.account_key) {
        accountKey = String(accountInfo.account_key);
      }
    } catch (err) {
      log('carrier-service/callback account-info fetch failed: %s', err?.message);
    }
    if (!accountKey) {
      return res.status(401).json({
        error: 'Could not resolve account_key from account-info service',
      });
    }

    const currency = rate.currency || 'USD';

    // Build FinerWorks SHIPPING_OPTIONS_MULTIPLE payload in the expected structure
    const orderPo = rate.id || rate.reference || `PO_${Date.now()}`;

    const dest = rate.destination || {};

    // Derive first/last name from destination name if possible
    let firstName = null;
    let lastName = null;
    if (typeof dest.name === 'string' && dest.name.trim().length > 0) {
      const parts = dest.name.trim().split(/\s+/);
      firstName = parts[0];
      lastName = parts.slice(1).join(' ') || null;
    }

    const recipient = {
      first_name: firstName,
      last_name: lastName,
      company_name: dest.company || dest.company_name || null,
      address_1: dest.address1 || dest.address_1 || null,
      address_2: dest.address2 || dest.address_2 || null,
      address_3: dest.address3 || dest.address_3 || null,
      city: dest.city || null,
      state_code:
        (dest.province_code || dest.province || '').toString().slice(0, 2).toUpperCase() || null,
      province: '',
      zip_postal_code: (dest.zip || dest.postal_code || '').toString() || null,
      country_code: (dest.country_code || dest.country || '').toString().toLowerCase() || null,
      phone: dest.phone || null,
      email: dest.email || null,
      address_order_po: orderPo,
    };

    const items = Array.isArray(rate.items) ? rate.items : [];
    log('carrier-service/callback items count=%s', items.length);
    const orderItemsPromises = items.map(async (item) => {
      try {
        const title = item.name || item.title || null;
        const sku = item.sku || item.variant_id || null;
        const virtualInventoryPayload = {
          sku_filter: [sku],
          account_key: accountKey,
        };
        const virtualInventoryResponse =
          await finerworksService.LIST_VIRTUAL_INVENTORY(virtualInventoryPayload);
        log(
          'carrier-service/callback LIST_VIRTUAL_INVENTORY sku=%s products=%s',
          sku,
          Array.isArray(virtualInventoryResponse?.products)
            ? virtualInventoryResponse.products.length
            : 0
        );

        // Extract product_guid from API response
        const productGuid =
          virtualInventoryResponse?.products?.[0]?.product_guid ||
          '1c9f4263-035a-437e-9975-ba81b18f5d94';

        // Only return the item if API call succeeded
        return {
          // product_order_po: orderPo,
          product_qty: item.quantity || 1,
          product_sku: sku,
          product_image: {
            product_url_file: 'https://via.placeholder.com/150',
            product_url_thumbnail: 'https://via.placeholder.com/150',
          },
          product_title: title,
          template: null,
          product_guid: productGuid,
          custom_data_1: null,
          custom_data_2: null,
          custom_data_3: null,
        };
      } catch (error) {
        // If API call fails, log error and return null to skip this item
        log(
          'carrier-service/callback LIST_VIRTUAL_INVENTORY failed sku=%s message=%s',
          item.sku || item.variant_id,
          error?.message
        );
        return null;
      }
    });

    // Wait for all promises and filter out null values (failed API calls)
    const orderItems = (await Promise.all(orderItemsPromises)).filter((item) => item !== null);
    log('carrier-service/callback built order_items count=%s', orderItems.length);

    // Call LIST_VIRTUAL_INVENTORY API

    const orderPayload = {
      order_po: orderPo,
      order_key: null,
      recipient,
      order_items: orderItems,
      // Default shipping code; adjust if you need a different FinerWorks method
      shipping_code: 'SD',
      ship_by_date: null,
      customs_tax_info: null,
      gift_message: null,
      test_mode: false,
      webhook_order_status_url: null,
      document_url: null,
      acct_number_ups: null,
      acct_number_fedex: null,
      custom_data_1: null,
      custom_data_2: null,
      custom_data_3: null,
      source: null,
    };

    const fwPayload = {
      orders: [orderPayload],
      account_key: accountKey,
    };
    // console.log("fwPayload======>>>>>", fwPayload);
    // return res.status(200).json( fwPayload );

    const fwResponse = await finerworksService.SHIPPING_OPTIONS_MULTIPLE(fwPayload);
    console.log('fwResponse=====>>>>>>', fwResponse);

    const firstOrder =
      fwResponse?.orders && Array.isArray(fwResponse.orders) ? fwResponse.orders[0] : null;

    // FinerWorks returns shipping options under `options` for each order.
    const shippingOptions = firstOrder?.options || [];

    const shopFromReq = req.query?.shop || req.headers['x-shopify-shop-domain'] || req.body?.shop;
    const markupPercent = await getShopShippingMarkupPercent(shopFromReq);
    console.log('markupPercent=-=======', markupPercent);
    const markupMultiplier =
      Number.isFinite(markupPercent) && markupPercent > 0 ? 1 + markupPercent / 100 : 1;

    const rates = Array.isArray(shippingOptions)
      ? shippingOptions.map((opt) => {
        const methodName = opt.shipping_method || opt.name || 'Shipping';
        const code =
          opt.shipping_code ||
          opt.shipping_class_code ||
          opt.id ||
          methodName.toLowerCase().replace(/\s+/g, '_');

        // `rate` is the shipping charge in major currency units (e.g., dollars)
        const price = opt.rate || 0;
        const basePriceMinor = Number(price);
        const totalPriceMinor = Number.isFinite(basePriceMinor)
          ? basePriceMinor * markupMultiplier
          : 0;

        const description =
          opt.transit_time && opt.carrier
            ? `${opt.shipping_method} - ${opt.carrier} (${opt.transit_time})`
            : opt.shipping_method || methodName;

        return {
          service_name: methodName,
          service_code: String(code),
          total_price: String(Number.isFinite(totalPriceMinor) ? totalPriceMinor * 100 : 0),
          currency,
          description,
        };
      })
      : [];

    // Final response to Shopify / frontend
    return res.status(200).json({ rates });
  } catch (err) {
    const isShopifyError = err?.response?.config?.url?.includes('myshopify.com') || err?.config?.url?.includes('myshopify.com');
    const isFinerworksError = err?.response?.config?.url?.includes('finerworks.com') || err?.config?.url?.includes('finerworks.com');
    console.error(JSON.stringify({
      level: 'ERROR',
      platform: 'shopify',
      source: isShopifyError ? 'shopify_api' : (isFinerworksError ? 'finerworks_api' : 'lambda'),
      function: 'shopifyCarrierServiceCallback',
      shop: req.query?.shop || req.headers['x-shopify-shop-domain'] || 'unknown',
      httpStatus: err?.response?.status || null,
      message: `Shopify carrier service callback failed: ${err?.message || 'Unknown error'}`,
      detail: err?.response?.data?.message || null,
      timestamp: new Date().toISOString()
    }));
    return res.status(500).json({
      error: 'Internal Server Error',
    });
  }
};

// Register a Shopify webhook via GraphQL Admin API.
// Expects payload:
// {
//   "storeName": "shop.myshopify.com",
//   "access_token": "shpat_...",
//   "webhook": {
//     "topic": "products/delete",
//     "address": "https://yourdomain.com/webhooks/product-delete",
//     "format": "json"
//   }
// }
const WEBHOOK_SUBSCRIPTION_CREATE_MUTATION = `
  mutation webhookSubscriptionCreate($topic: WebhookSubscriptionTopic!, $webhookSubscription: WebhookSubscriptionInput!) {
    webhookSubscriptionCreate(topic: $topic, webhookSubscription: $webhookSubscription) {
      webhookSubscription {
        id
        topic
        format
        uri
      }
      userErrors {
        field
        message
      }
    }
  }
`;

// Map REST-style topics (e.g. "products/delete", "orders/create") to GraphQL enum topics
const mapWebhookTopicToGraphql = (topic) => {
  const t = String(topic || '').trim();
  if (!t) return null;

  const lower = t.toLowerCase();
  if (lower === 'products/delete' || lower === 'products_delete' || lower === 'product/delete') {
    return 'PRODUCTS_DELETE';
  }
  if (lower === 'orders/create' || lower === 'orders_create' || lower === 'order/create') {
    return 'ORDERS_CREATE';
  }

  // If caller already passed an enum-like topic, accept it.
  if (/^[A-Z0-9_]+$/.test(t)) return t;

  return null;
};

const registerShopifyWebhook = async (req, res) => {
  try {
    logIncomingRequest(log, {
      method: req.method,
      path: req.originalUrl || req.url,
      functionName: 'registerShopifyWebhook',
      accountKey: req.body?.account_key || req.query?.account_key,
      body: req.body,
      query: req.query,
    });
    let accessToken = req.body?.access_token || req.headers['x-shopify-access-token'];
    const authHeader = req.headers?.authorization || req.headers?.Authorization;

    if (!accessToken && authHeader && authHeader.startsWith('Bearer ')) {
      accessToken = authHeader.slice(7).trim();
    }

    const storeName =
      req.body?.storeName ||
      req.body?.shop ||
      req.body?.store ||
      req.query?.storeName ||
      req.query?.shop;

    const webhook = req.body?.webhook || null;
    const apiVersion = process.env.SHOPIFY_API_VERSION || '2025-10';

    if (!accessToken || !storeName) {
      log('registerShopifyWebhook rejected: missing access_token/storeName');
      return sendApiError(res, 400, "Missing required parameters: access_token and storeName");
    }

    if (!webhook || typeof webhook !== 'object') {
      log('registerShopifyWebhook rejected: missing webhook object');
      return sendApiError(res, 400, "Missing required object: webhook");
    }

    const topic = webhook.topic ? String(webhook.topic) : null;
    const address = webhook.address ? String(webhook.address) : null;

    if (!topic || !address) {
      log('registerShopifyWebhook rejected: missing webhook.topic/address');
      return sendApiError(res, 400, "webhook.topic and webhook.address are required");
    }

    if (!address.toLowerCase().startsWith('https://')) {
      log('registerShopifyWebhook rejected: webhook.address not https');
      return sendApiError(res, 400, "webhook.address must be an https URL");
    }

    const shopDomain = normalizeShopDomain(storeName);
    if (!shopDomain || !shopDomain.match(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/)) {
      log('registerShopifyWebhook rejected: invalid storeName %s', storeName);
      return sendApiError(res, 400, "Invalid storeName. Expected shopname or shopname.myshopify.com");
    }

    const gqlTopic = mapWebhookTopicToGraphql(topic);
    if (!gqlTopic) {
      log('registerShopifyWebhook rejected: unsupported topic %s', topic);
      return sendApiError(res, 400, "Unsupported webhook.topic for GraphQL. Use \"products/delete\" or an enum like \"PRODUCTS_DELETE\".");
    }

    // GraphQL endpoint
    const endpoint = `https://${shopDomain}/admin/api/${apiVersion}/graphql.json`;
    const headers = {
      'X-Shopify-Access-Token': accessToken,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };

    const resp = await axios.post(
      endpoint,
      {
        query: WEBHOOK_SUBSCRIPTION_CREATE_MUTATION,
        variables: {
          topic: gqlTopic,
          webhookSubscription: {
            uri: address,
          },
        },
      },
      { headers }
    );

    if (resp.data.errors) {
      const message = Array.isArray(resp.data.errors)
        ? resp.data.errors.map((e) => e.message).join('; ')
        : 'Unknown GraphQL error';
      const error = new Error(message);
      error.status = 502;
      throw error;
    }

    const payload = resp.data?.data?.webhookSubscriptionCreate;
    if (!payload) {
      const error = new Error('Invalid Shopify response for webhookSubscriptionCreate');
      error.status = 502;
      throw error;
    }

    if (Array.isArray(payload.userErrors) && payload.userErrors.length > 0) {
      const message = payload.userErrors
        .map((e) => `${e.field ? e.field.join('.') : 'error'}: ${e.message}`)
        .join('; ');
      const error = new Error(message);
      error.status = 400;
      throw error;
    }

    log('Success in registerShopifyWebhook: shop=%s topic=%s webhookId=%s', shopDomain, topic, payload.webhookSubscription?.id || null);
    return res.status(200).json({
      success: true,
      shopDomain,
      webhookSubscription: payload.webhookSubscription || null,
    });
  } catch (err) {
    const errorJson = JSON.stringify({
      level: 'ERROR',
      platform: 'shopify',
      source: 'shopify_api',
      function: 'registerShopifyWebhook',
      shop: req.body?.storeName || req.query?.shop || 'unknown',
      httpStatus: err?.response?.status || null,
      message: `Failed to register Shopify webhook: ${err?.message || 'Unknown error'}`,
      detail: err?.response?.data?.errors?.[0]?.message || err?.response?.data?.message || null,
      timestamp: new Date().toISOString()
    });
    console.error(errorJson);
    log('Formatted error in registerShopifyWebhook: %s', errorJson);
    return sendApiError(res, err);
  }
};

/**
 * Register a Shopify webhook for order creation (orders/create) via GraphQL Admin API.
 * Expects: storeName/shop, access_token (body/header/Bearer), and optional webhook address.
 * If address not provided, uses env SHOPIFY_ORDER_CREATE_WEBHOOK_URL.
 */
const registerShopifyOrderCreateWebhook = async (req, res) => {
  try {
    logIncomingRequest(log, {
      method: req.method,
      path: req.originalUrl || req.url,
      functionName: 'registerShopifyOrderCreateWebhook',
      accountKey: req.body?.account_key || req.query?.account_key,
      body: req.body,
      query: req.query,
    });
    let accessToken = req.body?.access_token || req.headers['x-shopify-access-token'];
    const authHeader = req.headers?.authorization || req.headers?.Authorization;
    if (!accessToken && authHeader && authHeader.startsWith('Bearer ')) {
      accessToken = authHeader.slice(7).trim();
    }

    const storeName =
      req.body?.storeName ||
      req.body?.shop ||
      req.body?.store ||
      req.query?.storeName ||
      req.query?.shop;

    const address =
      req.body?.address ||
      req.body?.webhook_address ||
      req.body?.webhook?.address ||
      process.env.SHOPIFY_ORDER_CREATE_WEBHOOK_URL;

    const apiVersion = process.env.SHOPIFY_API_VERSION || '2025-10';

    if (!accessToken || !storeName) {
      log('registerShopifyOrderCreateWebhook rejected: missing access_token/storeName');
      return sendApiError(res, 400, "Missing required parameters: access_token and storeName (or shop)");
    }

    if (
      !address ||
      typeof address !== 'string' ||
      !address.trim().toLowerCase().startsWith('https://')
    ) {
      log('registerShopifyOrderCreateWebhook rejected: missing/invalid webhook address');
      return sendApiError(res, 400, "Missing or invalid webhook address. Provide body.address or set SHOPIFY_ORDER_CREATE_WEBHOOK_URL (must be https).");
    }

    const shopDomain = normalizeShopDomain(storeName);
    if (!shopDomain || !shopDomain.match(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/)) {
      log('registerShopifyOrderCreateWebhook rejected: invalid storeName %s', storeName);
      return sendApiError(res, 400, "Invalid storeName. Expected shopname or shopname.myshopify.com");
    }

    const endpoint = `https://${shopDomain}/admin/api/${apiVersion}/graphql.json`;
    const headers = {
      'X-Shopify-Access-Token': accessToken,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };

    const resp = await axios.post(
      endpoint,
      {
        query: WEBHOOK_SUBSCRIPTION_CREATE_MUTATION,
        variables: {
          topic: 'ORDERS_CREATE',
          webhookSubscription: {
            uri: address.trim(),
          },
        },
      },
      { headers }
    );

    if (resp.data.errors) {
      const message = Array.isArray(resp.data.errors)
        ? resp.data.errors.map((e) => e.message).join('; ')
        : 'Unknown GraphQL error';
      log('registerShopifyOrderCreateWebhook: Shopify GraphQL error for shop=%s: %s', shopDomain, message);
      return sendApiError(res, 502, message);
    }

    const payload = resp.data?.data?.webhookSubscriptionCreate;
    if (!payload) {
      log('registerShopifyOrderCreateWebhook: invalid Shopify response for shop=%s', shopDomain);
      return sendApiError(res, 502, "Invalid Shopify response for webhookSubscriptionCreate");
    }

    if (Array.isArray(payload.userErrors) && payload.userErrors.length > 0) {
      const message = payload.userErrors
        .map((e) => `${e.field ? e.field.join('.') : 'error'}: ${e.message}`)
        .join('; ');
      log('registerShopifyOrderCreateWebhook rejected by Shopify for shop=%s: %s', shopDomain, message);
      return sendApiError(res, 400, message, { errors: payload.userErrors });
    }

    log('Success in registerShopifyOrderCreateWebhook: shop=%s webhookId=%s', shopDomain, payload.webhookSubscription?.id || null);
    return res.status(200).json({
      success: true,
      topic: 'orders/create',
      shopDomain,
      webhookSubscription: payload.webhookSubscription || null,
    });
  } catch (err) {
    const errorJson = JSON.stringify({
      level: 'ERROR',
      platform: 'shopify',
      source: 'shopify_api',
      function: 'registerShopifyOrderCreateWebhook',
      shop: req.body?.storeName || req.query?.shop || 'unknown',
      httpStatus: err?.response?.status || null,
      message: `Failed to register Shopify orders/create webhook: ${err?.message || 'Unknown error'}`,
      detail: err?.response?.data?.errors?.[0]?.message || err?.response?.data?.message || null,
      timestamp: new Date().toISOString()
    });
    console.error(errorJson);
    log('Formatted error in registerShopifyOrderCreateWebhook: %s', errorJson);
    return sendApiError(res, err);
  }
};

// List Shopify webhooks via the GraphQL Admin API.
// Expects:
// - storeName/shop
// - access_token (body/header/bearer)
const listShopifyWebhooks = async (req, res) => {
  try {
    logIncomingRequest(log, {
      method: req.method,
      path: req.originalUrl || req.url,
      functionName: 'listShopifyWebhooks',
      accountKey: req.body?.account_key || req.query?.account_key,
      body: req.body,
      query: req.query,
    });
    let accessToken = req.body?.access_token || req.headers['x-shopify-access-token'];
    const authHeader = req.headers?.authorization || req.headers?.Authorization;

    if (!accessToken && authHeader && authHeader.startsWith('Bearer ')) {
      accessToken = authHeader.slice(7).trim();
    }

    const storeName =
      req.body?.storeName ||
      req.body?.shop ||
      req.body?.store ||
      req.query?.storeName ||
      req.query?.shop;

    if (!accessToken || !storeName) {
      log('listShopifyWebhooks rejected: missing access_token/storeName');
      return sendApiError(res, 400, "Missing required parameters: access_token and storeName");
    }

    const shopDomain = normalizeShopDomain(storeName);
    if (!shopDomain || !shopDomain.match(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/)) {
      log('listShopifyWebhooks rejected: invalid storeName %s', storeName);
      return sendApiError(res, 400, "Invalid storeName. Expected shopname or shopname.myshopify.com");
    }

    // GraphQL webhookSubscriptions (REST webhooks.json is legacy); returned in the REST shape.
    const { webhooks } = await listShopifyWebhookSubscriptions(accessToken, shopDomain);
    log('Success in listShopifyWebhooks: shop=%s count=%d', shopDomain, webhooks.length);

    return res.status(200).json({
      success: true,
      shopDomain,
      webhooks,
    });
  } catch (err) {
    const errorJson = JSON.stringify({
      level: 'ERROR',
      platform: 'shopify',
      source: 'shopify_api',
      function: 'listShopifyWebhooks',
      shop: req.body?.storeName || req.query?.shop || 'unknown',
      httpStatus: err?.response?.status || null,
      message: `Failed to list Shopify webhooks: ${err?.message || 'Unknown error'}`,
      detail: err?.response?.data?.message || null,
      timestamp: new Date().toISOString()
    });
    console.error(errorJson);
    log('Formatted error in listShopifyWebhooks: %s', errorJson);
    return sendApiError(res, err);
  }
};

// Delete a Shopify webhook by id via the GraphQL Admin API.
// Expects:
// - storeName/shop
// - access_token (body/header/bearer)
// - webhook_id/id (body/query)
const deleteShopifyWebhookById = async (req, res) => {
  try {
    logIncomingRequest(log, {
      method: req.method,
      path: req.originalUrl || req.url,
      functionName: 'deleteShopifyWebhookById',
      accountKey: req.body?.account_key || req.query?.account_key,
      body: req.body,
      query: req.query,
    });
    let accessToken = req.body?.access_token || req.headers['x-shopify-access-token'];
    const authHeader = req.headers?.authorization || req.headers?.Authorization;

    if (!accessToken && authHeader && authHeader.startsWith('Bearer ')) {
      accessToken = authHeader.slice(7).trim();
    }

    const storeName =
      req.body?.storeName ||
      req.body?.shop ||
      req.body?.store ||
      req.query?.storeName ||
      req.query?.shop;

    const webhookIdRaw =
      req.body?.webhook_id ||
      req.body?.webhookId ||
      req.body?.id ||
      req.query?.webhook_id ||
      req.query?.webhookId ||
      req.query?.id;


    if (!accessToken || !storeName) {
      log('deleteShopifyWebhookById rejected: missing access_token/storeName');
      return sendApiError(res, 400, "Missing required parameters: access_token and storeName");
    }

    if (!webhookIdRaw) {
      log('deleteShopifyWebhookById rejected: missing webhook_id');
      return sendApiError(res, 400, "Missing required parameter: webhook_id");
    }

    const webhookId = String(webhookIdRaw).trim();
    if (!/^\d+$/.test(webhookId) && !/^gid:\/\/shopify\/WebhookSubscription\/\d+$/.test(webhookId)) {
      log('deleteShopifyWebhookById rejected: invalid webhook_id %s', webhookId);
      return sendApiError(res, 400, "webhook_id must be a numeric id or WebhookSubscription GID");
    }

    const shopDomain = normalizeShopDomain(storeName);
    if (!shopDomain || !shopDomain.match(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/)) {
      log('deleteShopifyWebhookById rejected: invalid storeName %s', storeName);
      return sendApiError(res, 400, "Invalid storeName. Expected shopname or shopname.myshopify.com");
    }

    await deleteShopifyWebhookSubscription(accessToken, shopDomain, webhookId);
    log('Success in deleteShopifyWebhookById: shop=%s webhook_id=%s', shopDomain, webhookId);

    return res.status(200).json({
      success: true,
      shopDomain,
      deleted_webhook_id: webhookId,
    });
  } catch (err) {
    const errorJson = JSON.stringify({
      level: 'ERROR',
      platform: 'shopify',
      source: 'shopify_api',
      function: 'deleteShopifyWebhookById',
      shop: req.body?.storeName || req.query?.shop || 'unknown',
      httpStatus: err?.response?.status || null,
      message: `Failed to delete Shopify webhook: ${err?.message || 'Unknown error'}`,
      detail: err?.response?.data?.message || null,
      timestamp: new Date().toISOString()
    });
    console.error(errorJson);
    log('Formatted error in deleteShopifyWebhookById: %s', errorJson);
    return sendApiError(res, err);
  }
};

// GraphQL query to fetch a single order by ID with full details (for orders/create webhook).
const ORDER_DETAILS_BY_ID_QUERY = `
  query orderDetails($id: ID!) {
    order(id: $id) {
      id
      name
      createdAt
      updatedAt
      totalPriceSet { shopMoney { amount currencyCode } }
      subtotalPriceSet { shopMoney { amount currencyCode } }
      totalTaxSet { shopMoney { amount currencyCode } }
      totalShippingPriceSet { shopMoney { amount currencyCode } }
      currencyCode
      displayFinancialStatus
      displayFulfillmentStatus
      confirmed
      processedAt
      customerLocale
      email
      note
      customer {
        id
        displayName
        firstName
        lastName
        email
        phone
        defaultAddress {
          address1 address2 city province provinceCode country countryCodeV2 zip phone company name formatted formattedArea
        }
      }
      shippingAddress {
        name formatted formattedArea company city province provinceCode country countryCodeV2
        firstName lastName address1 address2 zip phone
      }
      billingAddress {
        name formatted formattedArea company city province provinceCode country countryCodeV2
        firstName lastName address1 address2 zip phone
      }
      shippingLine {
        title
        originalPriceSet { shopMoney { amount currencyCode } }
        code
        carrierIdentifier
        requestedFulfillmentService { id serviceName }
        phone
        discountedPriceSet { shopMoney { amount currencyCode } }
      }
      shippingLines(first: 10) {
        edges {
          node {
            title
            code
            carrierIdentifier
            originalPriceSet { shopMoney { amount currencyCode } }
            discountedPriceSet { shopMoney { amount currencyCode } }
            requestedFulfillmentService { id serviceName }
            taxLines { priceSet { shopMoney { amount currencyCode } } }
          }
        }
      }
      lineItems(first: 100) {
        edges {
          node {
            id
            title
            sku
            quantity
            originalTotalSet { shopMoney { amount currencyCode } }
            originalUnitPriceSet { shopMoney { amount currencyCode } }
            discountedTotalSet { shopMoney { amount currencyCode } }
            discountedUnitPriceSet { shopMoney { amount currencyCode } }
            variant {
              id
              title
              sku
              image { url altText }
              product {
                id
                title
                handle
                productType
                vendor
                featuredImage { url altText }
                metafields(first: 3, namespace: "custom") {
                  edges {
                    node {
                      key
                      value
                    }
                  }
                }
              }
            }
            taxLines { priceSet { shopMoney { amount currencyCode } } }
            discountAllocations { allocatedAmountSet { shopMoney { amount currencyCode } } }
          }
        }
      }
      fulfillments {
        id
        status
        createdAt
        deliveredAt
        estimatedDeliveryAt
        trackingInfo { number url company }
      }
      totalDiscountsSet { shopMoney { amount currencyCode } }
    }
  }
`;

const fetchOrderById = async ({ shopDomain, accessToken, apiVersion, orderId }) => {
  if (!shopDomain || !accessToken || !orderId) return null;
  const endpoint = `https://${shopDomain}/admin/api/${apiVersion}/graphql.json`;
  const headers = {
    'X-Shopify-Access-Token': accessToken,
    'Content-Type': 'application/json',
  };
  const gid = orderId.startsWith('gid://') ? orderId : `gid://shopify/Order/${orderId}`;
  const resp = await axios.post(
    endpoint,
    { query: ORDER_DETAILS_BY_ID_QUERY, variables: { id: gid } },
    { headers }
  );
  if (resp.data.errors) {
    const message = Array.isArray(resp.data.errors)
      ? resp.data.errors.map((e) => e.message).join('; ')
      : 'Unknown GraphQL error';
    const err = new Error(message);
    err.status = 502;
    throw err;
  }
  return resp.data?.data?.order || null;
};

// Shopify "products/delete" webhook receiver.
//
// Shopify will POST a JSON payload that includes at least:
// { "id": 123456789, ... }
//
// Requirements from request:
// 1) accept the id
// 2) fetch all details of that product with variants if present
//
// NOTE:
// - In Shopify, once a product is deleted, fetching it from the Admin API can return null/404.
// - When an access token is available (body/header/env), we try to fetch anyway.
// - Otherwise we return the webhook payload as the best available "details".

const ACCOUNT_INFO_URL =
  process.env.SHOPIFY_ACCOUNT_INFO_URL || 'https://shopify.finerworks.com/api/account-info';

const ACCOUNT_INFO_SECRET = 'XSiLA7OpH5RdUsljgBD9VaJ1kr6euQz3F4Ny0Iq2tcCEnoYG';

const fetchAccountInfoByShop = async () => {
  const resp = await axios.post(
    ACCOUNT_INFO_URL,
    { secret: ACCOUNT_INFO_SECRET },
    {
      headers: { 'Content-Type': 'application/json' },
      timeout: 10000,
    }
  );
  log('fetchAccountInfoByShop: response status=%s', resp.status);
  return resp?.data || null;
};

const fetchAccountInfoByShopV2 = async (shop) => {
  const resp = await axios.post(
    ACCOUNT_INFO_URL,
    { shop: shop },
    {
      headers: { 'Content-Type': 'application/json' },
      timeout: 10000,
    }
  );
  log('fetchAccountInfoByShopV2: shop=%s response status=%s', shop, resp.status);
  return resp?.data || null;
};

/** Fetch account info (access_token, account_key) for a specific shop. Used by webhooks that have X-Shopify-Shop-Domain. */
const fetchAccountInfoByShopDomain = async (shopDomain) => {
  log('fetchAccountInfoByShopDomain: shop=%s', shopDomain);
  if (!shopDomain) return null;
  const resp = await axios.post(
    ACCOUNT_INFO_URL,
    { shop: shopDomain },
    { headers: { 'Content-Type': 'application/json' }, timeout: 10000 }
  );
  return resp?.data || null;
};

const clearShopifyGraphqlProductIdForSkus = async ({ accountKey, skus }) => {
  const results = [];
  const errors = [];

  if (!accountKey || !Array.isArray(skus) || !skus.length) {
    return { results, errors };
  }

  for (const sku of skus) {
    try {
      // Fetch current virtual inventory record so we don't overwrite anything unintentionally.
      const listPayload = {
        sku_filter: [sku],
        account_key: accountKey,
      };
      log('listPayload=%s', JSON.stringify(listPayload));
      const listResp = await finerworksService.LIST_VIRTUAL_INVENTORY(listPayload);
      const current = Array.isArray(listResp?.products) ? listResp.products[0] : null;

      const item = current
        ? {
          sku: current.sku,
          asking_price: current.asking_price ?? 0,
          name: current.name ?? 'Untitled',
          description: current.description ?? '',
          quantity_in_stock: current.quantity_in_stock ?? 0,
          track_inventory: current.track_inventory ?? true,
          third_party_integrations: {
            ...(current.third_party_integrations || {}),
            shopify_graphql_product_id: null,
          },
        }
        : {
          sku,
          third_party_integrations: {
            shopify_graphql_product_id: null,
          },
        };

      const updatePayload = {
        virtual_inventory: [item],
        account_key: accountKey,
      };
      console.log('updatePayload', updatePayload);
      const updateResp = await finerworksService.UPDATE_VIRTUAL_INVENTORY(updatePayload);

      results.push({
        sku,
        updated: true,
        result: updateResp,
      });
    } catch (err) {
      errors.push({
        sku,
        updated: false,
        error: err?.message || 'Unknown error',
      });
    }
  }

  return { results, errors };
};

/** Returns true if the line item (or its variant) has a SKU that starts with "AP". */
const lineItemSkuStartsWithAP = (node) => {
  const sku =
    (node?.sku != null
      ? String(node.sku)
      : node?.variant?.sku != null
        ? String(node.variant.sku)
        : '') || '';
  return sku.trim().toUpperCase().startsWith('AP');
};

/**
 * Transform a single Shopify order (GraphQL shape, after shipping/product_guid enrichment)
 * into the FinerWorks-style orders payload format.
 */
const transformShopifyOrderToOrdersPayload = (order) => {
  const addr = order?.shippingAddress || order?.customer?.defaultAddress || {};
  const cust = order?.customer || {};

  const rawOrderName = order?.name ? String(order.name) : '';
  const sanitizedOrderPo =
    rawOrderName.replace(/[^A-Za-z0-9]/g, '') ||
    (order?.id ? String(order.id).replace(/[^A-Za-z0-9]/g, '') : '');
  const orderPoDisplay = sanitizedOrderPo || null;

  const recipient = {
    first_name: addr.firstName ?? cust.firstName ?? null,
    last_name: addr.lastName ?? cust.lastName ?? null,
    company_name: addr.company ?? cust.defaultAddress?.company ?? null,
    address_1: addr.address1 ?? null,
    address_2: addr.address2 ?? null,
    address_3: null,
    city: addr.city ?? null,
    state_code: addr.provinceCode ?? null,
    province: addr.province ?? null,
    zip_postal_code: addr.zip ?? null,
    country_code: (addr.countryCodeV2 || '').toLowerCase() || null,
    phone: addr.phone ?? cust.phone ?? null,
    email: order?.email ?? cust.email ?? null,
    address_order_po: orderPoDisplay,
  };

  const orderItems = (order?.lineItems?.edges || []).map((edge) => {
    const node = edge?.node || {};
    const variant = node?.variant || {};
    const product = variant?.product || {};
    return {
      product_order_po: orderPoDisplay || null,
      product_qty: node.quantity ?? 0,
      product_sku: node.sku ?? variant.sku ?? null,
      // product_image: null,
      product_image: {
        pixel_width: 600,
        pixel_height: 600,
        product_url_file: 'https://via.placeholder.com/150',
        product_url_thumbnail: 'https://via.placeholder.com/150',
      },
      product_title: node.title ?? product?.title ?? null,
      template: null,
      product_guid: product.product_guid ?? null,
      custom_data_1: null,
      custom_data_2: null,
      custom_data_3: null,
    };
  });

  // Use code from shippingLines.edges[].node (matched FinerWorks option id) first, then fallback to shippingLine.code
  const shippingCode = order?.shippingLines?.edges?.[0]?.node?.code ?? order?.shippingLine?.code;
  const shippingCodeStr = shippingCode != null ? String(shippingCode) : null;

  return {
    order_po: orderPoDisplay || null,
    order_key: null,
    recipient,
    order_items: orderItems,
    shipping_code: shippingCodeStr,
    ship_by_date: null,
    customs_tax_info: null,
    gift_message: order?.note ?? null,
    test_mode: true,
    webhook_order_status_url: null,
    document_url: null,
    acct_number_ups: null,
    acct_number_fedex: null,
    custom_data_1: null,
    custom_data_2: null,
    custom_data_3: null,
    source: null,
  };
};

/**
 * Shopify "orders/create" webhook receiver.
 * Ignores the webhook body except for order id; fetches full order via GraphQL, then returns
 * order details with only line items whose SKU starts with "AP".
 */
/** Dev vs prod API Gateway base: reads OFA_PUBLIC_API_BASE_URL (same env var every other
 * platform's fulfillment-callback URL already uses — see resolveSquareApiBaseUrl in
 * square-order-webhook.js), falling back to the dev gateway so existing dev behavior is
 * unchanged if the var isn't set. Set OFA_PUBLIC_API_BASE_URL to the prod gateway
 * (https://dwe8rzhebf.execute-api.us-east-1.amazonaws.com) in the production environment. */
function resolveShopifyApiBaseUrl() {
  const fromEnv = String(process.env.OFA_PUBLIC_API_BASE_URL || '').trim().replace(/\/$/, '');
  return fromEnv || 'https://d7z22w3j4h.execute-api.us-east-1.amazonaws.com/Prod';
}

const shopifyOrdersCreateWebhook = async (req, res) => {
  try {
    logIncomingRequest(log, {
      method: req.method,
      path: req.originalUrl || req.url,
      functionName: 'shopifyOrdersCreateWebhook',
      accountKey: req.body?.account_key || req.query?.account_key,
      body: req.body,
      query: req.query,
    });
    const apiVersion = process.env.SHOPIFY_API_VERSION || '2025-10';
    log('shopifyOrdersCreateWebhook hit');

    const shopFromHeader =
      req.headers['x-shopify-shop-domain'] ||
      req.headers['X-Shopify-Shop-Domain'] ||
      req.headers['X-Shopify-Shop-domain'] ||
      req.body?.storeName ||
      req.body?.shop;

    const shopDomain = normalizeShopDomain(String(shopFromHeader || '').trim());
    if (!shopDomain) {
      return sendApiError(res, 400, "Missing X-Shopify-Shop-Domain header");
    }

    const idRaw = req.body?.id ?? req.body?.admin_graphql_api_id ?? null;
    const orderId = idRaw != null ? String(idRaw).trim() : null;
    if (!orderId) {
      return sendApiError(res, 400, "Missing order id in webhook body (id or admin_graphql_api_id)");
    }

    let accountInfo = null;
    try {
      accountInfo = await fetchAccountInfoByShopDomain(shopDomain);
      log('accountInfo lookup by shop domain: %s', redactAndTruncate(accountInfo));
      if (!accountInfo?.access_token) {
        accountInfo = await fetchAccountInfoByShop();
      }
    } catch (lookupErr) {
      log('account info fetch failed: %s', lookupErr?.message);
      return sendApiError(res, lookupErr);
    }

    const accessToken = accountInfo?.access_token ? String(accountInfo.access_token) : null;
    if (!accessToken) {
      return sendApiError(res, 401, "No access_token for shop");
    }

    let order = null;
    try {
      order = await fetchOrderById({
        shopDomain,
        accessToken,
        apiVersion,
        orderId,
      });
    } catch (fetchErr) {
      log('fetchOrderById failed: %s', fetchErr?.message);
      return sendApiError(res, fetchErr);
    }

    if (!order) {
      return sendApiError(res, 404, "Order not found");
    }

    const edges = order?.lineItems?.edges || [];
    const filteredEdges = edges.filter((edge) => lineItemSkuStartsWithAP(edge?.node));
    const filteredOrder = {
      ...order,
      lineItems: {
        ...order.lineItems,
        edges: filteredEdges,
      },
    };

    const shippingOptions = await finerworksService.SHIPPING_OPTIONS_LIST();
    log('shippingOptions====>>', shippingOptions);
    console.log('shippingOptions====>>>', shippingOptions);

    [filteredOrder].forEach((o) => {
      (o.shippingLines?.edges || []).forEach((edge) => {
        const matchedId = matchShippingOptionId(
          edge.node?.title,
          shippingOptions?.shipping_options,
          edge.node?.code
        );
        if (matchedId != null) edge.node.code = matchedId;
      });
      const lineItemEdges = o?.lineItems?.edges || [];
      lineItemEdges.forEach((liEdge) => {
        const product = liEdge?.node?.variant?.product;
        if (!product) return;
        const metafieldEdges = product?.metafields?.edges || [];
        const productGuidNode = metafieldEdges.find((e) => e?.node?.key === 'product_guid');
        product.product_guid = productGuidNode?.node?.value ?? null;
      });
    });

    const transformedOrder = transformShopifyOrderToOrdersPayload(filteredOrder);
    const accountKey = accountInfo?.account_key ?? null;

    const webhookOrderStatusUrlBase = `${resolveShopifyApiBaseUrl()}/api/shopify/update-fulfillment-status`;
    const webhookOrderStatusUrl = `${webhookOrderStatusUrlBase}?storeName=${encodeURIComponent(
      shopDomain
    )}&access_token=${encodeURIComponent(accessToken)}&orderNumber=${encodeURIComponent(
      transformedOrder?.order_po ?? ''
    )}&account_key=${encodeURIComponent(accountKey ?? '')}`;

    transformedOrder.webhook_order_status_url = webhookOrderStatusUrl;

    const finalPayload = {
      orders: [transformedOrder],
      validate_only: false,
      payment_token: 'xxxx',
      account_key: accountKey,
    };

    let submitData = null;
    try {
      log('Submitting order to FinerWorks: %s', JSON.stringify(finalPayload));
      // return res.status(200).json({
      //   // success: true,
      //   // message: 'Order submitted to FinerWorks',
      //   // shopDomain,
      //   // orderId: order.id,
      //   payload: finalPayload
      // });

      submitData = await finerworksService.SUBMIT_ORDERS(finalPayload);
      log('FinerWorks SUBMIT_ORDERS response: %s', JSON.stringify(submitData));

      // After successful submission, mark the Shopify order as submittedToFinerWorks=true.
      try {
        await updateOrderBooleanMetafield({
          shopDomain,
          accessToken,
          apiVersion,
          orderId: order.id,
          namespace: 'custom',
          key: 'submittedToFinerWorks',
          value: true,
        });
      } catch (metafieldErr) {
        log('updateOrderBooleanMetafield failed: %s', metafieldErr?.message);
      }

      // After successful submission, append a note to the Shopify order.
      try {
        const orderConfirmationId =
          submitData?.orders?.[0]?.order_confirmation_id ??
          submitData?.orders?.[0]?.order_confirmationId ??
          submitData?.orders?.[0]?.order_confirmation_number ??
          null;

        const noteToAppend = orderConfirmationId
          ? `Submitted to FinerWorks\nOrder Confirmation Id ${orderConfirmationId}`
          : 'Submitted to FinerWorks';

        await appendOrderNote({
          shopDomain,
          accessToken,
          apiVersion,
          orderId: order.id,
          noteToAppend,
        });
      } catch (noteErr) {
        log('appendOrderNote failed: %s', noteErr?.message);
      }
    } catch (submitErr) {
      log('SUBMIT_ORDERS failed: %s', submitErr?.message);
      const finerworksErrorBody = submitErr?.response?.data;
      log('SUBMIT_ORDERS failure detail: %s', JSON.stringify(finerworksErrorBody || {}));

      // FinerWorks' error shape (PascalCase Message/ModelState) doesn't match what
      // sendApiError's sanitizer expects (lowercase message/errors, from an allowlist built
      // for other platforms), so it was getting stripped down to just the generic axios
      // "Request failed with status code 400" with an empty data object. Returning the raw
      // FinerWorks body here instead passes through exactly what FinerWorks sent.
      if (finerworksErrorBody !== undefined) {
        const status = submitErr?.response?.status;
        const httpStatus = status >= 400 && status < 600 ? status : 502;
        return res.status(httpStatus).json(finerworksErrorBody);
      }
      return sendApiError(res, submitErr);
    }

    return res.status(200).json({
      success: true,
      orders: finalPayload.orders,
      validate_only: finalPayload.validate_only,
      payment_token: finalPayload.payment_token,
      account_key: accountKey,
      submitData,
    });
  } catch (err) {
    const isShopifyError = err?.response?.config?.url?.includes('myshopify.com') || err?.config?.url?.includes('myshopify.com');
    const isFinerworksError = err?.response?.config?.url?.includes('finerworks.com') || err?.config?.url?.includes('finerworks.com');
    console.error(JSON.stringify({
      level: 'ERROR',
      platform: 'shopify',
      source: isShopifyError ? 'shopify_api' : (isFinerworksError ? 'finerworks_api' : 'lambda'),
      function: 'shopifyOrdersCreateWebhook',
      shop: req.headers['x-shopify-shop-domain'] || req.body?.storeName || 'unknown',
      orderId: req.body?.id || req.body?.admin_graphql_api_id || 'unknown',
      httpStatus: err?.response?.status || null,
      message: `Shopify orders/create webhook handler failed: ${err?.message || 'Unknown error'}`,
      detail: err?.response?.data?.message || null,
      timestamp: new Date().toISOString()
    }));
    log('shopifyOrdersCreateWebhook error: %s', err?.message);
    return sendApiError(res, 500, "Webhook handler failed");
  }
};

const shopifyProductDeleteWebhook = async (req, res) => {
  try {
    log('shopifyProductDeleteWebhook hit');

    // Shopify webhook headers (shop domain is here)
    const shopFromHeader =
      req.headers['x-shopify-shop-domain'] ||
      req.headers['X-Shopify-Shop-Domain'] ||
      req.headers['X-Shopify-Shop-domain'] ||
      req.body?.storeName ||
      req.body?.shop ||
      req.query?.shop;

    const shopDomain = normalizeShopDomain(String(shopFromHeader || '').trim());
    log('shopDomain=%s', shopDomain);
    if (!shopDomain) {
      return sendApiError(res, 400, "Missing X-Shopify-Shop-Domain header");
    }

    // Webhook payload product id (REST webhooks provide numeric id)
    const idRaw = req.body?.id || req.body?.product_id || req.body?.productId || null;
    const productId = idRaw != null ? String(idRaw).trim() : null;
    log('productId=%s', productId);

    if (!productId || !/^\d+$/.test(productId)) {
      return sendApiError(res, 400, "Missing/invalid product id. Expected numeric `id` in webhook body.");
    }

    // Shopify webhooks do NOT include an admin token. We look it up using our account-info service.
    let accountInfo = null;
    try {
      log('fetching account info');
      accountInfo = await fetchAccountInfoByShopV2(shopDomain);
      log('accountInfo lookup by shop v2: %s', redactAndTruncate(accountInfo));
    } catch (lookupErr) {
      log('account info fetch failed status=%s message=%s', lookupErr?.response?.status || 500, lookupErr?.message);
      return sendApiError(res, lookupErr);
    }

    const accountKey =
      accountInfo?.success === true && accountInfo?.account_key
        ? String(accountInfo.account_key)
        : null;

    if (!accountKey) {
      log('no account_key returned for shop');
      return sendApiError(res, 401, "No account_key returned for shop from account-info service");
    }
    log('account_key=%s', accountKey);

    // List virtual inventory by Shopify product id (third_party_connections_filter).
    let listResp = null;
    try {
      log('listing virtual inventory by third_party_connections_filter=%s', productId);
      console.log('productId=====', productId);
      listResp = await finerworksService.LIST_VIRTUAL_INVENTORY({
        third_party_connections_filter: String(productId),
        account_key: accountKey,
      });
      console.log('listResp===', listResp);
    } catch (listErr) {
      log('list virtual inventory failed message=%s', listErr?.message);
      return sendApiError(res, listErr);
    }

    const products = Array.isArray(listResp?.products) ? listResp.products : [];
    const skus = products
      .map((p) => (p && p.sku != null ? String(p.sku).trim() : ''))
      .filter((s) => s.length > 0);
    log('sku count=%s from list', skus.length);

    const virtualInventoryClear = skus.length
      ? await clearShopifyGraphqlProductIdForSkus({ accountKey, skus })
      : { results: [], errors: [] };
    log(
      'virtual inventory cleared updated=%s errors=%s',
      Array.isArray(virtualInventoryClear?.results) ? virtualInventoryClear.results.length : 0,
      Array.isArray(virtualInventoryClear?.errors) ? virtualInventoryClear.errors.length : 0
    );

    return res.status(200).json({
      success: true,
      topic: req.headers['x-shopify-topic'] || null,
      shopDomain: shopDomain || null,
      account_key: accountKey,
      id: Number(productId),
      skus,
      virtualInventoryClear,
      webhook_payload: req.body || null,
    });
  } catch (err) {
    const isFinerworksError = err?.response?.config?.url?.includes('finerworks.com') || err?.config?.url?.includes('finerworks.com');
    const errorJson = JSON.stringify({
      level: 'ERROR',
      platform: 'shopify',
      source: isFinerworksError ? 'finerworks_api' : 'shopify_api',
      function: 'shopifyProductDeleteWebhook',
      shop: req.headers['x-shopify-shop-domain'] || req.body?.storeName || 'unknown',
      productId: req.body?.id || req.body?.product_id || 'unknown',
      httpStatus: err?.response?.status || null,
      message: `Shopify products/delete webhook handler failed: ${err?.message || 'Unknown error'}`,
      detail: err?.response?.data?.message || null,
      timestamp: new Date().toISOString()
    });
    console.error(errorJson);
    log('shopifyProductDeleteWebhook error: %s', err?.message);
    return sendApiError(res, err);
  }
};

module.exports = {
  getShopifyOrders,
  getShopifyOrderByName,
  fulfillShopifyOrder,
  updateOrderReferenceNumbers,
  updateOrderFulfillmentStatus,
  syncShopifyProducts,
  createShopifyCarrierService,
  listShopifyCarrierServices,
  deleteShopifyCarrierService,
  shopifyCarrierServiceCallback,
  registerShopifyWebhook,
  registerShopifyOrderCreateWebhook,
  listShopifyWebhooks,
  deleteShopifyWebhookById,
  shopifyProductDeleteWebhook,
  shopifyOrdersCreateWebhook,
  createUsCanadaShippingProfile,
  // Shared helper (used by check-link-for-external-source's checkSkuExists)
  normalizeShopDomain,
};