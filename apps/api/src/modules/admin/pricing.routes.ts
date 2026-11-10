import { DeliveryStatus, UserRole } from '@prisma/client';
import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../config/prisma';
import { requireRoles } from '../../middleware/auth';
import { validate } from '../../middleware/validate';
import { asyncHandler } from '../../utils/asyncHandler';
import { AppError, badRequest } from '../../utils/http';
import { startOfDay, startOfMonth } from '../../utils/periods';
import { ok } from '../../utils/response';
import {
  DEFAULT_DELIVERY_TARIFF,
  deliveryTariffConfigSchema,
  MAX_DELIVERY_FARE,
  PACKAGE_SIZE_INFO,
  PACKAGE_SIZES,
  priceDelivery,
  roundMoney,
  splitDeliveryFare,
  type DeliveryTariffConfig,
} from '../deliveries/delivery-pricing';
import {
  getActiveDeliveryTariff,
  listDeliveryTariffHistory,
  saveDeliveryTariff,
} from '../deliveries/delivery-tariff';
import { commissionRate } from '../payments/settlement';

/**
 * Price control for deliveries: the live tariff, what it charges on typical
 * jobs, what deliveries have earned, and saving a new tariff. Mounted under
 * the admin router, which already restricts it to staff.
 */
export const pricingRouter = Router();

/** The distances the competitor study compared (see docs/DELIVERY_PRICING.md). */
const EXAMPLE_TRIPS = [
  { key: 'same-area', label: 'Same area', distanceKm: 3 },
  { key: 'cross-town', label: 'Cross-town', distanceKm: 10 },
  { key: 'long-distance', label: 'Long distance', distanceKm: 25 },
] as const;

/** Published intra-city prices, Accra, November 2026. Reference only. */
const COMPETITOR_REFERENCE = {
  checkedOn: '2026-11-10',
  source: 'Accra Street Journal courier comparison, 1 Nov 2026',
  ranges: [
    { name: 'Bolt Send', minGhs: 20, maxGhs: 40 },
    { name: 'Glovo', minGhs: 18, maxGhs: 35 },
    { name: 'Yango Delivery', minGhs: 15, maxGhs: 35 },
  ],
};

/** What each size costs on each example trip, and how it splits. */
function examplePrices(config: DeliveryTariffConfig, rate: number) {
  return EXAMPLE_TRIPS.map((trip) => ({
    ...trip,
    sizes: PACKAGE_SIZES.map((packageSize) => {
      try {
        const { total } = priceDelivery(
          { distanceKm: trip.distanceKm, packageSize, fragile: false },
          config
        );
        return { packageSize, total, ...splitDeliveryFare(total, rate) };
      } catch (error) {
        // Beyond the tariff's maximum distance: shown as unavailable, not as an error.
        if (error instanceof AppError && error.code === 'DELIVERY_TOO_FAR') {
          return { packageSize, total: null, riderEarning: null, platformFee: null };
        }
        throw error;
      }
    }),
  }));
}

async function deliveryTotals(since?: Date) {
  const where = {
    status: DeliveryStatus.DELIVERED,
    ...(since ? { updatedAt: { gte: since } } : {}),
  };
  const [sums, unsettled] = await Promise.all([
    prisma.delivery.aggregate({
      where,
      _count: { _all: true },
      _sum: { totalFare: true, riderEarning: true, platformFee: true },
    }),
    prisma.delivery.count({ where: { ...where, settledAt: null } }),
  ]);
  const count = sums._count._all;
  const gross = Number(sums._sum.totalFare ?? 0);
  return {
    count,
    gross: roundMoney(gross),
    riderEarnings: roundMoney(Number(sums._sum.riderEarning ?? 0)),
    platformFees: roundMoney(Number(sums._sum.platformFee ?? 0)),
    averageFare: count > 0 ? roundMoney(gross / count) : null,
    /** Delivered but not paid out yet — normally card payments still clearing. */
    unsettled,
  };
}

// GET /admin/pricing/delivery — everything the price control page shows.
pricingRouter.get(
  '/pricing/delivery',
  asyncHandler(async (_req, res) => {
    const now = new Date();
    const rate = commissionRate();
    const [active, history, today, thisMonth, allTime] = await Promise.all([
      getActiveDeliveryTariff(),
      listDeliveryTariffHistory(),
      deliveryTotals(startOfDay(now)),
      deliveryTotals(startOfMonth(now)),
      deliveryTotals(),
    ]);

    return ok(res, {
      active,
      builtIn: DEFAULT_DELIVERY_TARIFF,
      history,
      commissionRate: rate,
      maxFare: MAX_DELIVERY_FARE,
      sizeInfo: PACKAGE_SIZE_INFO,
      examples: examplePrices(active.config, rate),
      competitors: COMPETITOR_REFERENCE,
      totals: { today, thisMonth, allTime },
    });
  })
);

const previewSchema = z.object({
  body: z.object({ config: z.unknown() }),
});

// POST /admin/pricing/delivery/preview — prices a draft tariff without saving it.
pricingRouter.post(
  '/pricing/delivery/preview',
  validate(previewSchema),
  asyncHandler(async (req, res) => {
    const parsed = deliveryTariffConfigSchema.safeParse(req.body.config);
    if (!parsed.success) {
      throw badRequest('These delivery prices are not valid', { issues: parsed.error.flatten() });
    }
    return ok(res, { examples: examplePrices(parsed.data, commissionRate()) });
  })
);

const saveSchema = z.object({
  body: z.object({
    config: z.unknown(),
    /** The version the admin started editing from. */
    baseVersion: z.number().int().min(0),
    note: z.string().max(300).optional(),
  }),
});

// PUT /admin/pricing/delivery — makes a new tariff live. Admins only: support
// and operations staff can look, but changing what customers pay is an admin call.
pricingRouter.put(
  '/pricing/delivery',
  requireRoles(UserRole.ADMIN),
  validate(saveSchema),
  asyncHandler(async (req, res) => {
    const actor = await prisma.user.findUnique({
      where: { id: req.user!.id },
      select: { id: true, name: true },
    });
    const active = await saveDeliveryTariff({
      config: req.body.config,
      baseVersion: req.body.baseVersion,
      ...(req.body.note ? { note: req.body.note } : {}),
      actor: { id: req.user!.id, name: actor?.name ?? null },
    });
    return ok(res, { active, examples: examplePrices(active.config, commissionRate()) });
  })
);
