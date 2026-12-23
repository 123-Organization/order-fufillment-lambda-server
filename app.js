const express = require('express');
const app = express();
const cors = require('cors');
require('dotenv').config();
const http = require('http');
const { handleWixAppInstanceInstalled } = require('./src/controllers/wix-webhooks');
const { handleWixOAuthCallback } = require('./src/controllers/wix-auth');
const { handleWixOrderCreateWebhook } = require('./src/controllers/wix-order-create-webhook');
const optionalAccountKeyValidator = require('./src/middleware/optional-account-key-validator');
const asyncHandler = require('./src/middleware/async-handler');
const { errorHandler, notFoundHandler } = require('./src/middleware/error-handler');
const debug = require('debug');
const log = debug('app:appIndex');

function registerProcessErrorHooks() {
  process.on('unhandledRejection', (reason) => {
    log('Unhandled promise rejection: %s', reason?.message || reason);
    if (process.env.NODE_ENV !== 'production' && reason?.stack) {
      log(reason.stack);
    }
  });
  process.on('uncaughtException', (err) => {
    log('Uncaught exception: %s', err?.message || err);
    if (err?.stack) log(err.stack);
  });
}

registerProcessErrorHooks();
app.use(cors({
  origin: '*', // Allow requests from this origin
  methods: ['*'], // Allow only specified methods
  allowedHeaders: ['*'], // Allow only specified headers
  credentials: true // Allow credentials (e.g., cookies)
}));
app.options('*', cors());

// Wix app webhooks (e.g. App installed) and POST /wix/oauth/callback when used as that webhook send a
// signed JWT as the raw body (not JSON). If express.json() runs first, parsing fails. Use text first.
const wixJwtBodyRouter = express.Router();
const wixJwtText = express.text({ type: '*/*', limit: '512kb' });
wixJwtBodyRouter.use(optionalAccountKeyValidator);
wixJwtBodyRouter.post('/wix/webhooks/app-instance-installed', wixJwtText, asyncHandler(handleWixAppInstanceInstalled));
wixJwtBodyRouter.post('/wix/oauth/callback', wixJwtText, asyncHandler(handleWixOAuthCallback));
wixJwtBodyRouter.post('/webhooks/wix/order-create', wixJwtText, asyncHandler(handleWixOrderCreateWebhook));
app.use('/api', wixJwtBodyRouter);

// Default body-parser limit (100kb) is too small for bulk order submission — a batch of
// 50+ orders (each with a recipient and line items) can cross it, so requests were being
// rejected before ever reaching the route handler. Raised to comfortably cover large batches.
// The `verify` hook keeps the exact request bytes on req.rawBody: Shopify webhook signatures
// (X-Shopify-Hmac-Sha256, checked by requireShopifyWebhookHmac) are computed over the raw body,
// not the re-serialized JSON.
app.use(express.json({ limit: '5mb', verify: (req, res, buf) => { req.rawBody = buf; } }));
app.use(express.urlencoded({ extended: true, limit: '5mb' }));
const apiRoutes = require('./src/controllers/routes');
const server = http.createServer(app);
app.use('/api', optionalAccountKeyValidator);
app.use('/api', apiRoutes);
// Registered before notFoundHandler so it's actually reachable — app.use() below is a
// catch-all for every method/path and always responds, so anything registered after it
// (as this route previously was) never runs.
app.get('/', (req, res) => {
  log('Incoming request: GET / (root health check)');
  res.send('File Management App will run on this port');
});
app.use(notFoundHandler);
app.use(errorHandler);
module.exports = server;
