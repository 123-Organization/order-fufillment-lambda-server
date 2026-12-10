
const finerworksService = require("../helpers/finerworks-service");
const debug = require("debug");
const log = debug("app:uploadOrders");
const Joi = require("joi");
const { logIncomingRequest, redactAndTruncate } = require("../helpers/request-log");
log("Upload order");


const recipientSchema = Joi.object({
  country_code: Joi.string().length(2).required().label("Country Code"), // ISO 3166-1 alpha-2
  company_name: Joi.string().allow("").optional().label("Company Name"),
  first_name: Joi.string().min(1).max(100).required().label("First Name"),
  last_name: Joi.string().min(1).max(100).required().label("Last Name"),
  address_1: Joi.string().min(1).max(255).required().label("Address 1"),
  address_2: Joi.string().allow("").optional().label("Address 2"),
  address_3: Joi.string().allow("").optional().label("Address 3"),
  city: Joi.string().min(1).max(100).required().label("City"),
  state: Joi.string().min(1).max(100).optional().label("State"),
  state_code: Joi.string().length(2)
    .when('country_code', {
      is: Joi.string().valid('US').insensitive(),
      then: Joi.required(),
      otherwise: Joi.optional().allow("", null)
    })
    .required(),
  province: Joi.string()
    .when('country_code', {
      is: Joi.string().valid(Joi.not('US')).insensitive(),
      then: Joi.required(),
      otherwise: Joi.optional().allow("", null)
    })
    .optional(),
  zip_postal_code: Joi.string().required().allow("").label("ZIP/Postal Code"),
  phone: Joi.string().allow("", null).label("Phone Number"),
  email: Joi.string().allow("", null).optional().label("email"),
  address_order_po: Joi.string().allow("").optional().label("Address order po"),


});
// # region Validate order schema
const guidRegex =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Define the validation schema
// const ordersSchema = Joi.object({
//   accountId: Joi.number().required(),
//   payment_token: Joi.string().required(),
//   orders: Joi.array()
//     .items(
//       Joi.object({
//         order_po: Joi.string().required(),
//         order_key: Joi.string(),
//         shipping_code: Joi.string().max(2).required(),
//         ship_by_date: Joi.string().allow(""),
//         gift_message: Joi.string().allow(""),
//         test_mode: Joi.boolean().required(),
//         order_status: Joi.string().allow(""),
//         customs_tax_info: Joi.object({
//           tax_id: Joi.string().max(50).allow(""),
//           tax_type: Joi.number().valid(0, 1, 2),
//         }),
//         webhook_order_status_url: Joi.string().allow(""),
//         document_url: Joi.string().max(200).allow(""),
//         acct_number_ups: Joi.string().max(50).allow(""),
//         acct_number_fedex: Joi.string().max(50).allow(""),
//         custom_data_1: Joi.string().max(255).allow(""),
//         custom_data_2: Joi.string().max(255).allow(""),
//         custom_data_3: Joi.string().max(255).allow(""),
//         recipient: Joi.object({
//           first_name: Joi.string().required(),
//           last_name: Joi.string().required(),
//           company_name: Joi.string().allow(""),
//           address_1: Joi.string().required(),
//           address_2: Joi.string().allow(""),
//           address_3: Joi.string().allow(""),
//           city: Joi.string(),
//           state_code: Joi.string().length(2).required(),
//           province: Joi.string().allow("").optional(),
//           zip_postal_code: Joi.number().required(),
//           country_code: Joi.string().length(2).required(),
//           phone: Joi.string().allow(""),
//           email: Joi.string().email(),
//           address_order_po: Joi.string().allow(""),
//         }),
//         order_items: Joi.array()
//           .items(
//             Joi.object({
//               product_order_po: Joi.string().allow(""),
//               product_qty: Joi.number(),
//               product_sku: Joi.string(),
//               product_code: Joi.string(),
//               product_image: Joi.object({
//                 pixel_width: Joi.number(),
//                 pixel_height: Joi.number(),
//                 product_url_file: Joi.string().required(),
//                 product_url_thumbnail: Joi.string().required(),
//                 library_file: Joi.object({
//                   id: Joi.number(),
//                   guid: Joi.string().regex(guidRegex),
//                   title: Joi.string().allow(""),
//                   description: Joi.string().allow(""),
//                   file_name: Joi.string().required(),
//                   file_size: Joi.number().required(),
//                   thumbnail_file_name: Joi.string().required(),
//                   preview_file_name: Joi.string().required(),
//                   hires_file_name: Joi.string().required(),
//                   public_thumbnail_uri: Joi.string().uri().required(),
//                   public_preview_uri: Joi.string().uri().required(),
//                   private_hires_uri: Joi.string().uri().required(),
//                   personal_gallery_title: Joi.string().allow(""),
//                   members_gallery_category: Joi.string().allow(""),
//                   pix_w: Joi.number().required(),
//                   pix_h: Joi.number().required(),
//                   date_added: Joi.string().allow(""),
//                   date_expires: Joi.string().allow(""),
//                   active: Joi.boolean(),
//                   products: Joi.array().items(
//                     Joi.object({
//                       monetary_format: Joi.string().allow(""),
//                       quantity: Joi.number(),
//                       quantity_in_stock: Joi.number(),
//                       sku: Joi.string().allow(""),
//                       product_code: Joi.string().allow(""),
//                       price_details: Joi.object({
//                         product_qty: Joi.number(),
//                         product_sku: Joi.string(),
//                         product_code: Joi.string(),
//                         product_price: Joi.number(),
//                         add_frame_price: Joi.number(),
//                         product_price: Joi.number().precision(2),
//                         add_frame_price: Joi.number().precision(2),
//                         add_mat_1_price: Joi.number().precision(2),
//                         add_mat_2_price: Joi.number().precision(2),
//                         add_glazing_price: Joi.number().precision(2),
//                         add_color_correct_price: Joi.number().precision(2),
//                         total_price: Joi.number().precision(2),
//                         info: Joi.string(),
//                       }),
//                       per_item_price: Joi.number().precision(2),
//                       total_price: Joi.number().precision(2),
//                       asking_price: Joi.number().precision(2),
//                       name: Joi.string().allow(""),
//                       description_short: Joi.string().allow(""),
//                       description_long: Joi.string().allow(""),
//                       image_url_1: Joi.string().uri(),
//                       image_url_2: Joi.string().uri(),
//                       image_url_3: Joi.string().uri(),
//                       image_url_4: Joi.string().uri(),
//                       image_url_5: Joi.string().uri(),
//                       image_guid: Joi.string().regex(guidRegex),
//                       product_size: Joi.object({
//                         width: Joi.number().precision(2),
//                         height: Joi.number().precision(2),
//                         depth: Joi.number().precision(2),
//                         ounces: Joi.number().precision(2),
//                         cubic_volume: Joi.number().precision(2),
//                         is_rigid: Joi.boolean(),
//                       }),
//                       third_party_integrations: Joi.object({
//                         etsy_product_id: Joi.any().allow(null),
//                         shopify_product_id: Joi.any().allow(null),
//                         shopify_variant_id: Joi.any().allow(null),
//                         squarespace_product_id: Joi.any().allow(null),
//                         squarespace_variant_id: Joi.any().allow(null),
//                         wix_inventory_id: Joi.any().allow(null),
//                         wix_product_id: Joi.any().allow(null),
//                         wix_variant_id: Joi.any().allow(null),
//                         woocommerce_product_id: Joi.any().allow(null),
//                         woocommerce_variant_id: Joi.any().allow(null),
//                       }),
//                     })
//                   ),
//                 }),
//               }),
//               template: Joi.object({
//                 id: Joi.string().regex(guidRegex).required(),
//                 thumbnail_url: Joi.string().uri().required(),
//                 product_code: Joi.string().uri().required(),
//               }),
//               product_guid: Joi.string().regex(guidRegex),
//               custom_data_1: Joi.string().allow(""),
//               custom_data_2: Joi.string().allow(""),
//               custom_data_3: Joi.string().allow(""),
//               product_title: Joi.string().optional(),
//             })
//           )
//           .required(),
//       })
//     )
//     .required(),
// });

const ordersSchema = Joi.object({
  accountId: Joi.number().required(),
  payment_token: Joi.string().optional(),
  account_key: Joi.string().optional(),
  validate_only: Joi.boolean().required(),  // Added validate_only field
  orders: Joi.array()
    .items(
      Joi.object({
        order_po: Joi.string().required(),
        order_key: Joi.string().optional(),
        shipping_code: Joi.string().max(2).required(),
        ship_by_date: Joi.string().optional().allow(""),
        gift_message: Joi.string().optional().allow(""),
        test_mode: Joi.boolean().optional().required(),
        order_status: Joi.string().optional().allow(""),
        customs_tax_info: Joi.object({
          tax_id: Joi.string().max(50).optional().allow(""),
          tax_type: Joi.number().valid(0, 1, 2).optional(),
        }).optional(),
        webhook_order_status_url: Joi.string().optional().allow(""),
        document_url: Joi.string().max(200).optional().allow(""),
        acct_number_ups: Joi.string().max(50).optional().allow(""),
        acct_number_fedex: Joi.string().max(50).optional().allow(""),
        custom_data_1: Joi.string().max(255).optional().allow(""),
        custom_data_2: Joi.string().max(255).optional().allow(""),
        custom_data_3: Joi.string().max(255).optional().allow(""),
        recipient: Joi.object({
          first_name: Joi.string().required(),
          last_name: Joi.string().required(),
          company_name: Joi.string().optional().allow(""),
          address_1: Joi.string().required(),
          address_2: Joi.string().optional().allow(""),
          address_3: Joi.string().optional().allow(""),
          city: Joi.string().optional(),
          state_code: Joi.string().length(2)
            .when('country_code', {
              is: Joi.string().valid('US').insensitive(),
              then: Joi.required(),
              otherwise: Joi.optional().allow("")
            })
            .required(),
          province: Joi.string()
            .when('country_code', {
              is: Joi.string().valid(Joi.not('US')).insensitive(),
              then: Joi.required(),
              otherwise: Joi.optional().allow("")
            })
            .optional(),
          zip_postal_code: Joi.string().required(),
          country_code: Joi.string().length(2).required(),
          phone: Joi.alternatives().try(Joi.string(), Joi.number()).optional().allow(""),
          email: Joi.string().email().optional(),
          address_order_po: Joi.string().optional().allow(""),
        }).required(),
        order_items: Joi.array()
          .items(
            Joi.object({
              product_order_po: Joi.string().optional().allow(""),
              product_qty: Joi.number().required(),
              product_sku: Joi.string().optional(),
              product_code: Joi.string().optional(),
              product_cropping: Joi.string()
                .valid('crop', 'fit')
                .optional()
                .allow(""),
              product_image: Joi.object({
                pixel_width: Joi.number().optional(),
                pixel_height: Joi.number().optional(),
                product_url_file: Joi.string().optional().allow(""),
                product_url_thumbnail: Joi.string().optional().allow(""),
                library_file: Joi.object({
                  id: Joi.number().optional(),
                  guid: Joi.string().regex(guidRegex).optional(),
                  title: Joi.string().optional().allow(""),
                  description: Joi.string().optional().allow(""),
                  file_name: Joi.string().optional(),
                  file_size: Joi.number().optional(),
                  thumbnail_file_name: Joi.string().optional(),
                  preview_file_name: Joi.string().optional(),
                  hires_file_name: Joi.string().optional(),
                  public_thumbnail_uri: Joi.string().uri().optional(),
                  public_preview_uri: Joi.string().uri().optional(),
                  private_hires_uri: Joi.string().uri().optional(),
                  personal_gallery_title: Joi.string().optional().allow(""),
                  members_gallery_category: Joi.string().optional().allow(""),
                  pix_w: Joi.number().optional(),
                  pix_h: Joi.number().optional(),
                  date_added: Joi.string().optional().allow(""),
                  date_expires: Joi.string().optional().allow(""),
                  active: Joi.boolean().optional(),
                  products: Joi.array().items(
                    Joi.object({
                      monetary_format: Joi.string().optional().allow(""),
                      quantity: Joi.number().optional(),
                      quantity_in_stock: Joi.number().optional(),
                      sku: Joi.string().optional().allow(""),
                      product_code: Joi.string().optional().allow(""),
                      price_details: Joi.object({
                        product_qty: Joi.number().optional(),
                        product_sku: Joi.string().optional(),
                        product_code: Joi.string().optional(),
                        product_price: Joi.number().precision(2).optional(),
                        add_frame_price: Joi.number().precision(2).optional(),
                        add_mat_1_price: Joi.number().precision(2).optional(),
                        add_mat_2_price: Joi.number().precision(2).optional(),
                        add_glazing_price: Joi.number().precision(2).optional(),
                        add_color_correct_price: Joi.number().precision(2).optional(),
                        total_price: Joi.number().precision(2).optional(),
                        info: Joi.string().optional(),
                      }).optional(),
                      per_item_price: Joi.number().precision(2).optional(),
                      total_price: Joi.number().precision(2).optional(),
                      asking_price: Joi.number().precision(2).optional(),
                      name: Joi.string().optional().allow(""),
                      description_short: Joi.string().optional().allow(""),
                      description_long: Joi.string().optional().allow(""),
                      image_url_1: Joi.string().uri().optional(),
                      image_url_2: Joi.string().uri().optional(),
                      image_url_3: Joi.string().uri().optional(),
                      image_url_4: Joi.string().uri().optional(),
                      image_url_5: Joi.string().uri().optional(),
                      image_guid: Joi.string().regex(guidRegex).optional(),
                      product_size: Joi.object({
                        width: Joi.number().precision(2).optional(),
                        height: Joi.number().precision(2).optional(),
                        depth: Joi.number().precision(2).optional(),
                        ounces: Joi.number().precision(2).optional(),
                        cubic_volume: Joi.number().precision(2).optional(),
                        is_rigid: Joi.boolean().optional(),
                      }).optional(),
                      third_party_integrations: Joi.object({
                        etsy_product_id: Joi.any().optional().allow(null),
                        shopify_product_id: Joi.any().optional().allow(null),
                        shopify_variant_id: Joi.any().optional().allow(null),
                        square_product_id: Joi.any().optional().allow(null),
                        square_variant_id: Joi.any().optional().allow(null),
                        squarespace_product_id: Joi.any().optional().allow(null),
                        squarespace_variant_id: Joi.any().optional().allow(null),
                        wix_inventory_id: Joi.any().optional().allow(null),
                        wix_product_id: Joi.any().optional().allow(null),
                        wix_variant_id: Joi.any().optional().allow(null),
                        woocommerce_product_id: Joi.any().optional().allow(null),
                        woocommerce_variant_id: Joi.any().optional().allow(null),
                      }).optional(),
                    })
                  ).optional(),
                }).optional(),
              }).optional(),
              template: Joi.object({
                id: Joi.string().regex(guidRegex).required(),
                thumbnail_url: Joi.string().uri().required(),
                product_code: Joi.string().uri().required(),
              }).optional(),
              product_guid: Joi.string().regex(guidRegex).optional(),
              custom_data_1: Joi.string().optional().allow(""),
              custom_data_2: Joi.string().optional().allow(""),
              custom_data_3: Joi.string().optional().allow(""),
              product_title: Joi.string().optional().allow(""),
            })
          )
          .required(),
      })
    )
    .required(),
});



// Middleware for validation
exports.validateSubmitOrders = async (req, res, next) => {
  logIncomingRequest(log, {
    method: req.method,
    path: req.originalUrl || req.url,
    functionName: 'validateSubmitOrders',
    accountKey: req.body?.account_key,
    body: req.body,
    query: req.query,
  });
  const { error, value } = ordersSchema.validate(req.body);
  if (error) {
    log('validateSubmitOrders rejected: %s', error.details[0].message);
    return res.status(400).json({
      statusCode: 400,
      status: false,
      message: error.details[0].message,
    });
  }
  req.body = value;
  next();
};


exports.updateOrder = async (req, res) => {
  try {
    logIncomingRequest(log, {
      method: req.method,
      path: req.originalUrl || req.url,
      functionName: 'updateOrder',
      accountKey: req.body?.account_key,
      body: req.body,
      query: req.query,
    });
    const reqBody = JSON.parse(JSON.stringify(req.body));

    const { error } = recipientSchema.validate(reqBody?.orders?.[0]?.recipient);
    if (error) {
      log('updateOrder rejected: %s', error.details[0].message);
      return res.status(400).json({
        statusCode: 400,
        status: false,
        message: `Validation error: ${error.details[0].message}`,
      });
    }
    if (!reqBody || !reqBody?.accountId) {
      log('updateOrder rejected: missing accountId');
      return res.status(400).json({
        statusCode: 400,
        status: false,
        message: "Bad request. This request should contain account ID",
      });
    }

    const account_key = reqBody.account_key || reqBody.payment_token || null;
    if (!account_key) {
      log('updateOrder rejected: missing account_key');
      return res.status(400).json({
        statusCode: 400,
        status: false,
        message: "Bad request. This request should contain account_key",
      });
    }

    const orders = reqBody.orders;
    if (!orders?.length) {
      return res.status(400).json({
        statusCode: 400,
        status: false,
        message: "Bad request. This request should contain orders",
      });
    }

    for (const order of orders) {
      log('Order come to update', order.orderFullFillmentId);
      if (!order.orderFullFillmentId) {
        return res.status(400).json({
          statusCode: 400,
          status: false,
          message: "Bad request. Each order must include orderFullFillmentId",
        });
      }

      const selectOrderIds = {
        ids: [order.orderFullFillmentId],
        account_key,
      };
      console.log("selectOrderIds=================>>>>>>>>>>>", selectOrderIds);
      const orderStatusData = await finerworksService.LIST_PENDING_ORDERS(
        selectOrderIds
      );
      console.log("orderStatusData===============", orderStatusData);
      log('list_pending_orders for updateOrder', JSON.stringify(orderStatusData));

      const pendingOrders = Array.isArray(orderStatusData?.orders)
        ? orderStatusData.orders
        : [];
      if (!orderStatusData?.status?.success || pendingOrders.length === 0) {
        return res.status(400).json({
          statusCode: 400,
          status: false,
          message: "Bad request. Request does't contain valid fullfillment app ID",
        });
      }

      const orderToSave = prepareOrderForPendingSave(order);
      const savePayload = {
        orders: [sanitizeOrderStringsForFinerWorks(orderToSave)],
        source: orderToSave.source || "web",
        account_key,
      };
      console.log("savePayload======", JSON.stringify(savePayload));
      log("save_pending_orders payload for updateOrder %s", JSON.stringify(savePayload));
      const saveData = await finerworksService.SAVE_PENDING_ORDERS(savePayload);
      log("save_pending_orders response for updateOrder %s", JSON.stringify(saveData));
      if (!saveData?.status?.success) {
        return res.status(400).json({
          statusCode: 400,
          status: false,
          message: "Something went wrong!",
        });
      }
      log(`Order with ${order.orderFullFillmentId} has been successfully updated`);
    }

    const successLog = JSON.stringify({
      level: 'INFO',
      platform: 'finerworks',
      method: req.method,
      api: req.originalUrl || req.url,
      function: 'updateOrder',
      operation: 'Orders updated successfully',
      account_key: account_key || 'unknown',
      result: { count: orders?.length || 0 },
      timestamp: new Date().toISOString()
    });
    console.log(successLog);
    log('Success in updateOrder: %s', successLog);
    res.status(200).json({
      statusCode: 200,
      status: true,
      message: "Orders have been successfully updated",
      data: orders,
    });
  } catch (err) {
    log('error is', JSON.stringify(err), err);
    const isFinerworksError = err?.response?.config?.url?.includes('finerworks.com') || err?.config?.url?.includes('finerworks.com');
    const errorJson = JSON.stringify({
      level: 'ERROR',
      platform: 'finerworks',
      source: isFinerworksError ? 'finerworks_api' : 'lambda',
      function: 'updateOrder',
      account_key: req.body?.account_key || 'unknown',
      httpStatus: err?.response?.status || null,
      message: `Failed to update order: ${err?.message || 'Unknown error'}`,
      detail: err?.response?.data?.message || err?.response?.data?.error || null,
      timestamp: new Date().toISOString()
    });
    console.error(errorJson);
    log('Formatted error in updateOrder: %s', errorJson);
    res.status(400).json({
      statusCode: 400,
      status: false,
      message: "An error occurred while updating the order",
    });
  }
}



/** Validate Orders
 *
 * @param {*} req
 * @param {*} res
 */
exports.validateOrders = async (req, res) => {
  try {
    logIncomingRequest(log, {
      method: req.method,
      path: req.originalUrl || req.url,
      functionName: 'validateOrders',
      accountKey: req.body?.account_key,
      body: req.body,
      query: req.query,
    });
    const reqBody = JSON.parse(JSON.stringify(req.body));
    if (!reqBody || !reqBody.orders) {
      log('validateOrders rejected: missing orders');
      res.status(400).json({
        statusCode: 400,
        status: false,
        message: "Bad Request",
      });
    } else {
      const orders = reqBody.orders;
      const consolidatedOrdersData = consolidateOrderItems(orders);
      const payloadToBeSubmitted = {
        orders: consolidatedOrdersData.orders,
        payment_token: reqBody.payment_token,
        validate_only: true,
        account_key: reqBody.account_key
      };
      log('validateOrders payload to FinerWorks: %s', redactAndTruncate(payloadToBeSubmitted));
      const submitOrders = await finerworksService.SUBMIT_ORDERS(
        payloadToBeSubmitted
      );
      if (submitOrders) {
        const successLog = JSON.stringify({
          level: 'INFO',
          platform: 'finerworks',
          method: req.method,
          api: req.originalUrl || req.url,
          function: 'validateOrders',
          operation: 'Orders validated successfully',
          account_key: req.body?.account_key || 'unknown',
          result: { count: orders?.length || 0 },
          timestamp: new Date().toISOString()
        });
        console.log(successLog);
        log('Success in validateOrders: %s', successLog);
        res.status(200).json({
          statusCode: 200,
          status: true,
          message: "Orders have been validated successfully",
          data: submitOrders,
        });
      }
    }
  } catch (err) {
    const errorMessage = err.response.data;
    console.log("errorMessage", JSON.stringify(errorMessage));
    const isFinerworksError = err?.response?.config?.url?.includes('finerworks.com') || err?.config?.url?.includes('finerworks.com');
    const errorJson = JSON.stringify({
      level: 'ERROR',
      platform: 'finerworks',
      source: isFinerworksError ? 'finerworks_api' : 'lambda',
      function: 'validateOrders',
      account_key: req.body?.account_key || 'unknown',
      httpStatus: err?.response?.status || null,
      message: `Failed to validate orders: ${err?.message || 'Unknown error'}`,
      detail: err?.response?.data?.message || err?.response?.data?.error || null,
      timestamp: new Date().toISOString()
    });
    console.error(errorJson);
    log('Formatted error in validateOrders: %s', errorJson);
    const getErrorReason = Object.keys(errorMessage.ModelState)[0];
    const finalMessage = errorMessage.ModelState[getErrorReason][0];
    res.status(400).json({
      statusCode: 400,
      status: false,
      message: finalMessage,
    });
  }
};

exports.uploadOrdersToLocalDatabaseFromExcel = async (req, res) => {
  try {
    logIncomingRequest(log, {
      method: req.method,
      path: req.originalUrl || req.url,
      functionName: 'uploadOrdersToLocalDatabaseFromExcel',
      accountKey: req.body?.account_key,
      body: req.body,
      query: req.query,
    });
    const reqBody = JSON.parse(JSON.stringify(req.body));
    if (!reqBody?.orders) {
      log('uploadOrdersToLocalDatabaseFromExcel rejected: missing orders');
      res.status(400).json({
        statusCode: 400,
        status: false,
        message: "Bad Request. Orders are required.",
      });
    } else {
      const ordersToBeSubmitted = reqBody.orders;
      const consolidatedOrdersData = consolidateOrderItems(ordersToBeSubmitted);
      const payloadToBeSubmitted = {
        orders: consolidatedOrdersData.orders,
        validate_only: false,
        payment_token: reqBody.payment_token,
      };
      const { orders } = payloadToBeSubmitted;
      // FinerWorks rejects an order without a recipient name. Missing first/last name halves are
      // filled in before saving (ensureRecipientNameValidForSave); an order with no name and no
      // company name can't be fixed, so reject the request up front, before anything is saved.
      const ordersWithoutRecipientName = findOrdersWithoutRecipientName(orders);
      if (ordersWithoutRecipientName.length) {
        log('rejected: recipient name missing for order_po %s', ordersWithoutRecipientName.join(', '));
        return res.status(400).json({
          statusCode: 400,
          status: false,
          message: `Recipient name is required. Missing for order(s): ${ordersWithoutRecipientName.join(', ')}`,
          invalid_order_pos: ordersWithoutRecipientName,
        });
      }
      // Skip orders that already exist in FinerWorks, checked against BOTH real/submitted orders
      // (list_orders, filtered by the payload's order_pos) and staged/pending orders
      // (list_pending_orders). The two lookups are independent, so run them in parallel. Matched by
      // order_po. account_key comes from payment_token for this endpoint, account_key as fallback.
      const orderPosToCheck = orders.map((o) => o.order_po).filter(Boolean);
      const existingRealOrderPos = new Set();
      const existingPendingOrderPos = new Set();
      if (orderPosToCheck.length) {
        const accountKeyForLookup = reqBody.account_key || null;
        const [listOrdersResult, listPendingResult] = await Promise.allSettled([
          finerworksService.LIST_ORDERS({
            account_key: accountKeyForLookup,
            order_pos: orderPosToCheck,
          }),
          finerworksService.LIST_PENDING_ORDERS({
            account_key: accountKeyForLookup,
          }),
        ]);
        console.log("listOrdersResult=============>>>>>", listOrdersResult);
        console.log("listPendingResult=============>>>>", listPendingResult);

        if (listOrdersResult.status === "fulfilled") {
          for (const o of (Array.isArray(listOrdersResult.value?.orders) ? listOrdersResult.value.orders : [])) {
            existingRealOrderPos.add(String(o.order_po));
          }
        } else {
          log("list_orders lookup failed; proceeding without that check: %s", listOrdersResult.reason?.message);
        }

        if (listPendingResult.status === "fulfilled") {
          for (const o of (Array.isArray(listPendingResult.value?.orders) ? listPendingResult.value.orders : [])) {
            existingPendingOrderPos.add(String(o.order_po));
          }
        } else {
          log("list_pending_orders lookup failed; proceeding without that check: %s", listPendingResult.reason?.message);
        }
      }
      console.log("existingRealOrderPos=====>>>", existingRealOrderPos, "existingPendingOrderPos=====>>>", existingPendingOrderPos);
      const importedOrderPos = [];
      const skippedAlreadySubmittedOrderPos = [];
      const skippedAlreadyPendingOrderPos = [];
      for (const order of orders) {
        //console.log("order.order_items[0]?.image_url_1", order.order_items[0]?.product_url_thumbnail)
        order.source = "excel"
        console.log("order===========>>>>", order);
        order.createdAt = new Date();
        order.submittedAt = null;
        if (Array.isArray(order.order_items)) {
          for (const item of order.order_items) {
            item.product_guid = generateGUID();
            const sku = item.product_sku != null ? String(item.product_sku).trim() : '';
            if (!sku.toUpperCase().startsWith('AP')) {
              if (!item.product_image) {
                item.product_image = {};
              }
              const fileUrl = item.product_image.product_url_file;
              const thumbUrl = item.product_image.product_url_thumbnail;
              if (fileUrl == null || String(fileUrl).trim() === '') {
                item.product_image.product_url_file = 'https://via.placeholder.com/150';
              }
              if (thumbUrl == null || String(thumbUrl).trim() === '') {
                item.product_image.product_url_thumbnail = 'https://via.placeholder.com/150';
              }
            }
          }
        }
        const orderPoKey = String(order.order_po);
        if (existingRealOrderPos.has(orderPoKey)) {
          log("Skipping order_po %s — already exists as a submitted order in FinerWorks", order.order_po);
          skippedAlreadySubmittedOrderPos.push(order.order_po);
          continue;
        }
        if (existingPendingOrderPos.has(orderPoKey)) {
          log("Skipping order_po %s — already staged as a pending order in FinerWorks", order.order_po);
          skippedAlreadyPendingOrderPos.push(order.order_po);
          continue;
        }

        ensureOrderItemsValidForSave(order);
        ensureRecipientNameValidForSave(order);
        ensureValidOrderKey(order);
        const savePayload = {
          orders: [sanitizeOrderStringsForFinerWorks(order)],
          source: 'excel',
          account_key: reqBody.account_key || null,
        };
        console.log("savePayload=======>>>>", savePayload)
        log("save_pending_orders payload for the creation of the order", JSON.stringify(savePayload));
        const saveData = await finerworksService.SAVE_PENDING_ORDERS(savePayload);
        log("Response after save_pending_orders", JSON.stringify(saveData));
        order.orderFullFillmentId = extractSavedPendingOrderId(saveData);
        importedOrderPos.push(order.order_po);
      }
      const successLog = JSON.stringify({
        level: 'INFO',
        platform: 'finerworks',
        method: req.method,
        api: req.originalUrl || req.url,
        function: 'uploadOrdersToLocalDatabaseFromExcel',
        operation: 'Excel orders uploaded to local database successfully',
        account_key: reqBody?.account_key || 'unknown',
        result: {
          count: orders?.length || 0,
          imported: importedOrderPos.length,
          skippedAlreadySubmitted: skippedAlreadySubmittedOrderPos.length,
          skippedAlreadyPending: skippedAlreadyPendingOrderPos.length,
        },
        timestamp: new Date().toISOString()
      });
      console.log(successLog);
      log('Success in uploadOrdersToLocalDatabaseFromExcel: %s', successLog);
      res.status(200).json({
        statusCode: 200,
        status: true,
        message: `Orders processed: ${importedOrderPos.length} imported, ${skippedAlreadySubmittedOrderPos.length} skipped (already a submitted order), ${skippedAlreadyPendingOrderPos.length} skipped (already pending)`,
        data: orders,
        imported_order_pos: importedOrderPos,
        skipped_already_submitted_order_pos: skippedAlreadySubmittedOrderPos,
        skipped_already_pending_order_pos: skippedAlreadyPendingOrderPos,
      });
    }
  } catch (err) {
    console.log('error is', JSON.stringify(err), err);
    const isFinerworksError = err?.response?.config?.url?.includes('finerworks.com') || err?.config?.url?.includes('finerworks.com');
    const errorJson = JSON.stringify({
      level: 'ERROR',
      platform: 'finerworks',
      source: isFinerworksError ? 'finerworks_api' : 'lambda',
      function: 'uploadOrdersToLocalDatabaseFromExcel',
      account_key: req.body?.account_key || 'unknown',
      httpStatus: err?.response?.status || null,
      message: `Failed to upload orders from Excel: ${err?.message || 'Unknown error'}`,
      detail: err?.response?.data?.message || err?.response?.data?.error || null,
      timestamp: new Date().toISOString()
    });
    console.error(errorJson);
    log('Formatted error in uploadOrdersToLocalDatabaseFromExcel: %s', errorJson);
    res.status(err?.response?.status && err.response.status < 500 ? err.response.status : 400).json({
      statusCode: 400,
      status: false,
      message: `Failed to upload orders from Excel: ${err?.response?.data?.Message || err?.message || 'Unknown error'}`,
    });
  }
};

/** Upload orders in local database */
// exports.uploadOrdersToLocalDatabase = async (req, res) => {
//   try {
//     const reqBody = JSON.parse(JSON.stringify(req.body));
//     if (!reqBody?.orders) {
//       res.status(400).json({
//         statusCode: 400,
//         status: false,
//         message: "Bad Request. Orders are required.",
//       });
//     } else {
//       const uploadedFromAppName = reqBody.uploadedFrom ?? 'Finerworks';
//       const ordersToBeSubmitted = reqBody.orders;
//       const consolidatedOrdersData = consolidateOrderItems(ordersToBeSubmitted);
//       const payloadToBeSubmitted = {
//         orders: consolidatedOrdersData.orders,
//         validate_only: false,
//         payment_token: reqBody.payment_token,
//       };
//       const { orders } = payloadToBeSubmitted;
//       for (const order of orders) {
//         order.createdAt = new Date();
//         order.submittedAt = null;
//         order.source = "woocommerece"
//         ensureOrderItemsValidForSave(order);
//         ensureValidOrderKey(order);
//         const savePayload = {
//           orders: [sanitizeOrderStringsForFinerWorks(order)],
//           source: uploadedFromAppName,
//           account_key: reqBody.payment_token || reqBody.account_key || null,
//         };
//         log("save_pending_orders payload for the creation of the order", JSON.stringify(savePayload));
//         console.log("savePayload=======>>>>", savePayload);
//         const saveData = await finerworksService.SAVE_PENDING_ORDERS(savePayload);
//         log("Response after save_pending_orders", JSON.stringify(saveData));
//         order.orderFullFillmentId = extractSavedPendingOrderId(saveData);
//       }
//       const successLog = JSON.stringify({
//         level: 'INFO',
//         platform: 'finerworks',
//         method: req.method,
//         api: req.originalUrl || req.url,
//         function: 'uploadOrdersToLocalDatabase',
//         operation: 'Orders uploaded to local database successfully',
//         account_key: reqBody?.account_key || 'unknown',
//         result: { count: orders?.length || 0 },
//         timestamp: new Date().toISOString()
//       });
//       console.log(successLog);
//       log('Success in uploadOrdersToLocalDatabase: %s', successLog);
//       res.status(200).json({
//         statusCode: 200,
//         status: true,
//         message: "Orders have been submitted successfully",
//         data: orders,
//       });
//     }
//   } catch (err) {
//     console.log('error is', JSON.stringify(err), err);
//     const isFinerworksError = err?.response?.config?.url?.includes('finerworks.com') || err?.config?.url?.includes('finerworks.com');
//     const errorJson = JSON.stringify({
//       level: 'ERROR',
//       platform: 'finerworks',
//       source: isFinerworksError ? 'finerworks_api' : 'lambda',
//       function: 'uploadOrdersToLocalDatabase',
//       account_key: req.body?.account_key || 'unknown',
//       httpStatus: err?.response?.status || null,
//       message: `Failed to upload orders to local database: ${err?.message || 'Unknown error'}`,
//       detail: err?.response?.data?.message || err?.response?.data?.error || null,
//       timestamp: new Date().toISOString()
//     });
//     console.error(errorJson);
//     log('Formatted error in uploadOrdersToLocalDatabase: %s', errorJson);
//     res.status(err?.response?.status && err.response.status < 500 ? err.response.status : 400).json({
//       statusCode: 400,
//       status: false,
//       message: `Failed to upload orders to local database: ${err?.response?.data?.Message || err?.message || 'Unknown error'}`,
//     });
//   }
// };


exports.uploadOrdersToLocalDatabase = async (req, res) => {
  try {
    logIncomingRequest(log, {
      method: req.method,
      path: req.originalUrl || req.url,
      functionName: 'uploadOrdersToLocalDatabase',
      accountKey: req.body?.account_key,
      body: req.body,
      query: req.query,
    });
    const reqBody = JSON.parse(JSON.stringify(req.body));
    if (!reqBody?.orders) {
      log('uploadOrdersToLocalDatabase rejected: missing orders');
      res.status(400).json({
        statusCode: 400,
        status: false,
        message: "Bad Request. Orders are required.",
      });
    } else {
      const uploadedFromAppName = reqBody.uploadedFrom ?? 'Finerworks';
      const ordersToBeSubmitted = reqBody.orders;
      const consolidatedOrdersData = consolidateOrderItems(ordersToBeSubmitted);
      const payloadToBeSubmitted = {
        orders: consolidatedOrdersData.orders,
        validate_only: false,
        payment_token: reqBody.payment_token,
      };
      const { orders } = payloadToBeSubmitted;
      for (const order of orders) {
        order.createdAt = new Date();
        order.submittedAt = null;
        order.source = "woocommerece"
        // encodeURIComponent leaves ' unencoded, which would end the SQL string literal early.
        const urlEncodedData = urlEncodeJSON(order).replace(/'/g, '%27');
        const insertPayload = {
          tablename: process.env.FINER_fwAPI_FULFILLMENTS_TABLE,
          fields:
            "FulfillmentAccountID, FulfillmentData, FulfillmentSubmitted, FulfillmentAppName ",
          values: `'${reqBody.accountId}', '${urlEncodedData}', 0, '${uploadedFromAppName}'`,
        };
        log("insertPayload for the creation of the order in the local database", JSON.stringify(insertPayload));
        const insertData = await finerworksService.INSERT_QUERY_FINERWORKS(
          insertPayload
        );
        log("Response after submitted to the local database", JSON.stringify(insertData));
        order.orderFullFillmentId = insertData.record_id;
      }
      const successLog = JSON.stringify({
        level: 'INFO',
        platform: 'finerworks',
        method: req.method,
        api: req.originalUrl || req.url,
        function: 'uploadOrdersToLocalDatabase',
        operation: 'Orders uploaded to local database successfully',
        account_key: reqBody?.account_key || 'unknown',
        result: { count: orders?.length || 0 },
        timestamp: new Date().toISOString()
      });
      console.log(successLog);
      log('Success in uploadOrdersToLocalDatabase: %s', successLog);
      res.status(200).json({
        statusCode: 200,
        status: true,
        message: "Orders have been submitted successfully",
        data: orders,
      });
    }
  } catch (err) {
    console.log('error is', JSON.stringify(err), err);
    const isFinerworksError = err?.response?.config?.url?.includes('finerworks.com') || err?.config?.url?.includes('finerworks.com');
    const errorJson = JSON.stringify({
      level: 'ERROR',
      platform: 'finerworks',
      source: isFinerworksError ? 'finerworks_api' : 'lambda',
      function: 'uploadOrdersToLocalDatabase',
      account_key: req.body?.account_key || 'unknown',
      httpStatus: err?.response?.status || null,
      message: `Failed to upload orders to local database: ${err?.message || 'Unknown error'}`,
      detail: err?.response?.data?.message || err?.response?.data?.error || null,
      timestamp: new Date().toISOString()
    });
    console.error(errorJson);
    log('Formatted error in uploadOrdersToLocalDatabase: %s', errorJson);
    const fwMessage = err?.response?.data?.Message || err?.response?.data?.message || err?.response?.data?.error || null;
    res.status(err?.response?.status && err.response.status < 500 ? err.response.status : 400).json({
      statusCode: err?.response?.status && err.response.status < 500 ? err.response.status : 400,
      status: false,
      message: `Failed to upload orders: ${fwMessage || err?.message || 'Unknown error'}`,
    });
  }
};


exports.uploadOrdersToLocalDatabaseShopify = async (req, res) => {
  try {
    logIncomingRequest(log, {
      method: req.method,
      path: req.originalUrl || req.url,
      functionName: 'uploadOrdersToLocalDatabaseShopify',
      accountKey: req.body?.account_key,
      body: req.body,
      query: req.query,
    });
    const reqBody = JSON.parse(JSON.stringify(req.body));
    if (!reqBody?.orders) {
      log('uploadOrdersToLocalDatabaseShopify rejected: missing orders');
      res.status(400).json({
        statusCode: 400,
        status: false,
        message: "Bad Request. Orders are required.",
      });
    } else {
      const uploadedFromAppName = reqBody.uploadedFrom ?? 'Finerworks';
      const ordersToBeSubmitted = reqBody.orders;
      const consolidatedOrdersData = consolidateOrderItems(ordersToBeSubmitted);
      const payloadToBeSubmitted = {
        orders: consolidatedOrdersData.orders,
        validate_only: false,
        payment_token: reqBody.payment_token,
      };
      const { orders } = payloadToBeSubmitted;
      // FinerWorks rejects an order without a recipient name. Missing first/last name halves are
      // filled in before saving (ensureRecipientNameValidForSave); an order with no name and no
      // company name can't be fixed, so reject the request up front, before anything is saved.
      const ordersWithoutRecipientName = findOrdersWithoutRecipientName(orders);
      if (ordersWithoutRecipientName.length) {
        log('rejected: recipient name missing for order_po %s', ordersWithoutRecipientName.join(', '));
        return res.status(400).json({
          statusCode: 400,
          status: false,
          message: `Recipient name is required. Missing for order(s): ${ordersWithoutRecipientName.join(', ')}`,
          invalid_order_pos: ordersWithoutRecipientName,
        });
      }

      // Existing pending orders for this account, via list_pending_orders (replaces the raw SQL
      // SELECT on fwAPI_FULFILLMENTS). Used only for de-duplication by `order_po|source`, so the
      // row id is not needed. list_pending_orders returns pending (unsubmitted) orders only.
      // Skip orders that already exist in FinerWorks, checked against BOTH real/submitted orders
      // (list_orders, filtered by the payload's order_pos) and staged/pending orders
      // (list_pending_orders). The two lookups are independent, so run them in parallel. Matched by
      // order_po. account_key comes from payment_token for this endpoint, account_key as fallback.
      const orderPosToCheck = orders.map((o) => o.order_po).filter(Boolean);
      const existingRealOrderPos = new Set();
      const existingPendingOrderPos = new Set();
      if (orderPosToCheck.length) {
        const accountKeyForLookup = reqBody.payment_token || reqBody.account_key || null;
        const [listOrdersResult, listPendingResult] = await Promise.allSettled([
          finerworksService.LIST_ORDERS({
            account_key: accountKeyForLookup,
            order_pos: orderPosToCheck,
          }),
          finerworksService.LIST_PENDING_ORDERS({
            account_key: accountKeyForLookup,
          }),
        ]);

        if (listOrdersResult.status === "fulfilled") {
          for (const o of (Array.isArray(listOrdersResult.value?.orders) ? listOrdersResult.value.orders : [])) {
            existingRealOrderPos.add(String(o.order_po));
          }
        } else {
          log("list_orders lookup failed; proceeding without that check: %s", listOrdersResult.reason?.message);
        }

        if (listPendingResult.status === "fulfilled") {
          for (const o of (Array.isArray(listPendingResult.value?.orders) ? listPendingResult.value.orders : [])) {
            existingPendingOrderPos.add(String(o.order_po));
          }
        } else {
          log("list_pending_orders lookup failed; proceeding without that check: %s", listPendingResult.reason?.message);
        }
      }

      const importedOrderPos = [];
      const skippedAlreadySubmittedOrderPos = [];
      const skippedAlreadyPendingOrderPos = [];
      for (const order of orders) {
        const orderPoKey = String(order.order_po);
        if (existingRealOrderPos.has(orderPoKey)) {
          log("Skipping order_po %s — already exists as a submitted order in FinerWorks", order.order_po);
          skippedAlreadySubmittedOrderPos.push(order.order_po);
          continue;
        }
        if (existingPendingOrderPos.has(orderPoKey)) {
          log("Skipping order_po %s — already staged as a pending order in FinerWorks", order.order_po);
          skippedAlreadyPendingOrderPos.push(order.order_po);
          continue;
        }
        if (Array.isArray(order.order_items)) {
          for (const item of order.order_items) {
            if (item.product_qty === 0) {
              item.product_qty = 1;
            }
          }
        }
        order.createdAt = new Date();
        order.submittedAt = null;
        // order.source = uploadedFromAppName;
        ensureOrderItemsValidForSave(order);
        ensureRecipientNameValidForSave(order);
        ensureValidOrderKey(order);
        const savePayload = {
          orders: [sanitizeOrderStringsForFinerWorks(order)],
          source: order.source || uploadedFromAppName,
          account_key: reqBody.payment_token || reqBody.account_key || null,
        };
        log("save_pending_orders payload for the creation of the order %s", JSON.stringify(savePayload));
        const saveData = await finerworksService.SAVE_PENDING_ORDERS(savePayload);
        log("Response after save_pending_orders %s", JSON.stringify(saveData));
        order.orderFullFillmentId = extractSavedPendingOrderId(saveData);
        importedOrderPos.push(order.order_po);
      }
      const successLog = JSON.stringify({
        level: 'INFO',
        platform: 'finerworks',
        method: req.method,
        api: req.originalUrl || req.url,
        function: 'uploadOrdersToLocalDatabaseShopify',
        operation: 'Orders uploaded to local database successfully',
        account_key: reqBody?.account_key || 'unknown',
        result: {
          count: orders?.length || 0,
          imported: importedOrderPos.length,
          skippedAlreadySubmitted: skippedAlreadySubmittedOrderPos.length,
          skippedAlreadyPending: skippedAlreadyPendingOrderPos.length,
        },
        timestamp: new Date().toISOString()
      });
      console.log(successLog);
      log('Success in uploadOrdersToLocalDatabaseShopify: %s', successLog);
      res.status(200).json({
        statusCode: 200,
        status: true,
        message: `Orders processed: ${importedOrderPos.length} imported, ${skippedAlreadySubmittedOrderPos.length} skipped (already a submitted order), ${skippedAlreadyPendingOrderPos.length} skipped (already pending)`,
        data: orders,
        imported_order_pos: importedOrderPos,
        skipped_already_submitted_order_pos: skippedAlreadySubmittedOrderPos,
        skipped_already_pending_order_pos: skippedAlreadyPendingOrderPos,
      });
    }
  } catch (err) {
    console.log('error is', JSON.stringify(err), err);
    const isFinerworksError = err?.response?.config?.url?.includes('finerworks.com') || err?.config?.url?.includes('finerworks.com');
    const errorJson = JSON.stringify({
      level: 'ERROR',
      platform: 'finerworks',
      source: isFinerworksError ? 'finerworks_api' : 'lambda',
      function: 'uploadOrdersToLocalDatabaseShopify',
      account_key: req.body?.account_key || 'unknown',
      httpStatus: err?.response?.status || null,
      message: `Failed to upload orders to local database: ${err?.message || 'Unknown error'}`,
      detail: err?.response?.data?.message || err?.response?.data?.error || null,
      // FinerWorks returns ASP.NET-style model validation errors as { Message, ModelState:
      // { "order.recipient.address_1": ["..."], ... } } — surface it so "The request is
      // invalid." isn't the only thing a caller ever sees.
      modelState: err?.response?.data?.ModelState || null,
      timestamp: new Date().toISOString()
    });
    console.error(errorJson);
    log('Formatted error in uploadOrdersToLocalDatabaseShopify: %s', errorJson);
    res.status(err?.response?.status && err.response.status < 500 ? err.response.status : 400).json({
      statusCode: 400,
      status: false,
      message: `Failed to upload orders to local database: ${err?.response?.data?.Message || err?.message || 'Unknown error'}`,
      modelState: err?.response?.data?.ModelState || undefined,
    });
  }
};


function urlEncodeJSON(data) {
  const jsonString = JSON.stringify(data);
  const encodedString = encodeURIComponent(jsonString);
  return encodedString;
}

function prepareOrderForPendingSave(order) {
  const orderToSave = JSON.parse(JSON.stringify(order));
  if (orderToSave.orderFullFillmentId != null && orderToSave.fulfillment_id == null) {
    orderToSave.fulfillment_id = orderToSave.orderFullFillmentId;
  }
  if (Array.isArray(orderToSave.order_items)) {
    orderToSave.order_items = orderToSave.order_items.map((item) => {
      const img = item.product_image && typeof item.product_image === "object"
        ? item.product_image
        : {};
      const {
        pixel_width: _flatWidth,
        pixel_height: _flatHeight,
        product_url_file: _flatFile,
        product_url_thumbnail: _flatThumb,
        ...rest
      } = item;
      return {
        ...rest,
        product_image: {
          pixel_width: img.pixel_width ?? _flatWidth ?? 600,
          pixel_height: img.pixel_height ?? _flatHeight ?? 600,
          product_url_file: img.product_url_file ?? _flatFile ?? "https://via.placeholder.com/600",
          product_url_thumbnail: img.product_url_thumbnail ?? _flatThumb ?? "https://via.placeholder.com/150",
          library_file: img.library_file ?? null,
        },
      };
    });
  }
  ensureValidOrderKey(orderToSave);
  ensureOrderItemsValidForSave(orderToSave);
  ensureRecipientNameValidForSave(orderToSave);
  return orderToSave;
}

/**
 * save_pending_orders builds its SQL insert server-side via raw string concatenation — an
 * unescaped apostrophe in any text field (e.g. product_title "Summer's End") breaks their query
 * with a 500 (confirmed: "Incorrect syntax near 's'. Unclosed quotation mark..."). Escaping to the
 * standard SQL-literal form ('') avoids the crash and round-trips correctly (verified stored/
 * returned as the original unescaped text). Returns a sanitized deep copy — never mutates the
 * input, since the original order is also used in the response sent back to our caller.
 */
function sanitizeOrderStringsForFinerWorks(value) {
  if (typeof value === "string") {
    return value.replace(/'/g, "''");
  }
  if (Array.isArray(value)) {
    return value.map(sanitizeOrderStringsForFinerWorks);
  }
  if (value && typeof value === "object") {
    const result = {};
    for (const [key, val] of Object.entries(value)) {
      result[key] = sanitizeOrderStringsForFinerWorks(val);
    }
    return result;
  }
  return value;
}

/**
 * save_pending_orders deserializes order_key as System.Nullable<Guid> and throws a 400 when it
 * isn't a real GUID — e.g. the Mongo-style ObjectIds Squarespace/Shopify send. Replace anything
 * that isn't already a valid GUID so the order can still be staged. The original (non-GUID) value
 * would otherwise be lost, so it's preserved in custom_data_1 — the same field other platform
 * order builders (squarespace-order-webhook.js, square-order-webhook.js) already use to carry an
 * external reference id. Only stashed when custom_data_1 isn't already set by the caller.
 */
function ensureValidOrderKey(order) {
  if (!order) return order;
  if (!order.order_key || !guidRegex.test(order.order_key)) {
    const originalOrderKey = order.order_key;
    if (originalOrderKey && !order.custom_data_1) {
      order.custom_data_1 = String(originalOrderKey);
    }
    order.order_key = generateGUID();
  }
  return order;
}

/**
 * save_pending_orders validates each order_item (the old insert_query path did not). Populate the
 * two fields it rejects when empty so the order can still be staged:
 *  - product_sku: required and non-empty. Etsy items can arrive with an empty SKU; fall back to the
 *    product_guid (then product_order_po). product_guid drives the real artwork, so the SKU here is
 *    just a label/reference.
 *  - product_image: required. Keep any valid image the caller sent; otherwise use a placeholder.
 */
function ensureOrderItemsValidForSave(order) {
  if (!order || !Array.isArray(order.order_items)) return order;
  for (const item of order.order_items) {
    if (!String(item.product_sku || "").trim()) {
      const fallbackSku = String(item.product_guid || item.product_order_po || "").trim();
      if (fallbackSku) {
        log(
          "save_pending_orders: order_item missing product_sku; falling back to %s",
          fallbackSku
        );
        item.product_sku = fallbackSku;
      }
    }
    const img = item.product_image;
    const hasUrls =
      img &&
      typeof img === "object" &&
      String(img.product_url_file || "").trim() &&
      String(img.product_url_thumbnail || "").trim();
    if (!hasUrls) {
      item.product_image = {
        pixel_width: img?.pixel_width ?? 600,
        pixel_height: img?.pixel_height ?? 600,
        product_url_file: img?.product_url_file || "https://via.placeholder.com/600",
        product_url_thumbnail: img?.product_url_thumbnail || "https://via.placeholder.com/150",
      };
    }
  }
  return order;
}

/**
 * save_pending_orders rejects a recipient without last_name ("The last_name field is required.").
 * Marketplaces don't always split the buyer's name — e.g. an Etsy buyer named just "Zenith"
 * arrives via Shippo as first_name "Zenith", last_name "". Fill in the missing half so the order
 * can still be staged:
 *  - last_name empty, first_name has several words → last word becomes last_name
 *    ("Mary Ann Smith" → "Mary Ann" / "Smith").
 *  - last_name empty, first_name is one word → use it for both (a placeholder like "." would end
 *    up printed on the shipping label).
 *  - first_name empty, last_name set → same rules, mirrored.
 *  - both empty → company_name for both. With no name at all the order is left as-is; the
 *    import handlers reject those up front (findOrdersWithoutRecipientName).
 */
function ensureRecipientNameValidForSave(order) {
  const recipient = order?.recipient;
  if (!recipient || typeof recipient !== "object") return order;
  const first = String(recipient.first_name ?? "").trim();
  const last = String(recipient.last_name ?? "").trim();
  if (first && last) return order;

  const personName = first || last;
  const fallbackName = personName || String(recipient.company_name ?? "").trim();
  if (!fallbackName) {
    log("save_pending_orders: order_po %s has no recipient name or company name", order.order_po);
    return order;
  }
  const parts = fallbackName.split(/\s+/);
  if (personName && parts.length > 1) {
    recipient.last_name = parts.pop();
    recipient.first_name = parts.join(" ");
  } else {
    // Single-word name, or only a company name (not split, it's a business name).
    recipient.first_name = fallbackName;
    recipient.last_name = fallbackName;
  }
  log("save_pending_orders: order_po %s was missing part of the recipient name; filled it in", order.order_po);
  return order;
}

/** order_pos whose recipient has no first name, last name or company name, so
 * ensureRecipientNameValidForSave has nothing to fill the name from. */
function findOrdersWithoutRecipientName(orders) {
  if (!Array.isArray(orders)) return [];
  return orders
    .filter((o) => {
      const r = o?.recipient || {};
      return ![r.first_name, r.last_name, r.company_name].some((v) => String(v ?? "").trim());
    })
    .map((o) => o?.order_po ?? "(no order_po)");
}

/**
 * Pulls the saved pending order id out of a save_pending_orders response. The response shape is not
 * yet locked down, so we look through the likely field names and fall back to null (downstream code
 * uses this as `orderFullFillmentId`).
 */
function extractSavedPendingOrderId(saveData) {
  if (!saveData || typeof saveData !== "object") return null;
  // save_pending_orders returns { imports: [{ id, order_po }], status: {...} }.
  const firstImport = Array.isArray(saveData.imports) ? saveData.imports[0] : null;
  const firstOrder = Array.isArray(saveData.orders) ? saveData.orders[0] : null;
  return (
    firstImport?.id ??
    firstImport?.record_id ??
    firstOrder?.id ??
    firstOrder?.order_id ??
    firstOrder?.FulfillmentID ??
    firstOrder?.record_id ??
    (Array.isArray(saveData.ids) ? saveData.ids[0] : null) ??
    saveData.record_id ??
    saveData.id ??
    null
  );
}

function consolidateOrderItems(ordersData) {
  const consolidatedOrders = {};

  ordersData.forEach((order) => {
    const orderPO = order.order_po;
    if (order.recipient.country_code === 'US' || order.recipient.country_code === 'us') {
      order.recipient.province = '';
    } else {
      order.recipient.state_code = '';
    }
    if (!consolidatedOrders[orderPO]) {
      // If the order PO doesn't exist in consolidated orders, add it
      consolidatedOrders[orderPO] = { ...order };
      // Remove order items from this order
      delete consolidatedOrders[orderPO].order_items;
      // Initialize an empty array to store order items
      consolidatedOrders[orderPO].order_items = [];
    }

    // Add order items to the consolidated order
    consolidatedOrders[orderPO].order_items.push(...order.order_items);
  });

  // Convert the consolidated orders object into an array
  const result = Object.values(consolidatedOrders);

  return { orders: result, validate_only: ordersData.validate_only };
}

const getFulfillmentData = (data) => {
  return data.map(item => {
    const fulfillmentDataDecoded = decodeURIComponent(item.FulfillmentData);
    const fulfillmentDataJson = JSON.parse(fulfillmentDataDecoded);

    return {
      FulfillmentID: item.FulfillmentID,
      order_po: fulfillmentDataJson.order_po,
      source: fulfillmentDataJson.source
    };
  });
};

function generateGUID() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
    const r = Math.random() * 16 | 0, v = c === 'x' ? r : (r & 0x3 | 0x8);
    return v.toString(16);
  });
}