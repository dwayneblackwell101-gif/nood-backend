/**
 * Shopify webhook handlers — keeps order tracking in sync.
 * Receives fulfillment updates from Shopify and updates local order data.
 */

const express = require('express');
const crypto = require('crypto');
const { upsertOrder, updateOrderFromFulfillment, updateOrderStatus } = require('../utils/order-sync');
const {
  upsertOrderTracking,
  notifyTrackingChange,
  normalizeStatus,
} = require('../utils/tracking');
const { supabaseAdmin } = require('../utils/supabase-admin');
const { invalidateCatalog } = require('./catalog');

const router = express.Router();

function shopifyCustomerId(payload) {
  const raw = payload?.customer?.admin_graphql_api_id || payload?.customer?.id || payload?.user_id || '';
  const value = String(raw).trim();
  return /^\d+$/.test(value) ? `gid://shopify/Customer/${value}` : value;
}

// Verify Shopify webhook signature
function verifyShopifyWebhook(req, res, next) {
  const hmac = req.get('X-Shopify-Hmac-Sha256');
  const topic = req.get('X-Shopify-Topic');
  const shop = req.get('X-Shopify-Shop-Domain');

  if (!hmac || !topic) {
    return res.status(400).json({ error: 'Missing Shopify headers' });
  }

  const secrets = [...new Set([
    process.env.SHOPIFY_WEBHOOK_SECRET,
    process.env.SHOPIFY_CLIENT_SECRET,
  ].map(value => String(value || '').trim()).filter(Boolean))];
  if (!secrets.length) return res.status(503).json({ error: 'Webhook verification unavailable' });
  const expectedShop = String(process.env.SHOPIFY_STORE_DOMAIN || '').trim().toLowerCase();
  if (!expectedShop || String(shop || '').trim().toLowerCase() !== expectedShop) {
    return res.status(401).json({ error: 'Unexpected Shopify store' });
  }
  if (typeof req.rawBody !== 'string') {
    return res.status(400).json({ error: 'Raw webhook body required' });
  }
  const providedBuffer = Buffer.from(hmac);
  const verified = secrets.some(secret => {
    const expectedBuffer = Buffer.from(crypto.createHmac('sha256', secret).update(req.rawBody).digest('base64'));
    return providedBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(providedBuffer, expectedBuffer);
  });
  if (!verified) return res.status(401).json({ error: 'Invalid signature' });

  req.shopifyTopic = topic;
  req.shopifyShop = shop;
  next();
}

router.post('/webhooks/products/update', verifyShopifyWebhook, (req, res) => {
  if (req.shopifyTopic !== 'products/update' && req.shopifyTopic !== 'PRODUCTS_UPDATE') {
    return res.status(400).json({ error: 'Unexpected Shopify topic' });
  }
  invalidateCatalog();
  return res.status(200).json({ success: true });
});

// Fulfillment update webhook
router.post('/webhooks/fulfillments/update', verifyShopifyWebhook, async (req, res) => {
  const fulfillment = req.body;

  try {
    console.log('[WEBHOOK] Fulfillment update for order', fulfillment.order_id);

    // Update local order tracking from fulfillment data
    await updateOrderFromFulfillment(fulfillment);

    // Normalize + persist tracking; only notify on meaningful changes.
    const tracking = await upsertOrderTracking({
      shopifyOrderId: String(fulfillment.order_id || ''),
      orderName: String(fulfillment.name || ''),
      email: fulfillment.email || null,
      carrier:
        fulfillment.tracking_company ||
        fulfillment.fulfillments?.[0]?.tracking_company ||
        null,
      trackingNumber:
        fulfillment.tracking_number ||
        fulfillment.fulfillments?.[0]?.tracking_number ||
        null,
      trackingUrl:
        fulfillment.tracking_url ||
        fulfillment.fulfillments?.[0]?.tracking_url ||
        null,
      rawStatus:
        fulfillment.status ||
        fulfillment.fulfillment_status ||
        'confirmed',
      latestEvent: {
        title: fulfillment.message || null,
        description: fulfillment.message || null,
        location: null,
        at: fulfillment.updated_at || null,
      },
    });

    console.log(
      `[WEBHOOK] tracking normalized | order: ${fulfillment.order_id} | status: ${tracking.status} | changed: ${tracking.changed}`
    );

    if (tracking.changed) {
      notifyTrackingChange(
        String(fulfillment.order_id),
        null,
        { userId: null }
      ).catch((error) => {
        console.error('[WEBHOOK] tracking notify failed:', error.message);
      });
    }

    res.status(200).json({ success: true });
  } catch (error) {
    console.error('[WEBHOOK] Fulfillment update error:', error.message);
    res.status(500).json({ error: 'Processing failed' });
  }
});

router.post(['/webhooks/orders/create', '/webhooks/orders/paid'], verifyShopifyWebhook, async (req, res) => {
  try {
    const userId = shopifyCustomerId(req.body) || null;
    const saved = await upsertOrder(req.body, userId);
    if (!saved?.ok) return res.status(503).json({ error: 'Order storage unavailable; retry delivery' });
    return res.status(200).json({ success: true });
  } catch (error) {
    console.error('[WEBHOOK] Order snapshot error:', error.message);
    return res.status(500).json({ error: 'Processing failed' });
  }
});

// Order fulfilled webhook (legacy)
router.post('/webhooks/orders/fulfilled', verifyShopifyWebhook, async (req, res) => {
  const order = req.body;

  try {
    console.log('[WEBHOOK] Order fulfilled', order.id);

    await updateOrderStatus(order.id, {
      fulfillmentStatus: 'fulfilled',
      trackingNumber: order.fulfillments?.[0]?.tracking_number,
      trackingUrl: order.fulfillments?.[0]?.tracking_url,
      trackingCompany: order.fulfillments?.[0]?.tracking_company,
    });

    res.status(200).json({ success: true });
  } catch (error) {
    console.error('[WEBHOOK] Order fulfilled error:', error.message);
    res.status(500).json({ error: 'Processing failed' });
  }
});

// Order cancelled webhook
router.post('/webhooks/orders/cancelled', verifyShopifyWebhook, async (req, res) => {
  const order = req.body;

  try {
    console.log('[WEBHOOK] Order cancelled', order.id);
    await updateOrderStatus(order.id, { status: 'cancelled' });
    res.status(200).json({ success: true });
  } catch (error) {
    console.error('[WEBHOOK] Order cancelled error:', error.message);
    res.status(500).json({ error: 'Processing failed' });
  }
});

// Order refunded webhook
router.post('/webhooks/orders/refunded', verifyShopifyWebhook, async (req, res) => {
  const order = req.body;

  try {
    console.log('[WEBHOOK] Order refunded', order.id);
    await updateOrderStatus(order.id, { status: 'refunded' });
    res.status(200).json({ success: true });
  } catch (error) {
    console.error('[WEBHOOK] Order refunded error:', error.message);
    res.status(500).json({ error: 'Processing failed' });
  }
});

module.exports = { router, verifyShopifyWebhook, shopifyCustomerId };
