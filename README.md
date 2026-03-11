# Solana Token Launchpad API

A production-ready REST API backend for a Solana token launchpad platform. Supports user authentication, token launch management, tiered pricing, whitelist control, referral codes, and token vesting schedules.

## Features

- **JWT Authentication** — Register/login with bcrypt password hashing
- **Token Launches** — Create and manage token sale campaigns with computed status
- **Tiered Pricing** — Sequential price tiers with overflow fallback to base price
- **Whitelist Management** — Optional per-launch address whitelisting
- **Referral Codes** — Discount codes with usage tracking and limits
- **Sybil Protection** — Purchase limits enforced per user across all wallets
- **Token Vesting** — Configurable cliff + linear vesting schedule with real-time status

## Tech Stack

- **Runtime:** Node.js + TypeScript
- **Framework:** Express.js
- **Database:** PostgreSQL via Prisma ORM
- **Auth:** JWT + bcryptjs

## Getting Started

### Prerequisites

- Node.js 18+
- PostgreSQL database

### Installation

```bash
git clone https://github.com/shrxyeh/fellowship-Q1.git
cd fellowship-Q1
npm install
```

### Configuration

Copy `.env.example` to `.env` and fill in your values:

```bash
cp .env.example .env
```

```env
DATABASE_URL=postgresql://user:password@localhost:5432/yourdb
JWT_SECRET=your-secret-key
```

### Run

```bash
npm install && source .env && npx prisma generate && npx prisma db push && npm start
```

Server starts on **port 3000**.

---

## API Reference

### Health

| Method | Endpoint | Auth | Description |
|--------|----------|------|-------------|
| GET | `/api/health` | No | Returns `{ status: "ok" }` |

### Authentication

| Method | Endpoint | Auth | Description |
|--------|----------|------|-------------|
| POST | `/api/auth/register` | No | Register — body: `{ email, password, name }` |
| POST | `/api/auth/login` | No | Login — body: `{ email, password }` |

Both return `{ token, user: { id, email, name } }`.

### Token Launches

| Method | Endpoint | Auth | Description |
|--------|----------|------|-------------|
| POST | `/api/launches` | Yes | Create a launch |
| GET | `/api/launches` | No | List launches — query: `?page&limit&status` |
| GET | `/api/launches/:id` | No | Get launch by ID |
| PUT | `/api/launches/:id` | Creator | Update launch |

**Computed status** on every launch response:
- `UPCOMING` — before `startsAt`
- `ACTIVE` — between `startsAt` and `endsAt`, not sold out
- `ENDED` — after `endsAt`
- `SOLD_OUT` — total purchased ≥ `totalSupply`

**Create launch body:**
```json
{
  "name": "My Token",
  "symbol": "MTK",
  "totalSupply": 1000000,
  "pricePerToken": "0.01",
  "startsAt": "2024-06-01T00:00:00Z",
  "endsAt": "2024-06-30T23:59:59Z",
  "maxPerWallet": 10000,
  "description": "Optional description",
  "tiers": [
    { "minAmount": 0, "maxAmount": 100000, "pricePerToken": "0.005" }
  ],
  "vesting": {
    "cliffDays": 30,
    "vestingDays": 180,
    "tgePercent": 10
  }
}
```

### Whitelist (Creator Only)

| Method | Endpoint | Description |
|--------|----------|-------------|
| POST | `/api/launches/:id/whitelist` | Add addresses — body: `{ addresses: string[] }` |
| GET | `/api/launches/:id/whitelist` | Get whitelist |
| DELETE | `/api/launches/:id/whitelist/:address` | Remove address |

### Referral Codes (Creator Only)

| Method | Endpoint | Description |
|--------|----------|-------------|
| POST | `/api/launches/:id/referrals` | Create code — body: `{ code, discountPercent, maxUses }` |
| GET | `/api/launches/:id/referrals` | List all codes with `usedCount` |

### Purchases

| Method | Endpoint | Auth | Description |
|--------|----------|------|-------------|
| POST | `/api/launches/:id/purchase` | Yes | Record a purchase |
| GET | `/api/launches/:id/purchases` | Yes | List purchases (creator sees all, others see own) |

**Purchase body:**
```json
{
  "walletAddress": "So1anaWa11etAddress...",
  "amount": 500,
  "txSignature": "unique-tx-signature",
  "referralCode": "OPTIONAL_CODE"
}
```

Purchase validation enforces: launch must be ACTIVE, wallet must be whitelisted (if whitelist exists), user must not exceed `maxPerWallet`, supply must not be exceeded, and `txSignature` must be unique.

### Vesting

| Method | Endpoint | Auth | Description |
|--------|----------|------|-------------|
| GET | `/api/launches/:id/vesting?walletAddress=ADDR` | Yes | Get vesting status for a wallet |

**Response:**
```json
{
  "totalPurchased": 1000,
  "tgeAmount": 100,
  "cliffEndsAt": "2024-07-01T00:00:00Z",
  "vestedAmount": 450,
  "lockedAmount": 450,
  "claimableAmount": 550
}
```

---

## Database Schema

| Model | Description |
|-------|-------------|
| `User` | Registered users |
| `Launch` | Token sale campaigns |
| `LaunchTier` | Tiered pricing levels |
| `VestingConfig` | Vesting schedule per launch |
| `WhitelistEntry` | Allowed wallet addresses |
| `ReferralCode` | Discount codes |
| `Purchase` | Purchase records |

## License

MIT
