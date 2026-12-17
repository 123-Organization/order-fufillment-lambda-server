const axios = require('axios');
const crypto = require('crypto');
const finerworksService = require("../helpers/finerworks-service");
const debug = require('debug');
const log = debug('app:shopifyAuth');
const { sendApiError } = require('../helpers/api-error');
const { logIncomingRequest } = require('../helpers/request-log');
const { validateAccountKey } = require('../validators/accountKey.validator');
const { normalizeShopDomain, resolveShopifyCredentials } = require('../helpers/shopify-webhook-api');
const { normalizeMyshopifyDomain, safeEqual } = require('../helpers/shopify-security');

require('dotenv').config();

const validateHmac = (query) => {
  // Remove the HMAC from the query parameters
  const { hmac, ...restParams } = query;
  if (!hmac || !process.env.SHOPIFY_CLIENT_SECRET) return false;

  // Sort and combine the remaining parameters
  const sortedParams = Object.keys(restParams)
    .sort()
    .map(key => `${key}=${restParams[key]}`)
    .join('&');

  // Calculate HMAC using the app's secret key
  const calculatedHmac = crypto
    .createHmac('sha256', process.env.SHOPIFY_CLIENT_SECRET)
    .update(sortedParams)
    .digest('hex');

  // Constant-time compare that returns false (instead of throwing) on a length mismatch
  return safeEqual(String(hmac), calculatedHmac);
};

const handleShopifyAuth = async (req, res) => {
  try {
    const { code, shop, hmac } = req.query;

    if (!code || !shop || !hmac) {
      return res.status(400).json({
        success: false,
        message: 'Missing required parameters'
      });
    }

    // Validate the HMAC
    if (!validateHmac(req.query)) {
      return res.status(401).json({
        success: false,
        message: 'Invalid HMAC. Request could not be verified'
      });
    }

    // Validate the shop domain
    if (!shop.match(/^[a-zA-Z0-9][a-zA-Z0-9-]*\.myshopify\.com$/)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid shop domain'
      });
    }

    const response = await axios.post(`https://${shop}/admin/oauth/access_token`, {
      client_id: process.env.SHOPIFY_CLIENT_ID,
      client_secret: process.env.SHOPIFY_CLIENT_SECRET,
      code: code
    });

    log('Shopify OAuth token received for shop=%s present=%s', shop, Boolean(response?.data?.access_token));
    const successLog = JSON.stringify({
      level: 'INFO',
      platform: 'shopify',
      method: req.method,
      api: req.originalUrl || req.url,
      function: 'handleShopifyAuth',
      operation: 'Shopify OAuth token exchange completed successfully',
      shop: shop || 'unknown',
      result: { authorized: true },
      timestamp: new Date().toISOString()
    });
    console.log(successLog);
    log('Success in handleShopifyAuth: %s', successLog);
    return res.status(200).json({
      success: true,
      message: 'Authorization successful'
    });

  } catch (error) {
    log('Shopify auth error: %s', error?.message);
    const errorJson = JSON.stringify({
      level: 'ERROR',
      platform: 'shopify',
      source: 'shopify_api',
      function: 'handleShopifyAuth',
      shop: req.query?.shop || 'unknown',
      httpStatus: error?.response?.status || null,
      message: `Shopify OAuth token exchange failed: ${error?.message || 'Unknown error'}`,
      detail: error?.response?.data?.error_description || error?.response?.data?.error || null,
      timestamp: new Date().toISOString()
    });
    console.error(errorJson);
    log('Formatted error in handleShopifyAuth: %s', errorJson);
    return res.status(500).json({
      success: false,
      message: 'Failed to authorize with Shopify'
    });
  }
};

const handleShopifyCallback = async (req, res) => {
  try {
    logIncomingRequest(log, {
      method: req.method,
      path: req.originalUrl || req.url,
      functionName: 'handleShopifyCallback',
      accountKey: req.body?.account_key,
      body: req.body,
      query: req.query,
    });
    // Get all query parameters
    const queryParams = req.body;
    const account_key = queryParams.account_key;
    delete queryParams.scope;
    delete queryParams.account_key;
    delete queryParams.timestamp;
    // Expiring offline tokens: keep absolute expiry times so refresh can be scheduled.
    if (queryParams.refresh_token || queryParams.expires_in) {
      queryParams.access_token_expires_at = isoAfterSeconds(queryParams.expires_in);
      queryParams.refresh_token_expires_at = isoAfterSeconds(queryParams.refresh_token_expires_in);
      queryParams.expiring_token = Boolean(queryParams.refresh_token);
    }
    // delete queryParams.shop_info;
    log('handleShopifyCallback shop=%s token_present=%s', queryParams?.shop, Boolean(queryParams?.access_token));

    const getInformation = await finerworksService.GET_INFO({ account_key: account_key });
    const connections = getInformation.user_account.connections;
    if (connections === null) {
      const payloadForCompanyInformation = {

        name: 'Shopify',
        id: queryParams.access_token,
        data: JSON.stringify(queryParams)

      };
      const connections2 = []
      connections2.push(payloadForCompanyInformation);
      const payloadForCompanyInformationv2 = {
        account_key: account_key,
        connections: connections2
      };
      await finerworksService.UPDATE_INFO(payloadForCompanyInformationv2);
      const newConnSuccessLog = JSON.stringify({
        level: 'INFO',
        platform: 'shopify',
        method: req.method,
        api: req.originalUrl || req.url,
        function: 'handleShopifyCallback',
        operation: 'Shopify connection added successfully (new connections list)',
        account_key: account_key || 'unknown',
        result: { shop: queryParams.shop || 'unknown', added: true },
        timestamp: new Date().toISOString()
      });
      console.log(newConnSuccessLog);
      log('Success in handleShopifyCallback: %s', newConnSuccessLog);
      return res.status(200).json({
        success: true,
        message: 'Shopify connection added successfully'
      });
    }
    const filteredConnections = connections.filter(conn => conn.name === 'Shopify');
    log('handleShopifyCallback existing Shopify connections found: %d', filteredConnections.length);
    if (filteredConnections.length > 0) {
      const shopifyIndex = connections.findIndex(conn => conn.name === 'Shopify');
      if (shopifyIndex !== -1) {
        connections.splice(shopifyIndex, 1);
        log('handleShopifyCallback: removed existing Shopify connection, %d connections remain', connections.length);
        await finerworksService.UPDATE_INFO({ account_key: account_key, connections: connections });
        const payloadForCompanyInformation = {

          name: 'Shopify',
          id: queryParams.access_token,
          data: JSON.stringify(queryParams)

        };
        connections.push(payloadForCompanyInformation);

        const payloadForCompanyInformationv2 = {
          account_key: account_key,
          connections: connections
        };
        await finerworksService.UPDATE_INFO(payloadForCompanyInformationv2);


      }
      const existingConnSuccessLog = JSON.stringify({
        level: 'INFO',
        platform: 'shopify',
        method: req.method,
        api: req.originalUrl || req.url,
        function: 'handleShopifyCallback',
        operation: 'Shopify connection updated (existing connection replaced)',
        account_key: account_key || 'unknown',
        result: { shop: queryParams.shop || 'unknown', updated: true },
        timestamp: new Date().toISOString()
      });
      console.log(existingConnSuccessLog);
      log('Success in handleShopifyCallback: %s', existingConnSuccessLog);
      return res.status(200).json({
        success: true,
        message: 'Shopify connection already exists'
      });

    } else {
      const payloadForCompanyInformation = {

        name: 'Shopify',
        id: queryParams.access_token,
        data: JSON.stringify(queryParams)

      };
      connections.push(payloadForCompanyInformation);

      const payloadForCompanyInformationv2 = {
        account_key: account_key,
        connections: connections
      };
      await finerworksService.UPDATE_INFO(payloadForCompanyInformationv2);
      const addedConnSuccessLog = JSON.stringify({
        level: 'INFO',
        platform: 'shopify',
        method: req.method,
        api: req.originalUrl || req.url,
        function: 'handleShopifyCallback',
        operation: 'Shopify connection added successfully',
        account_key: account_key || 'unknown',
        result: { shop: queryParams.shop || 'unknown', added: true },
        timestamp: new Date().toISOString()
      });
      console.log(addedConnSuccessLog);
      log('Success in handleShopifyCallback: %s', addedConnSuccessLog);
      return res.status(200).json({
        success: true,
        message: 'Shopify connection added successfully'
      });
    }


    // Return all query parameters in the response
    // return res.status(200).json({
    //     success: true,
    //     message: 'Shopify callback received',
    //     queryParameters: queryParams,
    //     rawQuery: req.url.split('?')[1] || ''
    // });

  } catch (error) {
    console.error('Shopify callback error:', error);
    const errorJson = JSON.stringify({
      level: 'ERROR',
      platform: 'shopify',
      source: 'finerworks_api',
      function: 'handleShopifyCallback',
      account_key: req.body?.account_key || 'unknown',
      httpStatus: error?.response?.status || null,
      message: `Failed to save Shopify connection to FinerWorks: ${error?.message || 'Unknown error'}`,
      detail: error?.response?.data?.message || null,
      timestamp: new Date().toISOString()
    });
    console.error(errorJson);
    log('Formatted error in handleShopifyCallback: %s', errorJson);
    return res.status(500).json({
      success: false,
      message: 'Failed to process Shopify callback',
      error: error.message
    });
  }
};

const handleShopifyInstall = async (req, res) => {
  try {
    const { shop } = req.query;

    // Validate shop parameter
    if (!shop) {
      return res.status(400).json({
        success: false,
        message: 'Missing required parameter: shop'
      });
    }

    // Normalize shop domain (add .myshopify.com if not present)
    let shopDomain = shop;
    if (!shopDomain.includes('.')) {
      shopDomain = `${shopDomain}.myshopify.com`;
    }

    // Validate the shop domain format
    if (!shopDomain.match(/^[a-zA-Z0-9][a-zA-Z0-9-]*\.myshopify\.com$/)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid shop domain format. Expected: shopname.myshopify.com'
      });
    }

    // Check for required environment variables
    if (!process.env.SHOPIFY_CLIENT_ID) {
      return res.status(500).json({
        success: false,
        message: 'Shopify Client ID not configured'
      });
    }

    // Generate a random state/nonce for CSRF protection
    const state = crypto.randomBytes(16).toString('hex');

    // Determine redirect URI (use callback endpoint or environment variable)
    const redirectUri = process.env.SHOPIFY_REDIRECT_URI ||
      `${req.protocol}://${req.get('host')}/shopify/callback`;

    // Define required scopes (adjust based on your app's needs)
    const scopes = process.env.SHOPIFY_SCOPES || 'read_products,write_products,read_orders,write_orders';

    // Construct Shopify OAuth authorization URL
    const authUrl = `https://${shopDomain}/admin/oauth/authorize?` +
      `client_id=${process.env.SHOPIFY_CLIENT_ID}&` +
      `scope=${encodeURIComponent(scopes)}&` +
      `redirect_uri=${encodeURIComponent(redirectUri)}&` +
      `state=${state}`;
    console.log(`Redirecting to Shopify OAuth for shop: ${shopDomain}`);

    // Redirect user to Shopify authorization page
    const successLog = JSON.stringify({
      level: 'INFO',
      platform: 'shopify',
      method: req.method,
      api: req.originalUrl || req.url,
      function: 'handleShopifyInstall',
      operation: 'Shopify install OAuth redirect initiated successfully',
      shop: shopDomain,
      result: { scopes, redirectUri },
      timestamp: new Date().toISOString()
    });
    console.log(successLog);
    log('Success in handleShopifyInstall: %s', successLog);
    return res.redirect(authUrl);

  } catch (error) {
    console.error('Shopify install error:', error);
    const errorJson = JSON.stringify({
      level: 'ERROR',
      platform: 'shopify',
      source: 'lambda',
      function: 'handleShopifyInstall',
      shop: req.query?.shop || 'unknown',
      message: `Shopify install redirect failed: ${error?.message || 'Unknown error'}`,
      timestamp: new Date().toISOString()
    });
    console.error(errorJson);
    log('Formatted error in handleShopifyInstall: %s', errorJson);
    return sendApiError(res, error);
  }
};

/**
 * Uninstalls the FinerWorks app from the merchant's Shopify store with the store's own offline
 * token (GraphQL Admin `appUninstall`: no arguments, an app can only uninstall itself).
 *
 * Why: if OFA only forgets the token, the app stays installed in Shopify, and the next
 * "Connect Shopify" from OFA opens the already-installed app instead of running the install
 * flow, so OFA never receives a token and keeps showing "not connected". Uninstalling on
 * disconnect makes the next connect a fresh install.
 *
 * Returns { status } — 'uninstalled' | 'not_installed' (token already invalid, e.g. the merchant
 * uninstalled it themselves) | 'failed' (with detail). Never throws.
 */
async function uninstallShopifyApp(shop, accessToken) {
  const version = process.env.SHOPIFY_UNINSTALL_API_VERSION || '2026-10';
  try {
    const r = await axios.post(
      `https://${shop}/admin/api/${version}/graphql.json`,
      { query: 'mutation AppUninstall { appUninstall { app { id } userErrors { field message code } } }' },
      {
        headers: { 'X-Shopify-Access-Token': accessToken, 'Content-Type': 'application/json' },
        timeout: 20000,
        validateStatus: () => true,
      }
    );
    const gqlErrors = Array.isArray(r.data?.errors) ? r.data.errors.map((e) => e?.message).join('; ') : null;
    if (r.status === 401 || r.status === 403 || r.status === 404 || /invalid api key or access token|unrecognized login|wrong password/i.test(gqlErrors || String(r.data?.errors || ''))) {
      return { status: 'not_installed', httpStatus: r.status };
    }
    const payload = r.data?.data?.appUninstall;
    const userErrors = Array.isArray(payload?.userErrors) ? payload.userErrors : [];
    if (r.status >= 200 && r.status < 300 && payload && userErrors.length === 0) {
      return { status: 'uninstalled', appId: payload.app?.id || null };
    }
    return { status: 'failed', httpStatus: r.status, error: gqlErrors || userErrors.map((e) => e?.message).join('; ') || 'Unexpected Shopify response' };
  } catch (err) {
    return { status: 'failed', httpStatus: err?.response?.status || null, error: err?.message || 'Unknown error' };
  }
}

/**
 * Shopify disconnection: fetches user info, finds Shopify in connections array,
 * uninstalls the FinerWorks app from the store (see uninstallShopifyApp), then replaces the
 * connection object with a disconnected placeholder and calls UPDATE_INFO.
 * Expects body: { account_key: string, keep_app_installed?: boolean }
 *   keep_app_installed: true skips the Shopify uninstall and only clears OFA's copy (old behaviour).
 */
const handleShopifyDisconnect = async (req, res) => {
  try {
    logIncomingRequest(log, {
      method: req.method,
      path: req.originalUrl || req.url,
      functionName: 'handleShopifyDisconnect',
      accountKey: req.body?.account_key,
      body: req.body,
      query: req.query,
    });
    const account_key = req.body?.account_key;
    if (!account_key) {
      log('handleShopifyDisconnect rejected: missing account_key');
      return sendApiError(res, 400, 'Missing required parameter: account_key');
    }

    const getInformation = await finerworksService.GET_INFO({ account_key });
    const connections = JSON.parse(JSON.stringify(getInformation?.user_account?.connections || []));

    const shopifyIndex = connections.findIndex((conn) => conn && conn.name === 'Shopify');
    if (shopifyIndex === -1) {
      const notFoundLog = JSON.stringify({
        level: 'INFO',
        platform: 'shopify',
        method: req.method,
        api: req.originalUrl || req.url,
        function: 'handleShopifyDisconnect',
        operation: 'Shopify disconnect — no Shopify connection found, nothing to disconnect',
        account_key: account_key || 'unknown',
        result: { found: false },
        timestamp: new Date().toISOString()
      });
      console.log(notFoundLog);
      log('Success in handleShopifyDisconnect: %s', notFoundLog);
      return res.status(200).json({
        success: true,
        message: 'No Shopify connection found; nothing to disconnect',
        connections,
      });
    }

    // Uninstall the app from the store first, while OFA still holds the store's token.
    const keepAppInstalled = req.body?.keep_app_installed === true || req.body?.keep_app_installed === 'true';
    const existingConn = connections[shopifyIndex];
    const { storeName, access_token } = resolveShopifyCredentials(null, existingConn, parseConnectionData(existingConn?.data));
    const shopDomain = normalizeShopDomain(storeName);
    let shopifyUninstall;
    if (keepAppInstalled) {
      shopifyUninstall = { status: 'skipped', reason: 'keep_app_installed' };
    } else if (!existingConn?.id || !access_token || !shopDomain || !SHOP_DOMAIN_RE.test(shopDomain)) {
      shopifyUninstall = { status: 'skipped', reason: 'no_stored_token_or_shop' };
    } else {
      shopifyUninstall = await uninstallShopifyApp(shopDomain, access_token);
    }
    if (shopifyUninstall.status === 'failed') {
      console.error(JSON.stringify({
        level: 'ERROR',
        platform: 'shopify',
        source: 'shopify_api',
        function: 'handleShopifyDisconnect',
        account_key: account_key || 'unknown',
        shop: shopDomain || 'unknown',
        httpStatus: shopifyUninstall.httpStatus || null,
        message: 'Shopify app uninstall failed; OFA connection is still cleared, the merchant may need to uninstall the app in Shopify admin before reconnecting',
        detail: shopifyUninstall.error || null,
        timestamp: new Date().toISOString()
      }));
    }

    // Replace the entire Shopify connection object with a disconnected placeholder
    const disconnectedShopify = {
      name: 'Shopify',
      id: null,
      data: null,
    };

    connections[shopifyIndex] = disconnectedShopify;

    await finerworksService.UPDATE_INFO({
      account_key,
      connections,
    });

    const successLog = JSON.stringify({
      level: 'INFO',
      platform: 'shopify',
      method: req.method,
      api: req.originalUrl || req.url,
      function: 'handleShopifyDisconnect',
      operation: 'Shopify disconnected successfully',
      account_key: account_key || 'unknown',
      result: { disconnected: true, shop: shopDomain || null, shopifyUninstall: shopifyUninstall.status },
      timestamp: new Date().toISOString()
    });
    console.log(successLog);
    log('Success in handleShopifyDisconnect: %s', successLog);
    return res.status(200).json({
      success: true,
      message: 'Shopify disconnected successfully',
      shopify_uninstall: shopifyUninstall,
      ...(shopifyUninstall.status === 'failed'
        ? { warning: 'The app could not be uninstalled from the Shopify store. Uninstall it in Shopify admin (Settings > Apps) before reconnecting.' }
        : {}),
      connections,
    });
  } catch (error) {
    const errorJson = JSON.stringify({
      level: 'ERROR',
      platform: 'shopify',
      source: 'finerworks_api',
      function: 'handleShopifyDisconnect',
      account_key: req.body?.account_key || 'unknown',
      httpStatus: error?.response?.status || null,
      message: `Failed to disconnect Shopify — FinerWorks update error: ${error?.message || 'Unknown error'}`,
      detail: error?.response?.data?.message || null,
      timestamp: new Date().toISOString()
    });
    console.error(errorJson);
    log('Formatted error in handleShopifyDisconnect: %s', errorJson);
    return sendApiError(res, error);
  }
};

/** Reads the shop domain saved on a Shopify connection ({ data: '{"shop": "..."}' }). */
const shopFromConnection = (conn) => {
  if (!conn || conn.data == null) return null;
  let data = conn.data;
  if (typeof data === 'string') {
    try {
      data = JSON.parse(data);
    } catch (_e) {
      return null;
    }
  }
  return normalizeMyshopifyDomain(data?.shop || data?.storeName || null);
};

/**
 * Disconnect Shopify from OFA: first calls shopify.finerworks.com disconnect API;
 * if it returns success, updates user connections so Shopify has id and data set to null.
 * Expects body: { shop: string, secret: string, account_key: string }
 */
const disconnectShopifyFromOfa = async (req, res) => {
  try {
    logIncomingRequest(log, {
      method: req.method,
      path: req.originalUrl || req.url,
      functionName: 'disconnectShopifyFromOfa',
      accountKey: req.body?.account_key,
      body: req.body,
      query: req.query,
    });
    const { storeName, account_key } = req.body || {};
    if (!storeName) {
      log('disconnectShopifyFromOfa rejected: missing storeName');
      return sendApiError(res, 400, 'Missing required parameters: shop and secret');
    }
    if (!account_key) {
      log('disconnectShopifyFromOfa rejected: missing account_key');
      return sendApiError(res, 400, 'Missing required parameter: account_key');
    }

    const requestedShop = normalizeMyshopifyDomain(storeName);
    if (!requestedShop) {
      return sendApiError(res, 400, 'Invalid storeName. Expected shopname or shopname.myshopify.com');
    }

    // Ownership check BEFORE the remote disconnect: the store must be the Shopify store saved on
    // this account's connection. Otherwise anyone could disconnect any store by name.
    const getInformation = await finerworksService.GET_INFO({ account_key });
    const connections = JSON.parse(JSON.stringify(getInformation?.user_account?.connections || []));
    const shopifyIndex = connections.findIndex((conn) => conn && conn.name === 'Shopify');
    const connectedShop = shopifyIndex === -1 ? null : shopFromConnection(connections[shopifyIndex]);
    if (!connectedShop || connectedShop !== requestedShop) {
      log('disconnectShopifyFromOfa refused: store not connected to account');
      return sendApiError(res, 403, 'This Shopify store is not connected to this account');
    }

    let disconnectResponse;
    try {
      disconnectResponse = await axios.post(
        'https://shopify.finerworks.com/api/disconnect',
        { shop: requestedShop, secret: process.env.SECRET },
        { headers: { 'Content-Type': 'application/json' } }
      );
    } catch (disconnectErr) {
      const errorJson = JSON.stringify({
        level: 'ERROR',
        platform: 'shopify',
        source: 'shopify_api',
        function: 'disconnectShopifyFromOfa',
        storeName: storeName || 'unknown',
        account_key: account_key || 'unknown',
        httpStatus: disconnectErr?.response?.status || null,
        message: `Shopify disconnect API call to shopify.finerworks.com failed: ${disconnectErr?.message || 'Unknown error'}`,
        detail: disconnectErr?.response?.data?.message || null,
        timestamp: new Date().toISOString()
      });
      console.error(errorJson);
      log('Formatted error in disconnectShopifyFromOfa: %s', errorJson);
      throw disconnectErr;
    }
    const success = disconnectResponse?.data?.success === true;
    if (!success) {
      return sendApiError(res, 400, 'Disconnect API did not return success');
    }

    if (shopifyIndex === -1) {
      const noLocalLog = JSON.stringify({
        level: 'INFO',
        platform: 'shopify',
        method: req.method,
        api: req.originalUrl || req.url,
        function: 'disconnectShopifyFromOfa',
        operation: 'Shopify disconnected on remote; no local connection found',
        account_key: account_key || 'unknown',
        result: { storeName, remoteDisconnected: true, localFound: false },
        timestamp: new Date().toISOString()
      });
      console.log(noLocalLog);
      log('Success in disconnectShopifyFromOfa: %s', noLocalLog);
      return res.status(200).json({
        success: true,
        message: 'Shopify disconnected on remote; no Shopify connection found locally',
        connections,
      });
    }

    const disconnectedShopify = {
      name: 'Shopify',
      id: null,
      data: null,
    };
    connections[shopifyIndex] = disconnectedShopify;

    await finerworksService.UPDATE_INFO({
      account_key,
      connections,
    });

    const successLog = JSON.stringify({
      level: 'INFO',
      platform: 'shopify',
      method: req.method,
      api: req.originalUrl || req.url,
      function: 'disconnectShopifyFromOfa',
      operation: 'Shopify disconnected from OFA successfully',
      account_key: account_key || 'unknown',
      result: { storeName, remoteDisconnected: true, localDisconnected: true },
      timestamp: new Date().toISOString()
    });
    console.log(successLog);
    log('Success in disconnectShopifyFromOfa: %s', successLog);
    return res.status(200).json({
      success: true,
      message: 'Shopify disconnected from OFA successfully',
      connections,
    });
  } catch (error) {
    const errorJson = JSON.stringify({
      level: 'ERROR',
      platform: 'shopify',
      source: 'finerworks_api',
      function: 'disconnectShopifyFromOfa',
      account_key: req.body?.account_key || 'unknown',
      storeName: req.body?.storeName || 'unknown',
      httpStatus: error?.response?.status || null,
      message: `Shopify OFA disconnect failed — FinerWorks update error: ${error?.message || 'Unknown error'}`,
      detail: error?.response?.data?.message || null,
      timestamp: new Date().toISOString()
    });
    console.error(errorJson);
    log('Formatted error in disconnectShopifyFromOfa: %s', errorJson);
    return sendApiError(res, error);
  }
};

/* ------------------------------------------------------------------------------------------
 * Shopify expiring offline access tokens
 *
 * Shopify now issues offline access tokens that expire (access token ~1 hour, refresh token
 * 90 days) when the token request carries `expiring=1`. New custom/merchant-created apps must
 * use them from 2026-12-01, and public apps still on non-expiring tokens are delisted from the
 * App Store on 2027-01-01. Spec: shopify.dev/docs/apps/build/authentication-authorization/
 * access-tokens and .../migrate-to-expiring-offline-access-tokens.
 *
 * Refresh: POST https://{shop}/admin/oauth/access_token (form-encoded) with client_id,
 * client_secret, grant_type=refresh_token, refresh_token. Every refresh ROTATES the refresh
 * token, so the new pair must be stored before the old one is used again. A 401 means the
 * refresh token is dead (expired, replaced, revoked or app uninstalled): stop and reconnect.
 *
 * Migration of a legacy non-expiring token: token exchange with subject_token=<old token>,
 * subject_token_type and requested_token_type = offline-access-token, expiring=1. Shopify
 * permanently invalidates the old token, so it only runs when the caller sends migrate: true.
 * ---------------------------------------------------------------------------------------- */

const SHOPIFY_OFFLINE_TOKEN_TYPE = 'urn:shopify:params:oauth:token-type:offline-access-token';
const SHOPIFY_TOKEN_EXCHANGE_GRANT = 'urn:ietf:params:oauth:grant-type:token-exchange';
const SHOP_DOMAIN_RE = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;

function parseConnectionData(raw) {
  if (raw && typeof raw === 'object') return { ...raw };
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (_) {
      return {};
    }
  }
  return {};
}

const isoAfterSeconds = (seconds, now = Date.now()) => {
  const n = Number(seconds);
  return Number.isFinite(n) && n > 0 ? new Date(now + n * 1000).toISOString() : null;
};

/** Normalizes Shopify's token response into the fields kept in the connection's data. */
function tokenFieldsFromShopifyResponse(body, now = Date.now()) {
  return {
    access_token: body.access_token,
    refresh_token: body.refresh_token || null,
    scope: body.scope || null,
    expires_in: body.expires_in ?? null,
    refresh_token_expires_in: body.refresh_token_expires_in ?? null,
    access_token_expires_at: isoAfterSeconds(body.expires_in, now),
    refresh_token_expires_at: isoAfterSeconds(body.refresh_token_expires_in, now),
    token_refreshed_at: new Date(now).toISOString(),
    expiring_token: Boolean(body.refresh_token),
  };
}

async function postShopifyTokenEndpoint(shop, params) {
  return axios.post(`https://${shop}/admin/oauth/access_token`, new URLSearchParams(params).toString(), {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    timeout: 20000,
    validateStatus: () => true,
  });
}

/** Reads the account's connections and the Shopify entry (index + parsed data). */
async function getShopifyConnectionSnapshot(account_key) {
  const getInformation = await finerworksService.GET_INFO({ account_key });
  const connections = Array.isArray(getInformation?.user_account?.connections)
    ? JSON.parse(JSON.stringify(getInformation.user_account.connections))
    : [];
  const idx = connections.findIndex((c) => c && c.name === 'Shopify');
  const connection = idx !== -1 ? connections[idx] : null;
  return { connections, idx, connection, data: parseConnectionData(connection?.data) };
}

/** Writes merged token data back onto the Shopify connection (id + data.access_token stay in step,
 * since resolveShopifyCredentials reads data.access_token before connection.id). */
async function saveShopifyConnectionData(account_key, snapshot, patch) {
  const { connections, idx, connection, data } = snapshot;
  const merged = { ...data, ...patch };
  connections[idx] = {
    ...connection,
    name: 'Shopify',
    id: merged.access_token || connection?.id || null,
    data: JSON.stringify(merged),
  };
  await finerworksService.UPDATE_INFO({ account_key, connections });
  return merged;
}

function shopifyTokenErrorDetail(r) {
  const body = r?.data && typeof r.data === 'object' ? r.data : {};
  return {
    shopifyStatus: r?.status ?? null,
    error: body.error || null,
    error_description: body.error_description || body.errors || null,
  };
}

/**
 * POST /api/shopify/refresh-token
 * Body: account_key (required)
 *   refresh_token (optional) — defaults to the one stored on the Shopify connection.
 *   migrate (optional, boolean) — when the connection only has a legacy non-expiring token,
 *     convert it to an expiring token pair. Shopify invalidates the old token for good.
 *
 * Stores the new access/refresh token pair and their expiry times on the FinerWorks Shopify
 * connection. Never returns the tokens themselves.
 */
const refreshShopifyToken = async (req, res) => {
  const account_key = String(req.body?.account_key || req.body?.accountKey || req.query?.account_key || '').trim();
  try {
    const { valid, error } = validateAccountKey(account_key);
    if (!valid) return sendApiError(res, 400, error?.message || 'Invalid account_key');

    const clientId = process.env.SHOPIFY_CLIENT_ID;
    const clientSecret = process.env.SHOPIFY_CLIENT_SECRET;
    if (!clientId || !clientSecret) {
      return sendApiError(res, 500, 'SHOPIFY_CLIENT_ID / SHOPIFY_CLIENT_SECRET are not configured');
    }

    const snapshot = await getShopifyConnectionSnapshot(account_key);
    if (snapshot.idx === -1 || !snapshot.connection?.id) {
      return sendApiError(res, 404, 'No active Shopify connection found for this account');
    }
    const { storeName, access_token: currentAccessToken } = resolveShopifyCredentials(null, snapshot.connection, snapshot.data);
    const shop = normalizeShopDomain(storeName);
    if (!shop || !SHOP_DOMAIN_RE.test(shop)) {
      return sendApiError(res, 400, 'Shopify connection has no valid shop domain (expected <store>.myshopify.com)');
    }

    const refreshToken = String(req.body?.refresh_token || req.body?.refreshToken || snapshot.data.refresh_token || '').trim();
    const migrate = req.body?.migrate === true || req.body?.migrate === 'true';

    let mode;
    let r;
    if (refreshToken) {
      mode = 'refresh';
      r = await postShopifyTokenEndpoint(shop, {
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      });
    } else if (migrate) {
      if (!currentAccessToken) return sendApiError(res, 400, 'Shopify connection has no access token to migrate');
      mode = 'migrate';
      r = await postShopifyTokenEndpoint(shop, {
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: SHOPIFY_TOKEN_EXCHANGE_GRANT,
        subject_token: currentAccessToken,
        subject_token_type: SHOPIFY_OFFLINE_TOKEN_TYPE,
        requested_token_type: SHOPIFY_OFFLINE_TOKEN_TYPE,
        expiring: '1',
      });
    } else {
      return sendApiError(
        res,
        409,
        'This Shopify connection has no refresh_token: it uses a legacy non-expiring offline token, so there is nothing to refresh. Send "migrate": true to convert it to an expiring token (Shopify invalidates the current token).',
        { shop, expiring_token: false }
      );
    }

    if (r.status === 401 && mode === 'refresh') {
      // Terminal per Shopify: the refresh token is expired, already rotated, revoked, or the app was uninstalled.
      await saveShopifyConnectionData(account_key, snapshot, {
        needs_reauth: true,
        needs_reauth_reason: 'shopify_refresh_token_invalid',
        needs_reauth_at: new Date().toISOString(),
      }).catch((e) => log('refreshShopifyToken: failed to flag needs_reauth: %s', e?.message));
      console.error(JSON.stringify({
        level: 'ERROR', platform: 'shopify', source: 'shopify_api', function: 'refreshShopifyToken',
        account_key, shop, httpStatus: 401, message: 'Shopify refresh token is no longer valid; merchant must reconnect',
        detail: shopifyTokenErrorDetail(r), timestamp: new Date().toISOString(),
      }));
      return sendApiError(res, 401, 'Shopify refresh token is no longer valid. The merchant must reconnect Shopify.', { shop, needs_reauth: true, ...shopifyTokenErrorDetail(r) });
    }

    if (r.status < 200 || r.status >= 300 || !r.data?.access_token) {
      const status = r.status >= 400 && r.status < 500 ? r.status : 502;
      console.error(JSON.stringify({
        level: 'ERROR', platform: 'shopify', source: 'shopify_api', function: 'refreshShopifyToken',
        account_key, shop, mode, httpStatus: r.status, message: `Shopify token ${mode} failed`,
        detail: shopifyTokenErrorDetail(r), timestamp: new Date().toISOString(),
      }));
      return sendApiError(res, status, `Shopify token ${mode} failed`, { shop, mode, ...shopifyTokenErrorDetail(r) });
    }

    const tokenFields = tokenFieldsFromShopifyResponse(r.data);
    const saved = await saveShopifyConnectionData(account_key, snapshot, {
      ...tokenFields,
      // A refresh response always carries a new refresh token; keep the old one only if it somehow doesn't.
      refresh_token: tokenFields.refresh_token || refreshToken || null,
      needs_reauth: false,
      needs_reauth_reason: null,
      needs_reauth_at: null,
    });

    const result = {
      shop,
      mode,
      expiring_token: Boolean(saved.refresh_token),
      access_token_expires_at: saved.access_token_expires_at,
      refresh_token_expires_at: saved.refresh_token_expires_at,
      scope: saved.scope,
    };
    console.log(JSON.stringify({
      level: 'INFO', platform: 'shopify', method: req.method, api: req.originalUrl || req.url,
      function: 'refreshShopifyToken',
      operation: mode === 'migrate' ? 'Shopify token migrated to expiring offline token' : 'Shopify access token refreshed successfully',
      account_key, result, timestamp: new Date().toISOString(),
    }));
    return res.status(200).json({
      success: true,
      message: mode === 'migrate' ? 'Shopify token migrated to an expiring offline token' : 'Shopify token refreshed successfully',
      ...result,
    });
  } catch (err) {
    console.error(JSON.stringify({
      level: 'ERROR', platform: 'shopify', source: err?.config?.url?.includes('myshopify.com') ? 'shopify_api' : 'finerworks_api',
      function: 'refreshShopifyToken', account_key: account_key || 'unknown', httpStatus: err?.response?.status || null,
      message: `Shopify token refresh failed: ${err?.message || 'Unknown error'}`, timestamp: new Date().toISOString(),
    }));
    return sendApiError(res, err);
  }
};

module.exports = {
  handleShopifyAuth,
  handleShopifyCallback,
  handleShopifyInstall,
  handleShopifyDisconnect,
  disconnectShopifyFromOfa,
  refreshShopifyToken,
};
