const axios = require('axios');
const { normalizeMyshopifyDomain } = require('./shopify-security');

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

// Only *.myshopify.com hosts; anything else returns null (see helpers/shopify-security.js).
function normalizeShopDomain(shopInput) {
  return normalizeMyshopifyDomain(shopInput);
}

function mapWebhookTopicToGraphql(topic) {
  const t = String(topic || '').trim();
  if (!t) return null;

  const lower = t.toLowerCase();
  if (lower === 'orders/create' || lower === 'orders_create' || lower === 'order/create') {
    return 'ORDERS_CREATE';
  }

  if (/^[A-Z0-9_]+$/.test(t)) return t;
  return null;
}

function isOrdersCreateTopic(topic) {
  const normalized = String(topic || '')
    .trim()
    .toLowerCase()
    .replace(/_/g, '/');
  return normalized === 'orders/create' || normalized === 'order/create';
}

function shopifyApiVersion() {
  return process.env.SHOPIFY_API_VERSION || '2025-10';
}

function shopifyHeaders(accessToken) {
  return {
    'X-Shopify-Access-Token': accessToken,
    Accept: 'application/json',
  };
}

/**
 * POST a GraphQL Admin API request and return `data`. Throws on transport errors, top-level
 * GraphQL `errors`, and (when `payloadKey` is given) on that mutation's userErrors.
 */
async function shopifyGraphql(accessToken, shopDomain, query, variables = {}, { payloadKey = null } = {}) {
  if (!normalizeMyshopifyDomain(shopDomain)) {
    const err = new Error('Invalid storeName. Expected shopname or shopname.myshopify.com');
    err.status = 400;
    throw err;
  }
  const endpoint = `https://${shopDomain}/admin/api/${shopifyApiVersion()}/graphql.json`;
  const resp = await axios.post(
    endpoint,
    { query, variables },
    { headers: { ...shopifyHeaders(accessToken), 'Content-Type': 'application/json' }, timeout: 60000 }
  );
  if (resp.data?.errors) {
    const message = Array.isArray(resp.data.errors)
      ? resp.data.errors.map((e) => e.message).join('; ')
      : 'Unknown GraphQL error';
    const err = new Error(message);
    err.status = 502;
    throw err;
  }
  const data = resp.data?.data || {};
  if (payloadKey) {
    const payload = data[payloadKey];
    if (!payload) {
      const err = new Error(`Invalid Shopify response for ${payloadKey}`);
      err.status = 502;
      throw err;
    }
    if (Array.isArray(payload.userErrors) && payload.userErrors.length > 0) {
      const err = new Error(
        payload.userErrors.map((e) => `${e.field ? e.field.join('.') : 'error'}: ${e.message}`).join('; ')
      );
      err.status = 400;
      err.userErrors = payload.userErrors;
      throw err;
    }
  }
  return data;
}

/** gid://shopify/<Type>/123 -> "123" (numeric ids pass through). */
function legacyIdFromGid(gid) {
  const m = String(gid || '').match(/(\d+)$/);
  return m ? m[1] : null;
}

/** Accepts a numeric id or a full GID and returns the GID for `type`. */
function toGid(type, id) {
  const s = String(id || '').trim();
  if (!s) return null;
  return s.startsWith('gid://') ? s : `gid://shopify/${type}/${s}`;
}

/** ORDERS_CREATE -> orders/create, INVENTORY_LEVELS_UPDATE -> inventory_levels/update (REST topic form). */
function graphqlTopicToRest(topic) {
  const t = String(topic || '').toLowerCase();
  const i = t.lastIndexOf('_');
  return i === -1 ? t : `${t.slice(0, i)}/${t.slice(i + 1)}`;
}

const WEBHOOK_SUBSCRIPTIONS_QUERY = `
  query webhookSubscriptions($first: Int!, $after: String) {
    webhookSubscriptions(first: $first, after: $after) {
      edges {
        node {
          id
          topic
          format
          uri
          createdAt
          updatedAt
        }
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }
`;

/**
 * Lists the app's webhook subscriptions via GraphQL (replaces REST GET webhooks.json) and returns
 * them in the REST shape callers already use: { id (numeric), topic ("orders/create"),
 * address, format, created_at, updated_at, admin_graphql_api_id }.
 */
async function listShopifyWebhooks(accessToken, storeName) {
  const shopDomain = normalizeShopDomain(storeName);
  const webhooks = [];
  let after = null;
  for (let page = 0; page < 20; page++) {
    const data = await shopifyGraphql(accessToken, shopDomain, WEBHOOK_SUBSCRIPTIONS_QUERY, { first: 100, after });
    const conn = data.webhookSubscriptions || {};
    for (const { node } of conn.edges || []) {
      if (!node) continue;
      webhooks.push({
        id: Number(legacyIdFromGid(node.id)) || legacyIdFromGid(node.id),
        admin_graphql_api_id: node.id,
        topic: graphqlTopicToRest(node.topic),
        address: node.uri,
        format: String(node.format || 'JSON').toLowerCase(),
        created_at: node.createdAt || null,
        updated_at: node.updatedAt || null,
      });
    }
    if (!conn.pageInfo?.hasNextPage) break;
    after = conn.pageInfo.endCursor;
  }
  return { shopDomain, webhooks };
}

async function createShopifyWebhookSubscription(
  accessToken,
  storeName,
  { topic, address, format = 'json' }
) {
  const shopDomain = normalizeShopDomain(storeName);
  const gqlTopic = mapWebhookTopicToGraphql(topic);
  if (!gqlTopic) {
    const err = new Error(`Unsupported webhook topic: ${topic}`);
    err.status = 400;
    throw err;
  }

  const endpoint = `https://${shopDomain}/admin/api/${shopifyApiVersion()}/graphql.json`;
  const resp = await axios.post(
    endpoint,
    {
      query: WEBHOOK_SUBSCRIPTION_CREATE_MUTATION,
      variables: {
        topic: gqlTopic,
        webhookSubscription: {
          uri: String(address).trim(),
        },
      },
    },
    {
      headers: {
        ...shopifyHeaders(accessToken),
        'Content-Type': 'application/json',
      },
      timeout: 60000,
    }
  );

  if (resp.data?.errors) {
    const message = Array.isArray(resp.data.errors)
      ? resp.data.errors.map((e) => e.message).join('; ')
      : 'Unknown GraphQL error';
    const err = new Error(message);
    err.status = 502;
    throw err;
  }

  const payload = resp.data?.data?.webhookSubscriptionCreate;
  if (!payload) {
    const err = new Error('Invalid Shopify response for webhookSubscriptionCreate');
    err.status = 502;
    throw err;
  }

  if (Array.isArray(payload.userErrors) && payload.userErrors.length > 0) {
    const message = payload.userErrors
      .map((e) => `${e.field ? e.field.join('.') : 'error'}: ${e.message}`)
      .join('; ');
    const err = new Error(message);
    err.status = 400;
    throw err;
  }

  return {
    shopDomain,
    webhookSubscription: payload.webhookSubscription || null,
    format: String(format || 'json').toLowerCase(),
  };
}

const WEBHOOK_SUBSCRIPTION_DELETE_MUTATION = `
  mutation webhookSubscriptionDelete($id: ID!) {
    webhookSubscriptionDelete(id: $id) {
      deletedWebhookSubscriptionId
      userErrors {
        field
        message
      }
    }
  }
`;

/** Deletes a webhook subscription via GraphQL (replaces REST DELETE webhooks/{id}.json).
 * Accepts a numeric id or GID. An id that no longer exists is treated as already deleted,
 * matching the old REST behaviour of accepting 404. */
async function deleteShopifyWebhook(accessToken, storeName, webhookId) {
  const shopDomain = normalizeShopDomain(storeName);
  const id = String(webhookId || '').trim();
  try {
    await shopifyGraphql(
      accessToken,
      shopDomain,
      WEBHOOK_SUBSCRIPTION_DELETE_MUTATION,
      { id: toGid('WebhookSubscription', id) },
      { payloadKey: 'webhookSubscriptionDelete' }
    );
  } catch (err) {
    if (!(err.userErrors || []).some((e) => /does not exist|not found/i.test(e?.message || ''))) throw err;
  }
  return { shopDomain, deletedWebhookId: id };
}

function findOrdersCreateWebhook(webhooks, endpointUrl = null) {
  const target = endpointUrl != null ? String(endpointUrl).trim() : '';
  const list = Array.isArray(webhooks) ? webhooks : [];

  return (
    list.find((hook) => {
      if (!isOrdersCreateTopic(hook?.topic)) return false;
      if (!target) return true;
      const address = String(hook?.address || '').trim();
      return address === target;
    }) || null
  );
}

function resolveShopifyCredentials(body, connection, existingData) {
  const data = existingData || {};
  const storeName =
    body?.storeName ||
    body?.shop ||
    body?.store ||
    data.shop ||
    data.storeName ||
    data.store ||
    null;

  const access_token =
    body?.access_token ||
    body?.accessToken ||
    data.access_token ||
    (connection?.id != null ? String(connection.id).trim() : null) ||
    null;

  return {
    storeName: storeName ? String(storeName).trim() : null,
    access_token: access_token ? String(access_token).trim() : null,
  };
}

module.exports = {
  shopifyApiVersion,
  shopifyGraphql,
  legacyIdFromGid,
  toGid,
  graphqlTopicToRest,
  normalizeShopDomain,
  mapWebhookTopicToGraphql,
  isOrdersCreateTopic,
  listShopifyWebhooks,
  createShopifyWebhookSubscription,
  deleteShopifyWebhook,
  findOrdersCreateWebhook,
  resolveShopifyCredentials,
};
