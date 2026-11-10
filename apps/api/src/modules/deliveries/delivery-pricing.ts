import { z } from 'zod';
import { AppError } from '../../utils/http';

/**
 * Delivery pricing — the one place a delivery price is worked out.
 *
 * The quote the customer sees, the fare stored at booking, what the rider is
 * shown on the offer and what settles at drop-off all come from here, so they
 * cannot drift apart. It is a pure function of the tariff and the job: no
 * clock, no database. That is what makes the booking price final — nothing
 * that happens after booking (waiting, time of day, a tariff edit) changes it.
 *
 * Price = distance fare, scaled up for bigger packages, plus a flat fragile fee:
 *
 *   distance fare = max(minimumFare, baseFee + km × perKm)        (cheaper per km past longDistanceFromKm)
 *   size fee      = distance fare × (size multiplier − 1) + size flat fee
 *   total         = distance fare + size fee + fragile fee
 *
 * See docs/DELIVERY_PRICING.md for the competitor study behind the numbers.
 */

export const PACKAGE_SIZES = ['SMALL', 'MEDIUM', 'LARGE'] as const;
export type PackageSize = (typeof PACKAGE_SIZES)[number];

/** Customer-facing names for each size. Fixed in code; only the money is editable. */
export const PACKAGE_SIZE_INFO: Record<PackageSize, { label: string; hint: string }> = {
  SMALL: { label: 'Small', hint: 'Documents, food, a phone — fits in the delivery box' },
  MEDIUM: { label: 'Medium', hint: 'A shoebox up to a carton of drinks' },
  LARGE: { label: 'Large', hint: 'Bulky or heavy — strapped to the bike' },
};

export type PackageSizeRate = {
  /** Heaviest package this size covers, shown to the customer when choosing. */
  maxWeightKg: number;
  /** Applied to the distance fare. 1 means no extra. */
  multiplier: number;
  /** Added on top, for the loading and strapping a bigger item takes. */
  flatFee: number;
};

export type DeliveryTariffConfig = {
  /** Every delivery starts here: the ride to the pickup and the hand-over. */
  baseFee: number;
  /** Per km for the first `longDistanceFromKm` km. */
  perKm: number;
  /** Per km beyond `longDistanceFromKm`, so long runs stay under competitors. */
  longDistancePerKm: number;
  longDistanceFromKm: number;
  /** The base + distance part never comes to less than this. */
  minimumFare: number;
  /** Flat extra for handle-with-care items. */
  fragileFee: number;
  /** Straight-line limit. Further than this is not a same-day rider job. */
  maxDistanceKm: number;
  sizes: Record<PackageSize, PackageSizeRate>;
};

/**
 * Accra delivery tariff, November 2026 — priced under Bolt Send, Yango
 * Delivery and Glovo at every distance in their published ranges. Used until
 * an admin saves a tariff of their own, and as the reference in tests.
 */
export const DEFAULT_DELIVERY_TARIFF: DeliveryTariffConfig = {
  baseFee: 5,
  perKm: 1.25,
  longDistancePerKm: 1,
  longDistanceFromKm: 15,
  minimumFare: 10,
  fragileFee: 3,
  maxDistanceKm: 100,
  sizes: {
    SMALL: { maxWeightKg: 5, multiplier: 1, flatFee: 0 },
    MEDIUM: { maxWeightKg: 15, multiplier: 1.2, flatFee: 2 },
    LARGE: { maxWeightKg: 30, multiplier: 1.5, flatFee: 5 },
  },
};

/**
 * No delivery may ever be priced above this, whatever the tariff says. It is
 * a guard against a bad tariff or bad coordinates, not a price anyone should
 * reach: the default tariff tops out well below it.
 */
export const MAX_DELIVERY_FARE = 500;

export type DeliveryPriceInput = {
  /** Straight-line pickup → drop-off distance. */
  distanceKm: number;
  packageSize: PackageSize;
  fragile: boolean;
};

export type DeliveryPrice = {
  /** Distance billed: never less than 1 km. */
  distanceKm: number;
  distanceFare: number;
  sizeFee: number;
  fragileFee: number;
  total: number;
};

/** Rounds to the pesewa. The epsilon stops 1.005 rounding down to 1.00. */
export function roundMoney(value: number) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function priceDelivery(
  input: DeliveryPriceInput,
  tariff: DeliveryTariffConfig = DEFAULT_DELIVERY_TARIFF
): DeliveryPrice {
  if (!Number.isFinite(input.distanceKm) || input.distanceKm < 0) {
    throw new AppError(400, 'INVALID_DISTANCE', 'Could not work out the delivery distance');
  }

  const size = tariff.sizes[input.packageSize];
  if (!size) {
    throw new AppError(400, 'INVALID_PACKAGE_SIZE', `Unknown package size: ${input.packageSize}`);
  }

  // Same 1 km floor the old formula had, so a next-door job still pays the rider.
  const distanceKm = Math.max(1, roundMoney(input.distanceKm));
  if (distanceKm > tariff.maxDistanceKm) {
    throw new AppError(
      400,
      'DELIVERY_TOO_FAR',
      `Deliveries can go up to ${tariff.maxDistanceKm} km. This one is ${distanceKm.toFixed(1)} km.`,
      { distanceKm, maxDistanceKm: tariff.maxDistanceKm }
    );
  }

  const nearKm = Math.min(distanceKm, tariff.longDistanceFromKm);
  const farKm = Math.max(0, distanceKm - tariff.longDistanceFromKm);
  const distanceFare = roundMoney(
    Math.max(
      tariff.minimumFare,
      tariff.baseFee + nearKm * tariff.perKm + farKm * tariff.longDistancePerKm
    )
  );
  const sizeFee = roundMoney(distanceFare * (size.multiplier - 1) + size.flatFee);
  const fragileFee = input.fragile ? roundMoney(tariff.fragileFee) : 0;
  // Each part is already whole pesewas, so the receipt lines add up to the total exactly.
  const total = roundMoney(distanceFare + sizeFee + fragileFee);

  assertSaneFare(total, tariff);

  return { distanceKm, distanceFare, sizeFee, fragileFee, total };
}

/**
 * The last line of defence: a price that is not a positive number inside the
 * allowed range is a bug, and is refused rather than charged.
 */
export function assertSaneFare(total: number, tariff: DeliveryTariffConfig) {
  if (
    !Number.isFinite(total) ||
    total <= 0 ||
    total < tariff.minimumFare ||
    total > MAX_DELIVERY_FARE
  ) {
    throw new AppError(
      500,
      'DELIVERY_PRICE_OUT_OF_RANGE',
      'This delivery could not be priced. Please try again or contact support.',
      { total }
    );
  }
}

/**
 * Splits a fare between the rider and the platform, the same way ride fares
 * are split: commission rounded to the pesewa, the rider keeps the rest. The
 * two always add back up to the fare.
 */
export function splitDeliveryFare(total: number, commissionRate: number) {
  if (!Number.isFinite(commissionRate) || commissionRate < 0 || commissionRate > 1) {
    throw new AppError(500, 'INVALID_COMMISSION_RATE', 'Platform commission is misconfigured');
  }
  const platformFee = roundMoney(total * commissionRate);
  const riderEarning = roundMoney(total - platformFee);
  return { riderEarning, platformFee };
}

/** Everything a customer needs to choose a size: each one priced for this job. */
export function priceEverySize(
  input: Omit<DeliveryPriceInput, 'packageSize'>,
  tariff: DeliveryTariffConfig = DEFAULT_DELIVERY_TARIFF
) {
  return PACKAGE_SIZES.map((packageSize) => ({
    packageSize,
    label: PACKAGE_SIZE_INFO[packageSize].label,
    hint: PACKAGE_SIZE_INFO[packageSize].hint,
    maxWeightKg: tariff.sizes[packageSize].maxWeightKg,
    total: priceDelivery({ ...input, packageSize }, tariff).total,
  }));
}

// ---------------------------------------------------------------------------
// Tariff validation — what an admin is allowed to save.
// ---------------------------------------------------------------------------

/** At most two decimal places: money is whole pesewas, multipliers are x.xx. */
const twoDecimals = (value: number) => Math.abs(value * 100 - Math.round(value * 100)) < 1e-6;

const amount = (min: number, max: number) =>
  z
    .number()
    .finite()
    .min(min)
    .max(max)
    .refine(twoDecimals, { message: 'Use at most two decimal places' });

const sizeRateSchema = z.object({
  maxWeightKg: amount(0.5, 200),
  multiplier: amount(1, 3),
  flatFee: amount(0, 100),
});

export const deliveryTariffConfigSchema = z
  .object({
    baseFee: amount(0, 100),
    perKm: amount(0.1, 20),
    longDistancePerKm: amount(0.1, 20),
    longDistanceFromKm: amount(1, 300),
    minimumFare: amount(1, 200),
    fragileFee: amount(0, 50),
    maxDistanceKm: amount(1, 300),
    sizes: z.object({
      SMALL: sizeRateSchema,
      MEDIUM: sizeRateSchema,
      LARGE: sizeRateSchema,
    }),
  })
  .strict()
  .superRefine((tariff, ctx) => {
    const { SMALL: small, MEDIUM: medium, LARGE: large } = tariff.sizes;
    // A bigger package must never cost less than a smaller one.
    for (const [smaller, bigger, name] of [
      [small, medium, 'MEDIUM'],
      [medium, large, 'LARGE'],
    ] as const) {
      if (bigger.multiplier < smaller.multiplier || bigger.flatFee < smaller.flatFee) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['sizes', name],
          message: `${PACKAGE_SIZE_INFO[name].label} must not cost less than the size below it`,
        });
      }
      if (bigger.maxWeightKg <= smaller.maxWeightKg) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['sizes', name, 'maxWeightKg'],
          message: `${PACKAGE_SIZE_INFO[name].label} must allow more weight than the size below it`,
        });
      }
    }

    if (tariff.longDistanceFromKm >= tariff.maxDistanceKm) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['longDistanceFromKm'],
        message: 'The long-distance rate must start before the maximum distance',
      });
    }

    // The dearest job this tariff allows must still be a sane price.
    const worst =
      Math.max(
        tariff.minimumFare,
        tariff.baseFee +
          Math.min(tariff.maxDistanceKm, tariff.longDistanceFromKm) * tariff.perKm +
          Math.max(0, tariff.maxDistanceKm - tariff.longDistanceFromKm) * tariff.longDistancePerKm
      ) *
        large.multiplier +
      large.flatFee +
      tariff.fragileFee;
    if (worst > MAX_DELIVERY_FARE) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['maxDistanceKm'],
        message: `A large, fragile delivery at the maximum distance would cost GHS ${roundMoney(worst).toFixed(2)}, above the GHS ${MAX_DELIVERY_FARE} ceiling`,
      });
    }
  });

/**
 * Rough door-to-door time for a delivery, shown to the customer as the ETA.
 * It does not affect the price: a slow trip costs the same as a quick one.
 */
export function estimateDeliveryMinutes(distanceKm: number) {
  return Math.ceil(distanceKm * 4.5 + 8);
}
