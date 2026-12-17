# PizzaHub Server

Backend API for the PizzaHub pizza-ordering platform. Built with **Express.js**, **MongoDB**, and **Better Auth** for authentication, with **Stripe** for premium subscription handling.

---

## Table of Contents

1. [Prerequisites](#prerequisites)
2. [Environment Setup](#environment-setup)
3. [Running Locally](#running-locally)
4. [Environment Variables](#environment-variables)
5. [API Overview](#api-overview)
6. [Deployment](#deployment)
7. [Project Structure](#project-structure)
8. [Troubleshooting](#troubleshooting)

---

## Prerequisites

- **Node.js** >= 20 (v24.18.0 confirmed working)
- **MongoDB** Atlas account (cloud) or local instance
- **Stripe** account with webhook endpoints configured
- **Better Auth** deployment (Vercel or self-hosted)
- **Git** for version control

---

## Environment Setup

### 1. Clone the repository

```bash
git clone <repository-url>
cd Pizza_Hub_Server_Original
```

### 2. Install dependencies

```bash
npm install
```

### 3. Configure environment variables

Copy the example env file and fill in your values:

```bash
cp .env.example .env
```

**Required `.env` variables:**

| Variable                | Description                                                                        | Example                                                                                                                                                                                                                                              |
| ----------------------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MONGODB_URI`           | MongoDB connection string (Atlas format recommended)                               | `mongodb://pizza_hub:XRDIEXr1obkmuZAZ@ac-gzpbkrg-shard-00-00.bbfgvi2.mongodb.net:27017,ac-gzpbkrg-shard-00-01.bbfgvi2.mongodb.net:27017,ac-gzpbkrg-shard-00-02.bbfgvi2.mongodb.net:27017/?ssl=true&replicaSet=atlas-52iv10-shard-0&authSource=admin` |
| `MONGODB_DB`            | Database name                                                                      | `pizza_hub`                                                                                                                                                                                                                                          |
| `BETTER_AUTH_URL`       | Public URL of your Better Auth instance (must match issuer/audience in JWT tokens) | `https://pizza-hub-flame.vercel.app`                                                                                                                                                                                                                 |
| `CLIENT_URLS`           | Comma-separated list of frontend origins for CORS/redirects                        | `https://pizza-hub-flame.vercel.app,http://localhost:3000`                                                                                                                                                                                           |
| `STRIPE_SECRET_KEY`     | Stripe secret key (starts with `sk_test_` or `sk_live_`)                           | `sk_test_...`                                                                                                                                                                                                                                        |
| `STRIPE_WEBHOOK_SECRET` | Stripe webhook signing secret (from dashboard)                                     | `whsec_...`                                                                                                                                                                                                                                          |
| `PORT`                  | Server port (defaults to `5000` or Vercel's assigned port)                         | `5000`                                                                                                                                                                                                                                               |
| `BETTER_AUTH_SECRET`    | Better Auth secret key (keep secret!)                                              | `MygeyXxRWV6oQ836EvmBLkBBmTqOWpzv`                                                                                                                                                                                                                   |

**Important:** The `.env` file is gitignored. All variables must be set on your hosting platform (Vercel, Railway, etc.) or in a local `.env` that is **never committed**.

### 4. Local development

```bash
# Run in development mode (starts Express + watches file changes)
npm run dev

# Or simply:
node index.js
```

The server will start on `http://localhost:5000` (or the port defined in `PORT`).

---

## API Overview

The server exposes REST endpoints grouped by feature:

| Feature                 | Base Path                                                                                                                                                                                    | Auth Required   |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| **Public menu**         | `/api/menu`, `/api/menu/featured`, `/api/menu/locations`, `/api/stats`                                                                                                                       | No              |
| **Customer orders**     | `/api/orders`, `/api/orders/mine`, `/api/orders/:id/cancel`                                                                                                                                  | User (customer) |
| **Vendor menu**         | `/api/vendor/items`, `/api/vendor/items/:id`, `/api/vendor/items/:id/availability`, `/api/vendor/orders`, `/api/vendor/orders/:id`                                                           | Vendor (JWT)    |
| **Vendor subscription** | `/api/vendor/subscription`, `/api/vendor/subscription/confirm`, `/api/vendor/subscription/checkout`, `/api/vendor/subscription/cancel`, `/api/vendor/subscription/resume`                    | Vendor (JWT)    |
| **Profile**             | `/api/me`, `/api/me` (patch)                                                                                                                                                                 | User (any role) |
| **Admin**               | `/api/admin/overview`, `/api/admin/users`, `/api/admin/users/:id/block`, `/api/admin/menu-items`, `/api/admin/menu-items/:id/status`, `/api/admin/menu-items/:id`, `/api/admin/transactions` | Admin (JWT)     |

### Authentication

All vendor/admin routes use `verifyToken` then `verifyVendor` / `verifyAdmin`. The JWT must be sent as:

```
Authorization: Bearer <token>
```

Tokens are issued by Better Auth at `/{baseURL}/api/auth/token`. The `iss` and `aud` claims in the JWT **must** match the `BETTER_AUTH_URL` environment variable.

### Key behaviors

- **Menu items** go through a pending → approved → active lifecycle. Free vendors are limited to 3 active items; Premium vendors have unlimited items.
- **Stripe webhooks** are the _only_ way to change subscription status. The webhook endpoint is `/api/webhooks/stripe`.
- **Image URLs** must be hosted on `ibb.co` (the `imageUrl` validator enforces this).
- **Object IDs** in route parameters must be valid 24-character hex strings (`/api/menu/:id`).

---

## Deployment

### Vercel (recommended)

1. Link your repository to Vercel.
2. Add all environment variables in the Vercel dashboard (**Project → Settings → Environment Variables**) for both **Production** and **Preview** environments.
3. Deploy:

```bash
npx vercel --prod
```

### Important notes for Vercel

- The server uses `if (!process.env.VERCEL) { app.listen(...) }` — it will **not** listen on a port when running on Vercel (serverless functions handle routing).
- `MONGODB_URI` must point to a **cluster-accessible** MongoDB (Atlas over internet, not localhost).
- `BETTER_AUTH_URL` must be the **deployed** Vercel URL (e.g., `https://pizzahub-server-xxx.vercel.app`), **not** `http://localhost:3000`.
- After adding env vars, redeploy: `npx vercel --prod`.

---

## Project Structure

```
Pizza_Hub_Server_Original/
├── index.js              # Main Express app (all routes, middleware, DB setup)
├── package.json          # Dependencies and scripts
├── .env                # Local overrides (gitignored)
├── .gitignore          # git exclusions (.env, node_modules, .vercel)
├── .vercel/            # Vercel project linkage (do not commit/share)
├── vercel.json         # Vercel configuration (if present)
└── README.md           # This file
```

---

## Troubleshooting

| Symptom                                             | Likely Cause                                                                  | Fix                                                                                               |
| --------------------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `401 Invalid or expired token` on all vendor routes | `BETTER_AUTH_URL` points to wrong origin (localhost vs deployed URL)          | Set `BETTER_AUTH_URL` to the **deployed** Vercel URL                                              |
| `MongoTopologyClosedError` in Vercel logs           | Module-level `MongoClient` never connected, topology closed in warm instances | Ensure `MONGODB_URI` is correct and redeploy; consider adding `await client.connect()` at startup |
| Stripe webhook `Invalid signature`                  | `STRIPE_WEBHOOK_SECRET` mismatch                                              | Verify the secret matches the one in your Stripe dashboard for the constructed endpoint           |
| `404 Route not found` on working endpoints          | Vercel function cold start                                                    | Redeploy; ensure all env vars are present in production                                           |
| Images won't upload/validate                        | Image URL doesn't end with `ibb.co`                                           | Use ImgBB or another host; the validator only accepts `ibb.co` hostnames                          |
| Free vendor can't add 4th item                      | `activeItemCount` check blocks at `FREE_ITEM_LIMIT (3)`                       | Upgrade to Premium or delete an existing item                                                     |

---

## Development Notes

- **Better Auth** integration: The server fetches JWKS from `${BETTER_AUTH_URL}/api/auth/jwks` at runtime. The same URL is used to verify incoming JWTs.
- **Stripe** flow: Checkout sessions are created at `/api/vendor/subscription/checkout`, confirmed at `/api/vendor/subscription/confirm`, and the webhook at `/api/webhooks/stripe` handles upgrades/cancellations/renewals.
- **Indexes** are created at startup on `menuItems` (status + createdAt), `orders` (customerId + createdAt, vendorId + createdAt), and `transactions` (stripeInvoiceId, unique).
- **Error handling**: Custom `bad(status, message, code)` helper returns structured errors `{ error, code, status }`. Global error middleware maps status codes to appropriate HTTP responses.

---

## License

## This project is provided for educational/demo purposes. See the repository for license details if applicable.

## Contact

For questions or support, open an issue in the repository or contact the maintainers.
