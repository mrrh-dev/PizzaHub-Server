import express from 'express';
import cors from 'cors';
import 'dotenv/config';
import { MongoClient, ObjectId } from 'mongodb';

const app = express();
const port = process.env.PORT || 5000;

// middlewire
app.use(cors());
app.use(express.json());

app.use((req, res, next) => {
  req.body ??= {};
  next();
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

app.get('/', (req, res) => {
  res.send({ name: 'PizzaHub API', status: 'ok' });
});

app.get('/api/health', (req, res) => {
  res.send({ status: 'ok' });
});

app.listen(port, () => {
  console.log(`server is running on port ${port}`);
});
