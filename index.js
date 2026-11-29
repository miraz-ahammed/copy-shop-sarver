const express = require('express');
const cors = require('cors');
require('dotenv').config();
const crypto = require('crypto');
const { MongoClient, ServerApiVersion, ObjectId } = require('mongodb');

// "querySrv ETIMEOUT" error ঠেকাতে Google/Cloudflare DNS ব্যবহার
// (কানেক্ট হয়ে গেলে ইচ্ছে হলে এই দুই লাইন মুছে দিতে পারেন)
const dns = require('node:dns');
dns.setServers(['8.8.8.8', '1.1.1.1']);

const app = express();
const port = process.env.PORT || 5000;
const uri = process.env.MONGODB_URI;

// Middleware
app.use(cors());
app.use(express.json());

// Create a MongoClient with a MongoClientOptions object to set the Stable API version
const client = new MongoClient(uri, {
  serverSelectionTimeoutMS: 10000,
  serverApi: {
    version: ServerApiVersion.v1,
    strict: true,
    deprecationErrors: true,
  }
});

// Collections (run() এ কানেক্ট হওয়ার পর সেট হয়)
let productsCollection;
let blogsCollection;
let galleryCollection;
let contactsCollection;
let ordersCollection;

async function run() {
  try {
    await client.connect();
    await client.db("admin").command({ ping: 1 });
    console.log("Pinged your deployment. You successfully connected to MongoDB!");

    const db = client.db("copy-shop");
    productsCollection = db.collection("products");
    blogsCollection = db.collection("blogs");
    galleryCollection = db.collection("gallery");
    contactsCollection = db.collection("contacts");
    ordersCollection = db.collection("orders");
  } catch (error) {
    console.error("MongoDB connection error:", error);
  }
}
run();

// ডাটাবেস তৈরি না হলে পরিষ্কার বার্তা দিন
app.use((req, res, next) => {
  if (!productsCollection && req.path !== '/') {
    return res.status(503).json({ message: 'Database not connected yet, try again in a moment' });
  }
  next();
});

// Basic test route
app.get('/', (req, res) => {
  res.send('Server is running');
});

// ---------- Products (সবার জন্য, শুধু পড়া) ----------

// সব প্রোডাক্ট (?category=hot বা ?category=cold দিয়ে ফিল্টার)
app.get('/products', async (req, res) => {
  try {
    const filter = req.query.category ? { category: req.query.category } : {};
    const result = await productsCollection.find(filter).toArray();
    res.json(result);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// একটা প্রোডাক্ট
app.get('/products/:id', async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid id' });
    }
    const item = await productsCollection.findOne({ _id: new ObjectId(req.params.id) });
    if (!item) return res.status(404).json({ message: 'Not found' });
    res.json(item);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// ---------- Blogs ----------

app.get('/blogs', async (req, res) => {
  try {
    const result = await blogsCollection.find().sort({ order: 1 }).toArray();
    res.json(result);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// ---------- Gallery ----------

app.get('/gallery', async (req, res) => {
  try {
    const result = await galleryCollection.find().sort({ order: 1 }).toArray();
    res.json(result);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// ---------- Contact ----------

// Contact ফর্ম থেকে বার্তা সেভ
app.post('/contact', async (req, res) => {
  try {
    const { name, email, message } = req.body;
    if (!name || !email || !message) {
      return res.status(400).json({ message: 'name, email and message are required' });
    }
    const result = await contactsCollection.insertOne({
      name: String(name).trim(),
      email: String(email).trim(),
      message: String(message).trim(),
      createdAt: new Date(),
    });
    res.status(201).json({ _id: result.insertedId });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// ---------- Orders ----------

// নতুন অর্ডার। দাম ক্লায়েন্ট থেকে নেওয়া হয় না, ডাটাবেস থেকে হিসাব হয়।
app.post('/orders', async (req, res) => {
  try {
    const { name, phone, address, note, items } = req.body;
    if (!name || !phone || !address) {
      return res.status(400).json({ message: 'name, phone and address are required' });
    }
    if (!Array.isArray(items) || items.length === 0 || items.length > 50) {
      return res.status(400).json({ message: 'Cart is empty' });
    }

    // পেমেন্ট: cod অথবা bkash
    const method = req.body.payment === 'bkash' ? 'bkash' : 'cod';
    let bkash = null;
    if (method === 'bkash') {
      const trxId = String(req.body.trxId || '').trim().toUpperCase();
      const senderNumber = String(req.body.bkashNumber || '').trim();
      if (!/^[A-Z0-9]{8,12}$/.test(trxId)) {
        return res.status(400).json({ message: 'Enter a valid bKash TrxID' });
      }
      if (!/^01\d{9}$/.test(senderNumber)) {
        return res.status(400).json({ message: 'Enter your bKash number (01XXXXXXXXX)' });
      }
      if (await ordersCollection.findOne({ 'bkash.trxId': trxId })) {
        return res.status(400).json({ message: 'This TrxID was already used' });
      }
      bkash = { trxId, senderNumber };
    }

    const wanted = items.map((i) => ({
      productId: String(i.productId),
      qty: Math.floor(Number(i.qty)),
    }));
    if (wanted.some((i) => !ObjectId.isValid(i.productId) || !(i.qty >= 1 && i.qty <= 20))) {
      return res.status(400).json({ message: 'Invalid cart items' });
    }

    const products = await productsCollection
      .find({ _id: { $in: wanted.map((i) => new ObjectId(i.productId)) } })
      .toArray();
    const byId = new Map(products.map((p) => [String(p._id), p]));

    const lines = [];
    for (const w of wanted) {
      const p = byId.get(w.productId);
      if (!p) return res.status(400).json({ message: 'A product in your cart no longer exists' });
      lines.push({ productId: p._id, name: p.name, price: p.price, qty: w.qty });
    }
    const total = lines.reduce((sum, l) => sum + l.price * l.qty, 0);

    const result = await ordersCollection.insertOne({
      name: String(name).trim(),
      phone: String(phone).trim(),
      address: String(address).trim(),
      note: String(note || '').trim(),
      items: lines,
      total,
      status: 'pending',
      payment: method,
      paymentStatus: method === 'bkash' ? 'unverified' : 'cod',
      bkash,
      createdAt: new Date(),
    });
    res.status(201).json({ _id: result.insertedId, total, payment: method });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// ---------- Admin (ADMIN_KEY দিয়ে সুরক্ষিত) ----------

function adminOnly(req, res, next) {
  const key = process.env.ADMIN_KEY;
  if (!key) return res.status(503).json({ message: 'ADMIN_KEY is not set on the server' });
  const given = Buffer.from(String(req.headers['x-admin-key'] || ''));
  const real = Buffer.from(key);
  if (given.length !== real.length || !crypto.timingSafeEqual(given, real)) {
    return res.status(401).json({ message: 'Wrong admin key' });
  }
  next();
}

// অ্যাডমিন কী ঠিক আছে কিনা যাচাই
app.get('/admin/ping', adminOnly, (req, res) => res.json({ ok: true }));

// সব অর্ডার + হিসাব (কয়টা অর্ডার, মোট টাকা)
app.get('/admin/orders', adminOnly, async (req, res) => {
  try {
    const all = await ordersCollection.find().sort({ createdAt: -1 }).toArray();
    const valid = all.filter((o) => o.status !== 'cancelled');
    const stats = {
      totalOrders: all.length,
      totalSales: valid.reduce((sum, o) => sum + o.total, 0), // বাতিল অর্ডার বাদে
      pending: all.filter((o) => o.status === 'pending').length,
      bkashToVerify: all.filter(
        (o) => o.payment === 'bkash' && o.paymentStatus === 'unverified' && o.status !== 'cancelled'
      ).length,
    };
    res.json({ stats, orders: all.slice(0, 200) });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// অর্ডারের স্ট্যাটাস বা পেমেন্ট যাচাই বদলানো
app.patch('/admin/orders/:id', adminOnly, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid id' });
    }
    const set = {};
    if (req.body.status !== undefined) {
      if (!['pending', 'confirmed', 'delivered', 'cancelled'].includes(req.body.status)) {
        return res.status(400).json({ message: 'Invalid status' });
      }
      set.status = req.body.status;
    }
    if (req.body.paymentStatus !== undefined) {
      if (!['unverified', 'verified'].includes(req.body.paymentStatus)) {
        return res.status(400).json({ message: 'Invalid paymentStatus' });
      }
      set.paymentStatus = req.body.paymentStatus;
    }
    if (!Object.keys(set).length) return res.status(400).json({ message: 'Nothing to update' });

    const r = await ordersCollection.updateOne({ _id: new ObjectId(req.params.id) }, { $set: set });
    if (!r.matchedCount) return res.status(404).json({ message: 'Not found' });
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// ---------- Admin: Products ----------

// প্রোডাক্টের তথ্য যাচাই ও পরিষ্কার করা
function cleanProduct(body) {
  const name = String(body.name || '').trim();
  const price = Number(body.price);
  const category = ['hot', 'cold'].includes(body.category) ? body.category : 'hot';
  const image = String(body.image || '').trim();
  const description = String(body.description || '').trim();

  if (!name || name.length > 80) return { error: 'Name is required (max 80 characters)' };
  if (!Number.isFinite(price) || price <= 0 || price > 100000) return { error: 'Enter a valid price' };
  if (image && !/^https?:\/\//i.test(image)) {
    return { error: 'Image must be a link starting with http:// or https://' };
  }
  return { data: { name, price, category, image, description } };
}

app.post('/admin/products', adminOnly, async (req, res) => {
  try {
    const { data, error } = cleanProduct(req.body);
    if (error) return res.status(400).json({ message: error });
    const result = await productsCollection.insertOne({ ...data, createdAt: new Date() });
    res.status(201).json({ _id: result.insertedId });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

app.put('/admin/products/:id', adminOnly, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ message: 'Invalid id' });
    const { data, error } = cleanProduct(req.body);
    if (error) return res.status(400).json({ message: error });
    const r = await productsCollection.updateOne(
      { _id: new ObjectId(req.params.id) },
      { $set: { ...data, updatedAt: new Date() } }
    );
    if (!r.matchedCount) return res.status(404).json({ message: 'Not found' });
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

app.delete('/admin/products/:id', adminOnly, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ message: 'Invalid id' });
    const r = await productsCollection.deleteOne({ _id: new ObjectId(req.params.id) });
    if (!r.deletedCount) return res.status(404).json({ message: 'Not found' });
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// শুধু একবার: নমুনা ডাটা বসানো (ডাটাবেস খালি থাকলে ব্রাউজারে /seed খুলুন)
app.get('/seed', async (req, res) => {
  try {
    if ((await productsCollection.countDocuments()) > 0) {
      return res.json({ message: 'Already has data' });
    }
    const items = [
      { name: 'Cappuccino', price: 260, category: 'hot' },
      { name: 'Iced Coffee', price: 290, category: 'cold' },
      { name: 'Espresso', price: 160, category: 'hot' },
      { name: 'Mocha', price: 310, category: 'hot' },
      { name: 'Caramel Macchiato', price: 330, category: 'hot' },
      { name: 'Vanilla Latte', price: 300, category: 'hot' },
      { name: 'Cold Brew', price: 270, category: 'cold' },
    ].map((p) => ({ ...p, image: '', description: '', createdAt: new Date() }));

    await productsCollection.insertMany(items);
    res.json({ message: `Inserted ${items.length} products` });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

app.listen(port, () => {
  console.log(`Server is listening on port ${port}`);
});