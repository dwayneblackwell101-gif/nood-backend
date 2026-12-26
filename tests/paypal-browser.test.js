const assert = require('node:assert/strict');
const axios = async options => ({data:options});
axios.post = async url => {
  assert.equal(url, 'https://api-m.paypal.com/v1/oauth2/token');
  return {data:{access_token:'fixture'}};
};
require.cache[require.resolve('axios')] = {loaded:true,exports:axios};
Object.assign(process.env, {PAYPAL_CLIENT_ID:'fixture',PAYPAL_CLIENT_SECRET:'fixture',PAYPAL_ENVIRONMENT:'sandbox'});
const paypal = require('../services/paypal');
(async () => {
  assert.equal(await paypal.liveReady(), false);
  process.env.PAYPAL_ENVIRONMENT='live';
  assert.equal(await paypal.liveReady(), true);
  const req = await paypal.createOrder({amount:'10.00',currency:'USD',reference:'test',mobile:true,
    shippingAddress:{fullName:'Test Customer',address1:'Test Road',city:'Port of Spain',country:'Trinidad and Tobago'}});
  assert.equal(req.url,'https://api-m.paypal.com/v2/checkout/orders');
  assert.equal(req.data.purchase_units[0].shipping.address.country_code,'TT');
  const context = req.data.payment_source.paypal.experience_context;
  assert.equal(context.return_url,'https://nood-backend.onrender.com/paypal/return');
  assert.equal(context.cancel_url,'https://nood-backend.onrender.com/paypal/cancel');
  assert.equal(context.user_action,'CONTINUE');
  console.log('PayPal browser request tests passed');
})().catch(error=>{console.error(error);process.exitCode=1});

