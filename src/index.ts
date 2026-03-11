import express, { NextFunction, Request, Response } from "express";
import { Prisma, PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";

const app = express();
const prisma = new PrismaClient();

app.use(express.json());

const PORT = 3000;
const JWT_SECRET: string = process.env.JWT_SECRET ?? "";

if (!JWT_SECRET) {
  throw new Error("JWT_SECRET is required");
}

type LaunchStatus = "SOLD_OUT" | "UPCOMING" | "ENDED" | "ACTIVE";

type DbClient = PrismaClient | Prisma.TransactionClient;

interface AuthTokenPayload {
  userId: string;
}

interface AuthRequest extends Request {
  userId?: string;
}

interface TierInput {
  minAmount: number;
  maxAmount: number;
  pricePerToken: Prisma.Decimal;
}

class HttpError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function asyncHandler(
  handler: (req: AuthRequest, res: Response, next: NextFunction) => Promise<void>
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    handler(req as AuthRequest, res, next).catch(next);
  };
}

function parseString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseInteger(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isInteger(parsed)) {
      return parsed;
    }
  }
  return null;
}

function parsePositiveInteger(value: unknown): number | null {
  const parsed = parseInteger(value);
  return parsed !== null && parsed > 0 ? parsed : null;
}

function parseNonNegativeInteger(value: unknown): number | null {
  const parsed = parseInteger(value);
  return parsed !== null && parsed >= 0 ? parsed : null;
}

function parseDecimal(value: unknown): Prisma.Decimal | null {
  if (value instanceof Prisma.Decimal) {
    return value;
  }
  if (typeof value === "number" || typeof value === "string") {
    const normalized = String(value).trim();
    if (normalized.length === 0) {
      return null;
    }
    try {
      const decimal = new Prisma.Decimal(normalized);
      if (!decimal.isFinite()) {
        return null;
      }
      return decimal;
    } catch {
      return null;
    }
  }
  return null;
}

function parseIsoDate(value: unknown): Date | null {
  if (typeof value !== "string") {
    return null;
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  return date;
}

function computeLaunchStatus(launch: {
  startsAt: Date;
  endsAt: Date;
  totalSupply: number;
}, totalPurchased: number): LaunchStatus {
  const now = new Date();
  if (totalPurchased >= launch.totalSupply) {
    return "SOLD_OUT";
  }
  if (now < launch.startsAt) {
    return "UPCOMING";
  }
  if (now > launch.endsAt) {
    return "ENDED";
  }
  return "ACTIVE";
}

async function getPurchasedTotalSupply(client: DbClient, launchId: string): Promise<number> {
  const aggregate = await client.purchase.aggregate({
    where: { launchId },
    _sum: { amount: true },
  });
  return aggregate._sum.amount ?? 0;
}

function computeTieredPrice(
  amount: number,
  launchPrice: Prisma.Decimal,
  tiers: TierInput[]
): Prisma.Decimal {
  if (tiers.length === 0) {
    return launchPrice.mul(amount);
  }

  let remaining = amount;
  let total = new Prisma.Decimal(0);

  for (const tier of tiers) {
    if (remaining <= 0) {
      break;
    }
    const capacity = Math.max(0, tier.maxAmount - tier.minAmount);
    if (capacity <= 0) {
      continue;
    }
    const consumed = Math.min(remaining, capacity);
    total = total.add(tier.pricePerToken.mul(consumed));
    remaining -= consumed;
  }

  if (remaining > 0) {
    total = total.add(launchPrice.mul(remaining));
  }

  return total;
}

function toJsonValue(value: unknown): unknown {
  if (value instanceof Prisma.Decimal) {
    return Number(value.toString());
  }
  if (Array.isArray(value)) {
    return value.map((item) => toJsonValue(item));
  }
  if (value instanceof Date || value === null) {
    return value;
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const output: Record<string, unknown> = {};
    for (const [key, nestedValue] of Object.entries(record)) {
      output[key] = toJsonValue(nestedValue);
    }
    return output;
  }
  return value;
}

function toJsonObject(value: unknown): Record<string, unknown> {
  const converted = toJsonValue(value);
  if (typeof converted === "object" && converted !== null && !Array.isArray(converted)) {
    return converted as Record<string, unknown>;
  }
  return {};
}

function serializePurchase(purchase: {
  id: string;
  userId: string;
  walletAddress: string;
  amount: number;
  totalCost: Prisma.Decimal;
  txSignature: string;
  launchId: string;
  referralCodeId: string | null;
  createdAt: Date;
}) {
  return {
    id: purchase.id,
    userId: purchase.userId,
    walletAddress: purchase.walletAddress,
    amount: purchase.amount,
    totalCost: Number(purchase.totalCost.toString()),
    txSignature: purchase.txSignature,
    launchId: purchase.launchId,
    referralCodeId: purchase.referralCodeId,
    createdAt: purchase.createdAt,
  };
}

const authMiddleware = (req: AuthRequest, res: Response, next: NextFunction): void => {
  const authorization = req.headers.authorization;
  if (!authorization || !authorization.startsWith("Bearer ")) {
    res.status(401).json({ error: "Missing or invalid token" });
    return;
  }

  const token = authorization.slice("Bearer ".length).trim();
  if (!token) {
    res.status(401).json({ error: "Missing or invalid token" });
    return;
  }

  try {
    const payload = jwt.verify(token, JWT_SECRET) as AuthTokenPayload;
    if (!payload || typeof payload.userId !== "string" || payload.userId.trim().length === 0) {
      res.status(401).json({ error: "Invalid token" });
      return;
    }
    req.userId = payload.userId;
    next();
  } catch {
    res.status(401).json({ error: "Invalid token" });
  }
};

app.get("/api/health", (_req: Request, res: Response) => {
  res.status(200).json({ status: "ok" });
});

app.post(
  "/api/auth/register",
  asyncHandler(async (req, res) => {
    const email = parseString(req.body?.email);
    const password = parseString(req.body?.password);
    const name = parseString(req.body?.name);

    if (!email || !password || !name) {
      res.status(400).json({ error: "Missing required fields" });
      return;
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    try {
      const user = await prisma.user.create({
        data: {
          email,
          password: hashedPassword,
          name,
        },
      });

      const token = jwt.sign({ userId: user.id }, JWT_SECRET, { expiresIn: "7d" });
      res.status(201).json({
        token,
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
        },
      });
    } catch (error: unknown) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        res.status(409).json({ error: "Email already exists" });
        return;
      }
      throw error;
    }
  })
);

app.post(
  "/api/auth/login",
  asyncHandler(async (req, res) => {
    const email = parseString(req.body?.email);
    const password = parseString(req.body?.password);

    if (!email || !password) {
      res.status(400).json({ error: "Missing required fields" });
      return;
    }

    const user = await prisma.user.findUnique({ where: { email } });
    if (!user) {
      res.status(401).json({ error: "Invalid credentials" });
      return;
    }

    const passwordMatches = await bcrypt.compare(password, user.password);
    if (!passwordMatches) {
      res.status(401).json({ error: "Invalid credentials" });
      return;
    }

    const token = jwt.sign({ userId: user.id }, JWT_SECRET, { expiresIn: "7d" });
    res.status(200).json({
      token,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
      },
    });
  })
);

app.post(
  "/api/launches",
  authMiddleware,
  asyncHandler(async (req, res) => {
    const name = parseString(req.body?.name);
    const symbol = parseString(req.body?.symbol);
    const totalSupply = parsePositiveInteger(req.body?.totalSupply);
    const pricePerToken = parseDecimal(req.body?.pricePerToken);
    const startsAt = parseIsoDate(req.body?.startsAt);
    const endsAt = parseIsoDate(req.body?.endsAt);
    const maxPerWallet = parsePositiveInteger(req.body?.maxPerWallet);
    const description = req.body?.description == null ? null : parseString(req.body?.description);

    if (!name || !symbol || !totalSupply || !pricePerToken || !startsAt || !endsAt || !maxPerWallet) {
      res.status(400).json({ error: "Missing required fields" });
      return;
    }

    if (pricePerToken.lte(0)) {
      res.status(400).json({ error: "pricePerToken must be positive" });
      return;
    }

    if (endsAt <= startsAt) {
      res.status(400).json({ error: "endsAt must be after startsAt" });
      return;
    }

    const rawTiers = req.body?.tiers;
    const normalizedTiers: Array<{ minAmount: number; maxAmount: number; pricePerToken: Prisma.Decimal }> = [];

    if (rawTiers !== undefined) {
      if (!Array.isArray(rawTiers)) {
        res.status(400).json({ error: "tiers must be an array" });
        return;
      }

      for (let index = 0; index < rawTiers.length; index += 1) {
        const tier = rawTiers[index] as Record<string, unknown>;
        const minAmount = parseNonNegativeInteger(tier?.minAmount);
        const maxAmount = parseNonNegativeInteger(tier?.maxAmount);
        const tierPrice = parseDecimal(tier?.pricePerToken);

        if (minAmount === null || maxAmount === null || tierPrice === null) {
          res.status(400).json({ error: "Each tier requires valid minAmount, maxAmount, and pricePerToken" });
          return;
        }

        if (tierPrice.lte(0)) {
          res.status(400).json({ error: "Tier pricePerToken must be positive" });
          return;
        }

        if (maxAmount <= minAmount) {
          res.status(400).json({ error: "Tier maxAmount must be greater than minAmount" });
          return;
        }

        if (index > 0) {
          const previous = normalizedTiers[index - 1];
          if (minAmount < previous.maxAmount) {
            res.status(400).json({ error: "Tiers must be ordered and non-overlapping" });
            return;
          }
        }

        normalizedTiers.push({ minAmount, maxAmount, pricePerToken: tierPrice });
      }
    }

    const rawVesting = req.body?.vesting;
    let normalizedVesting: { cliffDays: number; vestingDays: number; tgePercent: number } | null = null;

    if (rawVesting !== undefined) {
      if (typeof rawVesting !== "object" || rawVesting === null || Array.isArray(rawVesting)) {
        res.status(400).json({ error: "vesting must be an object" });
        return;
      }

      const vestingObject = rawVesting as Record<string, unknown>;
      const cliffDays = parseNonNegativeInteger(vestingObject.cliffDays);
      const vestingDays = parseNonNegativeInteger(vestingObject.vestingDays);
      const tgePercent = parseNonNegativeInteger(vestingObject.tgePercent);

      if (cliffDays === null || vestingDays === null || tgePercent === null) {
        res.status(400).json({ error: "Vesting requires cliffDays, vestingDays, and tgePercent" });
        return;
      }

      if (tgePercent < 0 || tgePercent > 100) {
        res.status(400).json({ error: "tgePercent must be between 0 and 100" });
        return;
      }

      normalizedVesting = { cliffDays, vestingDays, tgePercent };
    }

    const launch = await prisma.launch.create({
      data: {
        name,
        symbol,
        totalSupply,
        pricePerToken,
        startsAt,
        endsAt,
        maxPerWallet,
        description,
        creatorId: req.userId as string,
        tiers: normalizedTiers.length
          ? {
              create: normalizedTiers.map((tier) => ({
                minAmount: tier.minAmount,
                maxAmount: tier.maxAmount,
                pricePerToken: tier.pricePerToken,
              })),
            }
          : undefined,
        vesting: normalizedVesting
          ? {
              create: normalizedVesting,
            }
          : undefined,
      },
      include: {
        tiers: { orderBy: { minAmount: "asc" } },
        vesting: true,
      },
    });

    const responsePayload = {
      ...toJsonObject(launch),
      status: computeLaunchStatus(launch, 0),
    };

    res.status(201).json(responsePayload);
  })
);

app.get(
  "/api/launches",
  asyncHandler(async (req, res) => {
    const page = parseInteger(req.query.page);
    const limit = parseInteger(req.query.limit);

    const normalizedPage = page && page > 0 ? page : 1;
    const normalizedLimit = limit && limit > 0 ? Math.min(limit, 100) : 10;

    const statusQueryRaw = parseString(req.query.status);
    const validStatuses: LaunchStatus[] = ["SOLD_OUT", "UPCOMING", "ENDED", "ACTIVE"];
    const normalizedStatusFilter: LaunchStatus | null =
      statusQueryRaw && validStatuses.includes(statusQueryRaw as LaunchStatus)
        ? (statusQueryRaw as LaunchStatus)
        : null;

    const launches = await prisma.launch.findMany({
      include: {
        tiers: { orderBy: { minAmount: "asc" } },
        vesting: true,
      },
      orderBy: { createdAt: "desc" },
    });

    const launchesWithStatus = await Promise.all(
      launches.map(async (launch) => {
        const purchased = await getPurchasedTotalSupply(prisma, launch.id);
        const status = computeLaunchStatus(launch, purchased);
        return {
          launch,
          status,
        };
      })
    );

    const filtered = normalizedStatusFilter
      ? launchesWithStatus.filter((item) => item.status === normalizedStatusFilter)
      : launchesWithStatus;

    const total = filtered.length;
    const offset = (normalizedPage - 1) * normalizedLimit;
    const pageItems = filtered.slice(offset, offset + normalizedLimit);

    res.status(200).json({
      launches: pageItems.map((item) => ({
        ...toJsonObject(item.launch),
        status: item.status,
      })),
      total,
      page: normalizedPage,
      limit: normalizedLimit,
    });
  })
);

app.get(
  "/api/launches/:id",
  asyncHandler(async (req, res) => {
    const launch = await prisma.launch.findUnique({
      where: { id: req.params.id },
      include: {
        tiers: { orderBy: { minAmount: "asc" } },
        vesting: true,
      },
    });

    if (!launch) {
      res.status(404).json({ error: "Launch not found" });
      return;
    }

    const purchased = await getPurchasedTotalSupply(prisma, launch.id);
    const status = computeLaunchStatus(launch, purchased);

    res.status(200).json({
      ...toJsonObject(launch),
      status,
    });
  })
);

app.put(
  "/api/launches/:id",
  authMiddleware,
  asyncHandler(async (req, res) => {
    const existingLaunch = await prisma.launch.findUnique({
      where: { id: req.params.id },
      include: {
        tiers: { orderBy: { minAmount: "asc" } },
        vesting: true,
      },
    });

    if (!existingLaunch) {
      res.status(404).json({ error: "Launch not found" });
      return;
    }

    if (existingLaunch.creatorId !== req.userId) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }

    const data: Prisma.LaunchUpdateInput = {};

    if (req.body?.name !== undefined) {
      const name = parseString(req.body.name);
      if (!name) {
        res.status(400).json({ error: "name must be a non-empty string" });
        return;
      }
      data.name = name;
    }

    if (req.body?.symbol !== undefined) {
      const symbol = parseString(req.body.symbol);
      if (!symbol) {
        res.status(400).json({ error: "symbol must be a non-empty string" });
        return;
      }
      data.symbol = symbol;
    }

    if (req.body?.totalSupply !== undefined) {
      const totalSupply = parsePositiveInteger(req.body.totalSupply);
      if (!totalSupply) {
        res.status(400).json({ error: "totalSupply must be a positive integer" });
        return;
      }
      data.totalSupply = totalSupply;
    }

    if (req.body?.pricePerToken !== undefined) {
      const pricePerToken = parseDecimal(req.body.pricePerToken);
      if (!pricePerToken || pricePerToken.lte(0)) {
        res.status(400).json({ error: "pricePerToken must be a positive number" });
        return;
      }
      data.pricePerToken = pricePerToken;
    }

    if (req.body?.maxPerWallet !== undefined) {
      const maxPerWallet = parsePositiveInteger(req.body.maxPerWallet);
      if (!maxPerWallet) {
        res.status(400).json({ error: "maxPerWallet must be a positive integer" });
        return;
      }
      data.maxPerWallet = maxPerWallet;
    }

    let updatedStartsAt = existingLaunch.startsAt;
    let updatedEndsAt = existingLaunch.endsAt;

    if (req.body?.startsAt !== undefined) {
      const startsAt = parseIsoDate(req.body.startsAt);
      if (!startsAt) {
        res.status(400).json({ error: "startsAt must be a valid ISO date" });
        return;
      }
      updatedStartsAt = startsAt;
      data.startsAt = startsAt;
    }

    if (req.body?.endsAt !== undefined) {
      const endsAt = parseIsoDate(req.body.endsAt);
      if (!endsAt) {
        res.status(400).json({ error: "endsAt must be a valid ISO date" });
        return;
      }
      updatedEndsAt = endsAt;
      data.endsAt = endsAt;
    }

    if (updatedEndsAt <= updatedStartsAt) {
      res.status(400).json({ error: "endsAt must be after startsAt" });
      return;
    }

    if (req.body?.description !== undefined) {
      if (req.body.description === null) {
        data.description = null;
      } else {
        const description = parseString(req.body.description);
        if (!description) {
          res.status(400).json({ error: "description must be a non-empty string or null" });
          return;
        }
        data.description = description;
      }
    }

    const updated = await prisma.launch.update({
      where: { id: existingLaunch.id },
      data,
      include: {
        tiers: { orderBy: { minAmount: "asc" } },
        vesting: true,
      },
    });

    const purchased = await getPurchasedTotalSupply(prisma, updated.id);

    res.status(200).json({
      ...toJsonObject(updated),
      status: computeLaunchStatus(updated, purchased),
    });
  })
);

app.post(
  "/api/launches/:id/whitelist",
  authMiddleware,
  asyncHandler(async (req, res) => {
    const launch = await prisma.launch.findUnique({ where: { id: req.params.id } });
    if (!launch) {
      res.status(404).json({ error: "Launch not found" });
      return;
    }

    if (launch.creatorId !== req.userId) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }

    if (!Array.isArray(req.body?.addresses)) {
      res.status(400).json({ error: "addresses must be an array of strings" });
      return;
    }

    const rawAddresses = req.body.addresses as unknown[];
    const addresses = rawAddresses
      .map((value: unknown) => parseString(value))
      .filter((value: string | null): value is string => Boolean(value));

    if (addresses.length === 0) {
      const total = await prisma.whitelistEntry.count({ where: { launchId: launch.id } });
      res.status(200).json({ added: 0, total });
      return;
    }

    const uniqueAddresses = Array.from(new Set(addresses));

    const created = await prisma.whitelistEntry.createMany({
      data: uniqueAddresses.map((address) => ({
        launchId: launch.id,
        address,
      })),
      skipDuplicates: true,
    });

    const total = await prisma.whitelistEntry.count({ where: { launchId: launch.id } });

    res.status(200).json({
      added: created.count,
      total,
    });
  })
);

app.get(
  "/api/launches/:id/whitelist",
  authMiddleware,
  asyncHandler(async (req, res) => {
    const launch = await prisma.launch.findUnique({ where: { id: req.params.id } });
    if (!launch) {
      res.status(404).json({ error: "Launch not found" });
      return;
    }

    if (launch.creatorId !== req.userId) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }

    const entries = await prisma.whitelistEntry.findMany({
      where: { launchId: launch.id },
      orderBy: { createdAt: "asc" },
    });

    res.status(200).json({
      addresses: entries.map((entry) => entry.address),
      total: entries.length,
    });
  })
);

app.delete(
  "/api/launches/:id/whitelist/:address",
  authMiddleware,
  asyncHandler(async (req, res) => {
    const launch = await prisma.launch.findUnique({ where: { id: req.params.id } });
    if (!launch) {
      res.status(404).json({ error: "Launch not found" });
      return;
    }

    if (launch.creatorId !== req.userId) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }

    const address = parseString(req.params.address);
    if (!address) {
      res.status(404).json({ error: "Address not found" });
      return;
    }

    const existing = await prisma.whitelistEntry.findUnique({
      where: {
        launchId_address: {
          launchId: launch.id,
          address,
        },
      },
    });

    if (!existing) {
      res.status(404).json({ error: "Address not found" });
      return;
    }

    await prisma.whitelistEntry.delete({
      where: {
        launchId_address: {
          launchId: launch.id,
          address,
        },
      },
    });

    res.status(200).json({ removed: true });
  })
);

app.post(
  "/api/launches/:id/referrals",
  authMiddleware,
  asyncHandler(async (req, res) => {
    const launch = await prisma.launch.findUnique({ where: { id: req.params.id } });
    if (!launch) {
      res.status(404).json({ error: "Launch not found" });
      return;
    }

    if (launch.creatorId !== req.userId) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }

    const code = parseString(req.body?.code);
    const discountPercent = parseNonNegativeInteger(req.body?.discountPercent);
    const maxUses = parsePositiveInteger(req.body?.maxUses);

    if (!code || discountPercent === null || !maxUses) {
      res.status(400).json({ error: "Missing required fields" });
      return;
    }

    if (discountPercent > 100) {
      res.status(400).json({ error: "discountPercent must be between 0 and 100" });
      return;
    }

    try {
      const referral = await prisma.referralCode.create({
        data: {
          launchId: launch.id,
          code,
          discountPercent,
          maxUses,
          usedCount: 0,
        },
      });

      res.status(201).json({
        id: referral.id,
        code: referral.code,
        discountPercent: referral.discountPercent,
        maxUses: referral.maxUses,
        usedCount: referral.usedCount,
      });
    } catch (error: unknown) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        res.status(409).json({ error: "Referral code already exists for this launch" });
        return;
      }
      throw error;
    }
  })
);

app.get(
  "/api/launches/:id/referrals",
  authMiddleware,
  asyncHandler(async (req, res) => {
    const launch = await prisma.launch.findUnique({ where: { id: req.params.id } });
    if (!launch) {
      res.status(404).json({ error: "Launch not found" });
      return;
    }

    if (launch.creatorId !== req.userId) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }

    const referrals = await prisma.referralCode.findMany({
      where: { launchId: launch.id },
      orderBy: { createdAt: "asc" },
    });

    res.status(200).json(
      referrals.map((referral) => ({
        id: referral.id,
        code: referral.code,
        discountPercent: referral.discountPercent,
        maxUses: referral.maxUses,
        usedCount: referral.usedCount,
      }))
    );
  })
);

app.post(
  "/api/launches/:id/purchase",
  authMiddleware,
  asyncHandler(async (req, res) => {
    const walletAddress = parseString(req.body?.walletAddress);
    const amount = parsePositiveInteger(req.body?.amount);
    const txSignature = parseString(req.body?.txSignature);
    const referralCode = req.body?.referralCode === undefined ? null : parseString(req.body?.referralCode);

    if (!walletAddress) {
      res.status(400).json({ error: "walletAddress is required" });
      return;
    }

    if (!amount) {
      res.status(400).json({ error: "amount must be a positive integer" });
      return;
    }

    if (!txSignature) {
      res.status(400).json({ error: "txSignature is required" });
      return;
    }

    if (req.body?.referralCode !== undefined && !referralCode) {
      res.status(400).json({ error: "referralCode must be non-empty if provided" });
      return;
    }

    const createdPurchase = await prisma.$transaction(async (tx) => {
      const launch = await tx.launch.findUnique({
        where: { id: req.params.id },
        include: {
          tiers: { orderBy: { minAmount: "asc" } },
        },
      });

      if (!launch) {
        throw new HttpError(404, "Launch not found");
      }

      const sold = await getPurchasedTotalSupply(tx, launch.id);
      const status = computeLaunchStatus(launch, sold);
      if (status !== "ACTIVE") {
        throw new HttpError(400, "Launch not ACTIVE");
      }

      const whitelistCount = await tx.whitelistEntry.count({ where: { launchId: launch.id } });
      if (whitelistCount > 0) {
        const whitelistEntry = await tx.whitelistEntry.findUnique({
          where: {
            launchId_address: {
              launchId: launch.id,
              address: walletAddress,
            },
          },
        });
        if (!whitelistEntry) {
          throw new HttpError(400, "Wallet is not whitelisted");
        }
      }

      const userPurchaseAggregate = await tx.purchase.aggregate({
        where: {
          launchId: launch.id,
          userId: req.userId as string,
        },
        _sum: { amount: true },
      });

      const userPurchased = userPurchaseAggregate._sum.amount ?? 0;
      if (userPurchased + amount > launch.maxPerWallet) {
        throw new HttpError(400, "Exceeds maxPerWallet");
      }

      if (sold + amount > launch.totalSupply) {
        throw new HttpError(400, "Exceeds total supply");
      }

      const duplicate = await tx.purchase.findUnique({ where: { txSignature } });
      if (duplicate) {
        throw new HttpError(400, "Duplicate txSignature");
      }

      const tiers: TierInput[] = launch.tiers.map((tier) => ({
        minAmount: tier.minAmount,
        maxAmount: tier.maxAmount,
        pricePerToken: tier.pricePerToken,
      }));

      let totalCost = computeTieredPrice(amount, launch.pricePerToken, tiers);
      let referralCodeId: string | null = null;

      if (referralCode) {
        const referral = await tx.referralCode.findUnique({
          where: {
            launchId_code: {
              launchId: launch.id,
              code: referralCode,
            },
          },
        });

        if (!referral) {
          throw new HttpError(400, "Invalid referral code");
        }

        if (referral.usedCount >= referral.maxUses) {
          throw new HttpError(400, "Referral code exhausted");
        }

        const usageUpdate = await tx.referralCode.updateMany({
          where: {
            id: referral.id,
            usedCount: { lt: referral.maxUses },
          },
          data: {
            usedCount: { increment: 1 },
          },
        });

        if (usageUpdate.count === 0) {
          throw new HttpError(400, "Referral code exhausted");
        }

        referralCodeId = referral.id;
        const discountMultiplier = new Prisma.Decimal(100 - referral.discountPercent).div(100);
        totalCost = totalCost.mul(discountMultiplier);
      }

      const purchase = await tx.purchase.create({
        data: {
          launchId: launch.id,
          userId: req.userId as string,
          walletAddress,
          amount,
          totalCost,
          txSignature,
          referralCodeId,
        },
      });

      return purchase;
    });

    res.status(201).json(serializePurchase(createdPurchase));
  })
);

app.get(
  "/api/launches/:id/purchases",
  authMiddleware,
  asyncHandler(async (req, res) => {
    const launch = await prisma.launch.findUnique({ where: { id: req.params.id } });

    if (!launch) {
      res.status(404).json({ error: "Launch not found" });
      return;
    }

    const where: Prisma.PurchaseWhereInput =
      launch.creatorId === req.userId
        ? { launchId: launch.id }
        : { launchId: launch.id, userId: req.userId };

    const purchases = await prisma.purchase.findMany({
      where,
      orderBy: { createdAt: "asc" },
    });

    res.status(200).json({
      purchases: purchases.map((purchase) => serializePurchase(purchase)),
      total: purchases.length,
    });
  })
);

app.get(
  "/api/launches/:id/vesting",
  asyncHandler(async (req, res) => {
    const walletAddress = parseString(req.query.walletAddress);
    if (!walletAddress) {
      res.status(400).json({ error: "walletAddress is required" });
      return;
    }

    const launch = await prisma.launch.findUnique({
      where: { id: req.params.id },
      include: { vesting: true },
    });

    if (!launch) {
      res.status(404).json({ error: "Launch not found" });
      return;
    }

    const aggregate = await prisma.purchase.aggregate({
      where: {
        launchId: launch.id,
        walletAddress,
      },
      _sum: { amount: true },
    });

    const totalPurchased = aggregate._sum.amount ?? 0;

    if (!launch.vesting) {
      res.status(200).json({
        totalPurchased,
        tgeAmount: totalPurchased,
        cliffEndsAt: null,
        vestedAmount: totalPurchased,
        lockedAmount: 0,
        claimableAmount: totalPurchased,
      });
      return;
    }

    const tgeAmount = Math.floor((totalPurchased * launch.vesting.tgePercent) / 100);
    const cliffEndsAt = new Date(launch.startsAt.getTime() + launch.vesting.cliffDays * 24 * 60 * 60 * 1000);
    const now = new Date();

    let vestedAmount = 0;

    if (now < cliffEndsAt) {
      vestedAmount = tgeAmount;
    } else {
      const remaining = Math.max(0, totalPurchased - tgeAmount);
      if (launch.vesting.vestingDays === 0) {
        vestedAmount = totalPurchased;
      } else {
        const elapsedMs = now.getTime() - cliffEndsAt.getTime();
        const vestingWindowMs = launch.vesting.vestingDays * 24 * 60 * 60 * 1000;
        const fraction = Math.min(Math.max(elapsedMs / vestingWindowMs, 0), 1);
        vestedAmount = Math.min(totalPurchased, tgeAmount + Math.floor(remaining * fraction));
      }
    }

    vestedAmount = Math.min(vestedAmount, totalPurchased);
    const lockedAmount = Math.max(totalPurchased - vestedAmount, 0);

    res.status(200).json({
      totalPurchased,
      tgeAmount,
      cliffEndsAt,
      vestedAmount,
      lockedAmount,
      claimableAmount: vestedAmount,
    });
  })
);

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: err.message });
    return;
  }

  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === "P2002") {
      const target = Array.isArray(err.meta?.target) ? err.meta?.target.join(",") : String(err.meta?.target ?? "");

      if (target.includes("email")) {
        res.status(409).json({ error: "Email already exists" });
        return;
      }

      if (target.includes("txSignature")) {
        res.status(400).json({ error: "Duplicate txSignature" });
        return;
      }

      if (target.includes("launchId") && target.includes("code")) {
        res.status(409).json({ error: "Referral code already exists for this launch" });
        return;
      }
    }
  }

  console.error(err);
  res.status(500).json({ error: "Internal server error" });
});

app.listen(PORT, () => {
  console.log("Server running on port 3000");
});
