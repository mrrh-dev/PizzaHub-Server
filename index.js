import express from 'express';
import cors from 'cors';
import 'dotenv/config';
import { MongoClient, ObjectId } from 'mongodb';
import Stripe from 'stripe';
import { createRemoteJWKSet, jwtVerify } from 'jose';

const app = express();
const port = process.env.PORT || 5000;

// middlewire
app.use(cors());
app.post(
  '/api/webhooks/stripe',
  express.raw({ type: 'application/json' }),
  stripeWebhook,
);
app.use(express.json());

const CATEGORIES = [
  'Classic Pizzas',
  'Vegetarian Pizzas',
  'Meat Lovers',
  'Specialty / Gourmet Pizzas',
  'Sides & Appetizers',
  'Beverages & Desserts',
];
// Featured only showcases whole pizzas, never sides, drinks or desserts.
const PIZZA_CATEGORIES = [
  'Classic Pizzas',
  'Vegetarian Pizzas',
  'Meat Lovers',
  'Specialty / Gourmet Pizzas',
];
const ITEM_STATUSES = ['pending', 'approved', 'rejected', 'inactive'];
const FREE_ITEM_LIMIT = 3;

const authUrl = (
  process.env.BETTER_AUTH_URL ?? 'http://localhost:3000'
).replace(/\/$/, '');
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
const jwks = createRemoteJWKSet(new URL(`${authUrl}/api/auth/jwks`));

app.use((req, res, next) => {
  req.body ??= {};
  next();
});

const client = new MongoClient(process.env.MONGODB_URI);
export async function connectToMongoDB() {
  try {
    await client.connect();
    console.log('You successfully connected to MongoDB!');
    return client;
  } catch (err) {
    console.dir(err);
  }
}
const connectedClient = await connectToMongoDB();
const database = connectedClient.db(process.env.MONGODB_DB || 'pizza_hub');
const users = database.collection('user'); // Better Auth's user collection
const items = database.collection('menuItems');
const orders = database.collection('orders');
const transactions = database.collection('transactions');

await Promise.all([
  items.createIndex({ status: 1, createdAt: -1 }),
  items.createIndex({ vendorId: 1 }),
  orders.createIndex({ customerId: 1, createdAt: -1 }),
  orders.createIndex({ vendorId: 1, createdAt: -1 }),
  transactions.createIndex({ stripeInvoiceId: 1 }, { unique: true }),
]);

const bad = (status, error, code) =>
  Object.assign(new Error(error), { status, code });

const oid = (value) => {
  if (!/^[a-f\d]{24}$/i.test(value)) throw bad(400, 'Invalid id');
  return new ObjectId(value);
};

const text = (value, min, max, field) => {
  const s = typeof value === 'string' ? value.trim() : '';
  if (s.length < min || s.length > max)
    throw bad(400, `${field}: must be ${min}-${max} characters`);
  return s;
};

const imageUrl = (value) => {
  try {
    if (new URL(value).hostname.endsWith('ibb.co')) return value;
  } catch {
    /* falls through to the error below */
  }
  throw bad(400, 'images: must be uploaded through ImgBB');
};

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const sum = (counts) => Object.values(counts).reduce((a, b) => a + b, 0);
const isPremium = (u) =>
  u.subscriptionPlan === 'premium' &&
  !!u.subscriptionExpiresAt &&
  u.subscriptionExpiresAt > new Date();

// { pending: 2, approved: 5 } style counts
const countBy = async (collection, field, match = {}) => {
  const rows = await collection
    .aggregate([
      { $match: match },
      { $group: { _id: `$${field}`, count: { $sum: 1 } } },
    ])
    .toArray();
  return Object.fromEntries(rows.map((r) => [r._id, r.count]));
};

// Joins the vendor onto each menu item
const vendorLookup = [
  {
    $lookup: {
      from: 'user',
      localField: 'vendorId',
      foreignField: '_id',
      as: 'vendor',
      pipeline: [
        {
          $project: {
            name: 1,
            businessName: 1,
            image: 1,
            isBlocked: 1,
            subscriptionPlan: 1,
            subscriptionExpiresAt: 1,
          },
        },
      ],
    },
  },
  { $unwind: '$vendor' },
  {
    $addFields: {
      'vendor.isPremium': {
        $and: [
          { $eq: ['$vendor.subscriptionPlan', 'premium'] },
          { $gt: ['$vendor.subscriptionExpiresAt', '$$NOW'] },
        ],
      },
    },
  },
  {
    $project: {
      'vendor.subscriptionPlan': 0,
      'vendor.subscriptionExpiresAt': 0,
    },
  },
];

// Approved items from vendors who are not blocked: the only items the public can see
const publicItemStages = [
  { $match: { status: 'approved' } },
  ...vendorLookup,
  { $match: { 'vendor.isBlocked': { $ne: true } } },
];

// Orders joined with the item, the customer and the vendor
const orderLookups = (match) => [
  { $match: match },
  { $sort: { createdAt: -1 } },
  {
    $lookup: {
      from: 'menuItems',
      localField: 'itemId',
      foreignField: '_id',
      as: 'item',
      pipeline: [
        { $project: { itemName: 1, images: 1, price: 1, category: 1 } },
      ],
    },
  },
  { $unwind: '$item' },
  {
    $lookup: {
      from: 'user',
      localField: 'customerId',
      foreignField: '_id',
      as: 'customer',
      pipeline: [{ $project: { name: 1, email: 1, image: 1 } }],
    },
  },
  { $unwind: '$customer' },
  {
    $lookup: {
      from: 'user',
      localField: 'vendorId',
      foreignField: '_id',
      as: 'vendor',
      pipeline: [{ $project: { name: 1, businessName: 1, image: 1 } }],
    },
  },
  { $unwind: '$vendor' },
];

// Checks a menu item body and returns only the fields a vendor may set
const cleanItem = (b) => {
  if (!CATEGORIES.includes(b.category))
    throw bad(400, 'category: choose one of the listed categories');
  const price = Number(b.price);
  if (!(price > 0 && price <= 1000))
    throw bad(400, 'price: must be above 0 and at most 1000');
  if (!Array.isArray(b.images) || b.images.length < 1 || b.images.length > 5)
    throw bad(400, 'images: add between 1 and 5 images');
  return {
    itemName: text(b.itemName, 2, 80, 'itemName'),
    category: b.category,
    description: text(b.description, 10, 1000, 'description'),
    price,
    location: text(b.location, 2, 80, 'location'),
    images: b.images.map(imageUrl),
  };
};

// ---------- auth (Better Auth JWT) ----------
// Checks the JWT signature, issuer and expiry, then loads the user. The role always comes from the database.
const verifyToken = async (req, res, next) => {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    return res.status(401).send({ error: 'Authentication required' });
  }

  let sub;
  try {
    const { payload } = await jwtVerify(authHeader.slice(7), jwks, {
      issuer: authUrl,
      audience: authUrl,
    });
    sub = payload.sub;
  } catch {
    return res.status(401).send({ error: 'Invalid or expired token' });
  }

  const user = /^[a-f\d]{24}$/i.test(sub)
    ? await users.findOne({ _id: new ObjectId(sub) })
    : null;
  if (!user) {
    return res.status(401).send({ error: 'Account not found' });
  }
  if (user.isBlocked) {
    return res
      .status(403)
      .send({ error: 'Your account has been blocked', code: 'BLOCKED' });
  }

  req.user = user;
  next();
};

// must be used after verifyToken
const verifyRole = (role) => (req, res, next) => {
  if (req.user.role !== role) {
    return res
      .status(403)
      .send({ error: 'You do not have access to this resource' });
  }
  next();
};
const verifyCustomer = verifyRole('customer');
const verifyVendor = verifyRole('vendor');
const verifyAdmin = verifyRole('admin');

const profileView = (u) => ({
  id: u._id,
  name: u.name,
  email: u.email,
  image: u.image ?? null,
  role: u.role,
  businessName: u.businessName ?? null,
  subscriptionPlan: isPremium(u) ? 'premium' : 'free',
  subscriptionExpiresAt: isPremium(u) ? u.subscriptionExpiresAt : null,
  createdAt: u.createdAt,
});

app.get('/api/me', verifyToken, (req, res) => {
  res.send(profileView(req.user));
});

// Only these three fields can be edited. Role, plan and isBlocked are rejected.
app.patch('/api/me', verifyToken, async (req, res) => {
  const { name, image, businessName, ...others } = req.body;
  if (Object.keys(others).length)
    throw bad(400, 'Only name, image and businessName can be edited');

  const update = {};
  if (name !== undefined) update.name = text(name, 2, 60, 'name');
  if (image !== undefined)
    update.image = image === null ? null : imageUrl(image);
  if (businessName !== undefined) {
    if (req.user.role !== 'vendor')
      throw bad(403, 'Only vendors can set a business name');
    update.businessName = text(businessName, 2, 80, 'businessName');
  }

  await users.updateOne(
    { _id: req.user._id },
    { $set: { ...update, updatedAt: new Date() } },
  );
  res.send(profileView(await users.findOne({ _id: req.user._id })));
});

// ---------- public menu ----------
app.get('/api/menu', async (req, res) => {
  const { category, sort = 'newest' } = req.query;
  if (category && !CATEGORIES.includes(category))
    throw bad(400, 'category: unknown category');
  const sortBy = {
    newest: { createdAt: -1, _id: 1 },
    price_asc: { price: 1, _id: 1 },
    price_desc: { price: -1, _id: 1 },
  }[sort];
  if (!sortBy) throw bad(400, 'sort: use newest, price_asc or price_desc');

  const page = Math.max(1, parseInt(req.query.page) || 1);
  const limit = Math.min(48, Math.max(1, parseInt(req.query.limit) || 12));
  const search = String(req.query.q ?? '')
    .trim()
    .slice(0, 80);
  const minPrice = parseFloat(req.query.minPrice);
  const maxPrice = parseFloat(req.query.maxPrice);

  const match = {};
  if (category) match.category = category;
  if (req.query.location)
    match.location = {
      $regex: `^${escapeRegex(String(req.query.location))}$`,
      $options: 'i',
    };
  if (!Number.isNaN(minPrice) || !Number.isNaN(maxPrice)) {
    match.price = {};
    if (!Number.isNaN(minPrice)) match.price.$gte = minPrice;
    if (!Number.isNaN(maxPrice)) match.price.$lte = maxPrice;
  }
  if (search) {
    const rx = { $regex: escapeRegex(search), $options: 'i' };
    match.$or = [
      { itemName: rx },
      { description: rx },
      { location: rx },
      { 'vendor.name': rx },
      { 'vendor.businessName': rx },
    ];
  }

  const [result] = await items
    .aggregate([
      ...publicItemStages,
      { $match: match },
      {
        $facet: {
          data: [
            { $sort: sortBy },
            { $skip: (page - 1) * limit },
            { $limit: limit },
          ],
          total: [{ $count: 'n' }],
        },
      },
    ])
    .toArray();

  const total = result.total[0]?.n ?? 0;
  res.send({
    items: result.data,
    total,
    page,
    pages: Math.max(1, Math.ceil(total / limit)),
  });
});

// Premium vendors come first; only pizza categories are eligible for featured placement
app.get('/api/menu/featured', async (req, res) => {
  const result = await items
    .aggregate([
      ...publicItemStages,
      { $match: { category: { $in: PIZZA_CATEGORIES } } },
      { $sort: { 'vendor.isPremium': -1, createdAt: -1 } },
      { $limit: 6 },
    ])
    .toArray();
  res.send(result);
});

app.get('/api/menu/locations', async (req, res) => {
  const rows = await items
    .aggregate([
      ...publicItemStages,
      { $group: { _id: '$location' } },
      { $sort: { _id: 1 } },
    ])
    .toArray();
  res.send(rows.map((r) => r._id));
});

app.get('/api/stats', async (req, res) => {
  const [row] = await items
    .aggregate([
      ...publicItemStages,
      {
        $group: {
          _id: null,
          items: { $sum: 1 },
          vendors: { $addToSet: '$vendorId' },
        },
      },
      { $project: { _id: 0, items: 1, restaurants: { $size: '$vendors' } } },
    ])
    .toArray();
  res.send({ items: row?.items ?? 0, restaurants: row?.restaurants ?? 0 });
});

// Item details is a private page. Unpublished items are visible only to their vendor and admins.
app.get('/api/menu/:id', verifyToken, async (req, res) => {
  const [item] = await items
    .aggregate([{ $match: { _id: oid(req.params.id) } }, ...vendorLookup])
    .toArray();
  const isOwner = item && String(item.vendorId) === String(req.user._id);
  const isPublic = item && item.status === 'approved' && !item.vendor.isBlocked;
  if (!item || !(isPublic || isOwner || req.user.role === 'admin'))
    throw bad(404, 'This menu item does not exist');
  res.send(item);
});

// ---------- customer: orders ----------
app.post('/api/orders', verifyToken, verifyCustomer, async (req, res) => {
  const { itemId, deliveryDate, deliveryAddress, message = '' } = req.body;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(deliveryDate))
    throw bad(400, 'deliveryDate: use a valid date');
  if (deliveryDate < new Date().toISOString().slice(0, 10))
    throw bad(400, 'deliveryDate: cannot be in the past');
  const address = text(deliveryAddress, 5, 250, 'deliveryAddress');
  const note = text(message, 0, 500, 'message');

  const [item] = await items
    .aggregate([{ $match: { _id: oid(itemId) } }, ...vendorLookup])
    .toArray();
  if (!item || item.status !== 'approved' || item.vendor.isBlocked)
    throw bad(404, 'This item is not available for ordering');
  if (String(item.vendorId) === String(req.user._id))
    throw bad(403, 'You cannot order your own item');

  const duplicate = await orders.findOne({
    customerId: req.user._id,
    itemId: item._id,
    deliveryDate,
    status: { $in: ['pending', 'accepted'] },
  });
  if (duplicate)
    throw bad(
      409,
      'You already have an active order for this item on that date',
    );

  const order = {
    itemId: item._id,
    vendorId: item.vendorId,
    customerId: req.user._id, // from the verified token, never from the request body
    deliveryDate,
    deliveryAddress: address,
    message: note,
    status: 'pending',
    createdAt: new Date(),
  };
  const result = await orders.insertOne(order);
  res.status(201).send({ id: result.insertedId, ...order });
});

app.get('/api/orders/mine', verifyToken, verifyCustomer, async (req, res) => {
  res.send(
    await orders
      .aggregate(orderLookups({ customerId: req.user._id }))
      .toArray(),
  );
});

app.patch(
  '/api/orders/:id/cancel',
  verifyToken,
  verifyCustomer,
  async (req, res) => {
    const query = { _id: oid(req.params.id), customerId: req.user._id };
    const result = await orders.findOneAndUpdate(
      { ...query, status: 'pending' },
      { $set: { status: 'cancelled' } },
      { returnDocument: 'after' },
    );
    if (!result) {
      const existing = await orders.findOne(query);
      if (!existing) throw bad(404, 'Order not found');
      throw bad(
        409,
        `Only pending orders can be cancelled (this one is ${existing.status})`,
      );
    }
    res.send(result);
  },
);

app.get(
  '/api/customer/overview',
  verifyToken,
  verifyCustomer,
  async (req, res) => {
    const byStatus = await countBy(orders, 'status', {
      customerId: req.user._id,
    });
    res.send({
      total: sum(byStatus),
      pending: byStatus.pending ?? 0,
      accepted: byStatus.accepted ?? 0,
      rejected: byStatus.rejected ?? 0,
      cancelled: byStatus.cancelled ?? 0,
    });
  },
);

// ---------- vendor: menu items ----------
const activeItemCount = (vendorId, excludeId) =>
  items.countDocuments({
    vendorId,
    status: { $in: ['pending', 'approved'] },
    ...(excludeId && { _id: { $ne: excludeId } }),
  });

// Free vendors can have 3 active (pending or approved) items. Premium is unlimited.
const assertCanActivate = async (user, excludeId) => {
  if (isPremium(user)) return;
  if ((await activeItemCount(user._id, excludeId)) >= FREE_ITEM_LIMIT) {
    throw bad(
      403,
      `The Free plan allows up to ${FREE_ITEM_LIMIT} active items. Upgrade to Premium to add more.`,
      'PLAN_LIMIT',
    );
  }
};

// Loads an item only if the signed-in vendor owns it
const ownedItem = async (req) => {
  const item = await items.findOne({
    _id: oid(req.params.id),
    vendorId: req.user._id,
  });
  if (!item) throw bad(404, 'Menu item not found');
  return item;
};

app.get(
  '/api/vendor/overview',
  verifyToken,
  verifyVendor,
  async (req, res) => {
    const vendorId = req.user._id;
    const [totalItems, activeItems, itemsByStatus, ordersByStatus] =
      await Promise.all([
        items.countDocuments({ vendorId }),
        activeItemCount(vendorId),
        countBy(items, 'status', { vendorId }),
        countBy(orders, 'status', { vendorId }),
      ]);
    res.send({
      totalItems,
      activeItems,
      pendingOrders: ordersByStatus.pending ?? 0,
      acceptedOrders: ordersByStatus.accepted ?? 0,
      plan: isPremium(req.user) ? 'premium' : 'free',
      itemsByStatus,
      ordersByStatus,
    });
  },
);

app.get('/api/vendor/items', verifyToken, verifyVendor, async (req, res) => {
  res.send(
    await items
      .find({ vendorId: req.user._id })
      .sort({ createdAt: -1 })
      .toArray(),
  );
});

app.post('/api/vendor/items', verifyToken, verifyVendor, async (req, res) => {
  const data = cleanItem(req.body);
  await assertCanActivate(req.user);
  const item = {
    ...data,
    vendorId: req.user._id,
    status: 'pending',
    createdAt: new Date(),
  };
  const result = await items.insertOne(item);
  res.status(201).send({ _id: result.insertedId, ...item });
});

// Edited items go back to review, unless the vendor has paused them
app.patch(
  '/api/vendor/items/:id',
  verifyToken,
  verifyVendor,
  async (req, res) => {
    const item = await ownedItem(req);
    const data = cleanItem(req.body);
    const status = item.status === 'inactive' ? 'inactive' : 'pending';
    if (item.status === 'rejected') await assertCanActivate(req.user, item._id);
    await items.updateOne({ _id: item._id }, { $set: { ...data, status } });
    res.send({ ...item, ...data, status });
  },
);

// Vendors can pause an approved item or resume a paused one
app.patch(
  '/api/vendor/items/:id/availability',
  verifyToken,
  verifyVendor,
  async (req, res) => {
    const { available } = req.body;
    if (typeof available !== 'boolean')
      throw bad(400, 'available: must be true or false');
    const item = await ownedItem(req);
    if (item.status !== (available ? 'inactive' : 'approved')) {
      throw bad(
        409,
        available
          ? 'Only paused items can be made available again'
          : 'Only approved items can be paused',
      );
    }
    if (available) await assertCanActivate(req.user, item._id);
    const status = available ? 'approved' : 'inactive';
    await items.updateOne({ _id: item._id }, { $set: { status } });
    res.send({ ...item, status });
  },
);

app.delete(
  '/api/vendor/items/:id',
  verifyToken,
  verifyVendor,
  async (req, res) => {
    const item = await ownedItem(req);
    const activeOrders = await orders.countDocuments({
      itemId: item._id,
      status: { $in: ['pending', 'accepted'] },
    });
    if (activeOrders)
      throw bad(
        409,
        'This item has active orders. Resolve them before deleting it.',
      );
    await items.deleteOne({ _id: item._id });
    res.send({ deleted: true });
  },
);

// ---------- vendor: orders ----------
app.get('/api/vendor/orders', verifyToken, verifyVendor, async (req, res) => {
  res.send(
    await orders.aggregate(orderLookups({ vendorId: req.user._id })).toArray(),
  );
});

// Accept or reject, once, and only while the order is pending
app.patch(
  '/api/vendor/orders/:id',
  verifyToken,
  verifyVendor,
  async (req, res) => {
    const { status } = req.body;
    if (!['accepted', 'rejected'].includes(status))
      throw bad(400, 'status: must be accepted or rejected');
    const query = { _id: oid(req.params.id), vendorId: req.user._id };
    const result = await orders.findOneAndUpdate(
      { ...query, status: 'pending' },
      { $set: { status } },
      { returnDocument: 'after' },
    );
    if (!result) {
      const existing = await orders.findOne(query);
      if (!existing) throw bad(404, 'Order not found');
      throw bad(409, `This order was already ${existing.status}`);
    }
    res.send(result);
  },
);

// ---------- vendor: subscription (Stripe) ----------
app.get(
  '/api/vendor/subscription',
  verifyToken,
  verifyVendor,
  async (req, res) => {
    const premium = isPremium(req.user);
    res.send({
      plan: premium ? 'premium' : 'free',
      expiresAt: premium ? req.user.subscriptionExpiresAt : null,
      cancelling: premium && !!req.user.subscriptionCancelling,
      activeItems: await activeItemCount(req.user._id),
      itemLimit: premium ? null : FREE_ITEM_LIMIT,
      transactions: await transactions
        .find({ vendorId: req.user._id })
        .sort({ createdAt: -1 })
        .limit(10)
        .toArray(),
    });
  },
);

// Fallback for when the success redirect lands before the webhook (or the webhook is not forwarded locally).
// Still verified server-side: the Checkout Session is fetched from Stripe and must be paid and owned by this vendor.
app.post(
  '/api/vendor/subscription/confirm',
  verifyToken,
  verifyVendor,
  async (req, res) => {
    const sessionId = req.body?.sessionId;
    if (typeof sessionId !== 'string' || !sessionId.startsWith('cs_'))
      throw bad(400, 'sessionId is required');

    let session;
    try {
      session = await stripe.checkout.sessions.retrieve(sessionId, {
        expand: ['subscription'],
      });
    } catch {
      throw bad(404, 'Checkout session not found');
    }

    const vendorId = String(req.user._id);
    const owner = session.metadata?.vendorId ?? session.client_reference_id;
    if (owner !== vendorId)
      throw bad(403, 'This checkout session does not belong to your account');

    if (
      session.mode === 'subscription' &&
      session.payment_status === 'paid' &&
      session.subscription
    ) {
      const sub =
        typeof session.subscription === 'string'
          ? await stripe.subscriptions.retrieve(session.subscription)
          : session.subscription;
      await setPremium(vendorId, sub);
      await saveTransaction({
        vendorId: oid(vendorId),
        amount: session.amount_total / 100,
        currency: session.currency,
        stripeSessionId: session.id,
        stripeSubscriptionId: sub.id,
        stripeInvoiceId: session.invoice ?? `session_${session.id}`,
        status: 'paid',
      });
    }

    const fresh = await users.findOne({ _id: req.user._id });
    const premium = isPremium(fresh);
    res.send({
      plan: premium ? 'premium' : 'free',
      expiresAt: premium ? fresh.subscriptionExpiresAt : null,
      cancelling: premium && !!fresh.subscriptionCancelling,
      activeItems: await activeItemCount(fresh._id),
      itemLimit: premium ? null : FREE_ITEM_LIMIT,
      transactions: await transactions
        .find({ vendorId: fresh._id })
        .sort({ createdAt: -1 })
        .limit(10)
        .toArray(),
    });
  },
);

// The vendor id comes from the verified token, so nobody can start a session for another vendor
app.post(
  '/api/vendor/subscription/checkout',
  verifyToken,
  verifyVendor,
  async (req, res) => {
    if (isPremium(req.user))
      throw bad(409, 'You already have an active Premium plan');
    const vendorId = String(req.user._id);
    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      customer_email: req.user.email,
      client_reference_id: vendorId,
      metadata: { vendorId },
      subscription_data: { metadata: { vendorId } },
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: 'usd',
            unit_amount: 900,
            recurring: { interval: 'month' },
            product_data: {
              name: 'PizzaHub Premium',
              description:
                'Unlimited menu items, Premium badge and featured placement',
            },
          },
        },
      ],
      success_url: `${authUrl}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${authUrl}/payment/cancel`,
    });
    res.send({ url: session.url });
  },
);

// Premium stays until the paid period ends. Stripe then sends customer.subscription.deleted.
app.post(
  '/api/vendor/subscription/cancel',
  verifyToken,
  verifyVendor,
  async (req, res) => {
    if (!isPremium(req.user))
      throw bad(409, 'You do not have an active Premium plan');
    const last = await transactions.findOne(
      { vendorId: req.user._id, status: 'paid' },
      { sort: { createdAt: -1 } },
    );
    if (!last) throw bad(404, 'No subscription found');
    await stripe.subscriptions.update(last.stripeSubscriptionId, {
      cancel_at_period_end: true,
    });
    await users.updateOne(
      { _id: req.user._id },
      { $set: { subscriptionCancelling: true } },
    );
    res.send({ cancelling: true, expiresAt: req.user.subscriptionExpiresAt });
  },
);

app.post(
  '/api/vendor/subscription/resume',
  verifyToken,
  verifyVendor,
  async (req, res) => {
    if (!isPremium(req.user) || !req.user.subscriptionCancelling)
      throw bad(409, 'Your subscription is not scheduled to cancel');
    const last = await transactions.findOne(
      { vendorId: req.user._id, status: 'paid' },
      { sort: { createdAt: -1 } },
    );
    if (!last) throw bad(404, 'No subscription found');
    await stripe.subscriptions.update(last.stripeSubscriptionId, {
      cancel_at_period_end: false,
    });
    await users.updateOne(
      { _id: req.user._id },
      { $set: { subscriptionCancelling: false } },
    );
    res.send({ cancelling: false });
  },
);

// ---------- admin ----------
const userView = (u) => ({ ...profileView(u), isBlocked: !!u.isBlocked });

app.get(
  '/api/admin/overview',
  verifyToken,
  verifyAdmin,
  async (req, res) => {
    const [
      totalUsers,
      totalVendors,
      totalCustomers,
      totalMenuItems,
      pendingMenuItems,
      totalTransactions,
      revenueRows,
      itemsByStatus,
    ] = await Promise.all([
      users.countDocuments(),
      users.countDocuments({ role: 'vendor' }),
      users.countDocuments({ role: 'customer' }),
      items.countDocuments(),
      items.countDocuments({ status: 'pending' }),
      transactions.countDocuments(),
      transactions
        .aggregate([
          { $match: { status: 'paid' } },
          { $group: { _id: null, total: { $sum: '$amount' } } },
        ])
        .toArray(),
      countBy(items, 'status'),
    ]);
    res.send({
      totalUsers,
      totalVendors,
      totalCustomers,
      totalMenuItems,
      pendingMenuItems,
      totalTransactions,
      revenue: revenueRows[0]?.total ?? 0,
      itemsByStatus,
    });
  },
);

app.get('/api/admin/users', verifyToken, verifyAdmin, async (req, res) => {
  const { role } = req.query;
  if (role && !['vendor', 'customer', 'admin'].includes(role))
    throw bad(400, 'role: unknown role');
  const search = String(req.query.q ?? '')
    .trim()
    .slice(0, 80);

  const filter = {};
  if (role) filter.role = role;
  if (search)
    filter.$or = ['name', 'email'].map((field) => ({
      [field]: { $regex: escapeRegex(search), $options: 'i' },
    }));

  const result = await users
    .find(filter)
    .sort({ createdAt: -1 })
    .limit(200)
    .toArray();
  res.send(result.map(userView));
});

app.get('/api/admin/users/:id', verifyToken, verifyAdmin, async (req, res) => {
  const id = oid(req.params.id);
  const user = await users.findOne({ _id: id });
  if (!user) throw bad(404, 'User not found');
  const [itemCount, orderCount] = await Promise.all([
    items.countDocuments({ vendorId: id }),
    orders.countDocuments(
      user.role === 'vendor' ? { vendorId: id } : { customerId: id },
    ),
  ]);
  res.send({ ...userView(user), itemCount, orderCount });
});

app.patch(
  '/api/admin/users/:id/block',
  verifyToken,
  verifyAdmin,
  async (req, res) => {
    const { blocked } = req.body;
    if (typeof blocked !== 'boolean')
      throw bad(400, 'blocked: must be true or false');
    const target = await users.findOne({ _id: oid(req.params.id) });
    if (!target) throw bad(404, 'User not found');
    if (target.role === 'admin')
      throw bad(403, 'Admin accounts cannot be blocked');
    await users.updateOne(
      { _id: target._id },
      { $set: { isBlocked: blocked } },
    );
    res.send(userView({ ...target, isBlocked: blocked }));
  },
);

app.get('/api/admin/menu-items', verifyToken, verifyAdmin, async (req, res) => {
  const { status } = req.query;
  if (status && !ITEM_STATUSES.includes(status))
    throw bad(400, 'status: unknown status');
  const search = String(req.query.q ?? '')
    .trim()
    .slice(0, 80);

  const match = {};
  if (status) match.status = status;
  if (search) {
    const rx = { $regex: escapeRegex(search), $options: 'i' };
    match.$or = [
      { itemName: rx },
      { category: rx },
      { location: rx },
      { 'vendor.name': rx },
      { 'vendor.businessName': rx },
    ];
  }
  res.send(
    await items
      .aggregate([
        ...vendorLookup,
        { $match: match },
        { $sort: { createdAt: -1 } },
        { $limit: 200 },
      ])
      .toArray(),
  );
});

app.patch(
  '/api/admin/menu-items/:id/status',
  verifyToken,
  verifyAdmin,
  async (req, res) => {
    const { status } = req.body;
    if (!ITEM_STATUSES.includes(status))
      throw bad(400, 'status: unknown status');
    const result = await items.findOneAndUpdate(
      { _id: oid(req.params.id) },
      { $set: { status } },
      { returnDocument: 'after' },
    );
    if (!result) throw bad(404, 'Menu item not found');
    res.send(result);
  },
);

app.delete(
  '/api/admin/menu-items/:id',
  verifyToken,
  verifyAdmin,
  async (req, res) => {
    const id = oid(req.params.id);
    const { deletedCount } = await items.deleteOne({ _id: id });
    if (!deletedCount) throw bad(404, 'Menu item not found');
    await orders.updateMany(
      { itemId: id, status: 'pending' },
      { $set: { status: 'cancelled' } },
    );
    res.send({ deleted: true });
  },
);

// Read-only on purpose: there is no route that creates or edits payment records
app.get(
  '/api/admin/transactions',
  verifyToken,
  verifyAdmin,
  async (req, res) => {
    const result = await transactions
      .aggregate([
        { $sort: { createdAt: -1 } },
        { $limit: 200 },
        {
          $lookup: {
            from: 'user',
            localField: 'vendorId',
            foreignField: '_id',
            as: 'vendor',
            pipeline: [
              { $project: { name: 1, email: 1, businessName: 1, image: 1 } },
            ],
          },
        },
        { $unwind: { path: '$vendor', preserveNullAndEmptyArrays: true } },
      ])
      .toArray();
    res.send(result);
  },
);

// ---------- Stripe webhook ----------
// Premium is switched on, renewed or switched off ONLY here, after Stripe's signature is verified.
const periodEnd = (sub) =>
  new Date(sub.items.data[0].current_period_end * 1000);

const setPremium = (vendorId, sub) =>
  users.updateOne(
    { _id: oid(vendorId), role: 'vendor' },
    {
      $set: {
        subscriptionPlan: 'premium',
        subscriptionExpiresAt: periodEnd(sub),
        subscriptionCancelling: sub.cancel_at_period_end,
      },
    },
  );

const setFree = (vendorId) =>
  users.updateOne(
    { _id: oid(vendorId) },
    {
      $set: {
        subscriptionPlan: 'free',
        subscriptionExpiresAt: null,
        subscriptionCancelling: false,
      },
    },
  );

// Stripe may send the same event twice, so the unique stripeInvoiceId makes this safe to repeat
const saveTransaction = (tx) =>
  transactions.updateOne(
    { stripeInvoiceId: tx.stripeInvoiceId },
    { $setOnInsert: { plan: 'premium', createdAt: new Date(), ...tx } },
    { upsert: true },
  );

async function stripeWebhook(req, res) {
  let event;
  try {
    event = stripe.webhooks.constructEvent(
      req.body,
      req.headers['stripe-signature'],
      process.env.STRIPE_WEBHOOK_SECRET,
    );
  } catch {
    return res.status(400).send({ error: 'Invalid webhook signature' });
  }

  const object = event.data.object;

  // First payment
  if (event.type === 'checkout.session.completed') {
    const vendorId = object.metadata?.vendorId;
    if (
      object.mode === 'subscription' &&
      object.payment_status === 'paid' &&
      vendorId
    ) {
      const sub = await stripe.subscriptions.retrieve(object.subscription);
      await setPremium(vendorId, sub);
      await saveTransaction({
        vendorId: oid(vendorId),
        amount: object.amount_total / 100,
        currency: object.currency,
        stripeSessionId: object.id,
        stripeSubscriptionId: sub.id,
        stripeInvoiceId: object.invoice ?? `session_${object.id}`,
        status: 'paid',
      });
    }
  }

  // Renewals (the first invoice is handled above) and failed payments
  if (
    event.type === 'invoice.paid' ||
    event.type === 'invoice.payment_failed'
  ) {
    const subId = object.parent?.subscription_details?.subscription;
    const paid = event.type === 'invoice.paid';
    if (subId && !(paid && object.billing_reason !== 'subscription_cycle')) {
      const sub = await stripe.subscriptions.retrieve(
        typeof subId === 'string' ? subId : subId.id,
      );
      if (sub.metadata.vendorId) {
        if (paid) await setPremium(sub.metadata.vendorId, sub);
        await saveTransaction({
          vendorId: oid(sub.metadata.vendorId),
          amount: (paid ? object.amount_paid : object.amount_due) / 100,
          currency: object.currency,
          stripeSubscriptionId: sub.id,
          stripeInvoiceId: object.id,
          status: paid ? 'paid' : 'failed',
        });
      }
    }
  }

  // Cancelled from the Stripe side, or the flag for "ends at period end" changed
  if (
    event.type === 'customer.subscription.updated' &&
    object.metadata.vendorId
  ) {
    const sub = await stripe.subscriptions.retrieve(object.id);
    if (['active', 'trialing'].includes(sub.status))
      await setPremium(sub.metadata.vendorId, sub);
    else if (['canceled', 'unpaid', 'incomplete_expired'].includes(sub.status))
      await setFree(sub.metadata.vendorId);
  }

  // The paid period is over
  if (
    event.type === 'customer.subscription.deleted' &&
    object.metadata.vendorId
  ) {
    const latest = await transactions.findOne(
      { vendorId: oid(object.metadata.vendorId), status: 'paid' },
      { sort: { createdAt: -1 } },
    );
    if (!latest || latest.stripeSubscriptionId === object.id)
      await setFree(object.metadata.vendorId);
  }
}
app.get('/', (req, res) => {
  res.send({ name: 'PizzaHub API', status: 'ok' });
});

app.get('/api/health', (req, res) => {
  res.send({ status: 'ok' });
});

app.use((req, res) => {
  res.status(404).send({ error: 'Route not found' });
});

app.use((err, req, res, next) => {
  if (err.status)
    return res.status(err.status).send({ error: err.message, code: err.code });
  console.error(err);
  res
    .status(500)
    .send({ error: 'Something went wrong on our side. Please try again.' });
});

if (!process.env.VERCEL) {
  app.listen(port, () => console.log(`server is running on port ${port}`));
}
export default app;
