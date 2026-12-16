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

app.get('/', (req, res) => {
  res.send({ name: 'PizzaHub API', status: 'ok' });
});

app.get('/api/health', (req, res) => {
  res.send({ status: 'ok' });
});

app.listen(port, () => {
  console.log(`server is running on port ${port}`);
});
