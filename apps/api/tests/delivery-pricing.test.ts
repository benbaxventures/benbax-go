import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  assertSaneFare,
  DEFAULT_DELIVERY_TARIFF,
  deliveryTariffConfigSchema,
  MAX_DELIVERY_FARE,
  PACKAGE_SIZES,
  priceDelivery,
  priceEverySize,
  roundMoney,
  splitDeliveryFare,
  type DeliveryTariffConfig,
  type PackageSize,
} from '../src/modules/deliveries/delivery-pricing';
import { AppError } from '../src/utils/http';

const tariff = DEFAULT_DELIVERY_TARIFF;
const price = (distanceKm: number, packageSize: PackageSize = 'SMALL', fragile = false) =>
  priceDelivery({ distanceKm, packageSize, fragile });

/** Every distance from 0 to the maximum, in uneven steps so rounding gets exercised. */
const SWEEP_KM = Array.from({ length: 271 }, (_, i) => roundMoney(i * 0.37));

function throwsCode(fn: () => unknown, code: string, status: number) {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof AppError, `expected AppError, got ${String(error)}`);
    assert.equal(error.code, code);
    assert.equal(error.statusCode, status);
    return true;
  });
}

describe('delivery price — the published grid', () => {
  // The prices in docs/DELIVERY_PRICING.md. If one of these moves, the doc,
  // the competitor comparison and the admin page all need a second look.
  const grid: Array<[number, Record<PackageSize, number>]> = [
    [3, { SMALL: 10, MEDIUM: 14, LARGE: 20 }],
    [10, { SMALL: 17.5, MEDIUM: 23, LARGE: 31.25 }],
    [25, { SMALL: 33.75, MEDIUM: 42.5, LARGE: 55.63 }],
  ];

  for (const [km, totals] of grid) {
    for (const size of PACKAGE_SIZES) {
      it(`${size.toLowerCase()} parcel, ${km} km costs GHS ${totals[size].toFixed(2)}`, () => {
        assert.equal(price(km, size).total, totals[size]);
      });
    }
  }

  it('is far below the formula it replaces', () => {
    // Old: GHS 18 base + 3.50/km + 0.35/min + 2.50 service fee.
    const old = (km: number) => 18 + km * 3.5 + Math.ceil(km * 4.5 + 8) * 0.35 + 2.5;
    for (const km of [3, 10, 25]) {
      assert.ok(price(km).total < old(km) * 0.3, `${km} km should be over 70% cheaper`);
    }
  });
});

describe('delivery price — distance', () => {
  it('charges the minimum fare for short hops', () => {
    for (const km of [0, 0.4, 1, 2, 3, 4]) assert.equal(price(km).total, tariff.minimumFare);
  });

  it('bills at least 1 km, even when pickup and drop-off are the same place', () => {
    assert.equal(price(0).distanceKm, 1);
  });

  it('charges the full per-km rate up to the long-distance threshold', () => {
    assert.equal(roundMoney(price(12).total - price(11).total), tariff.perKm);
  });

  it('charges the cheaper long-distance rate beyond it', () => {
    assert.equal(roundMoney(price(31).total - price(30).total), tariff.longDistancePerKm);
  });

  it('never charges less for a longer trip', () => {
    for (const size of PACKAGE_SIZES) {
      let previous = 0;
      for (const km of SWEEP_KM) {
        const { total } = price(km, size);
        assert.ok(total >= previous, `${size} at ${km} km dropped below ${previous}`);
        previous = total;
      }
    }
  });
});

describe('delivery price — package sizes', () => {
  it('a bigger package always costs more than a smaller one', () => {
    for (const km of SWEEP_KM) {
      const [small, medium, large] = PACKAGE_SIZES.map((size) => price(km, size).total);
      assert.ok(small! < medium! && medium! < large!, `${km} km: ${small} / ${medium} / ${large}`);
    }
  });

  it('a small parcel has no size fee', () => {
    for (const km of [1, 10, 50]) assert.equal(price(km, 'SMALL').sizeFee, 0);
  });

  it('prices every size for the same job, for the size picker', () => {
    const options = priceEverySize({ distanceKm: 10, fragile: false });
    assert.deepEqual(
      options.map((o) => [o.packageSize, o.total, o.maxWeightKg]),
      [
        ['SMALL', 17.5, 5],
        ['MEDIUM', 23, 15],
        ['LARGE', 31.25, 30],
      ]
    );
  });
});

describe('delivery price — fragile items', () => {
  it('adds exactly the fragile fee, whatever the size or distance', () => {
    for (const size of PACKAGE_SIZES) {
      for (const km of [1, 7.5, 15, 42, 100]) {
        const plain = price(km, size);
        const fragile = price(km, size, true);
        assert.equal(roundMoney(fragile.total - plain.total), tariff.fragileFee);
        assert.equal(fragile.fragileFee, tariff.fragileFee);
        assert.equal(plain.fragileFee, 0);
      }
    }
  });
});

describe('delivery price — never zero, negative or too high', () => {
  it('every possible job prices inside the allowed range', () => {
    for (const size of PACKAGE_SIZES) {
      for (const fragile of [false, true]) {
        for (const km of SWEEP_KM) {
          const { total } = price(km, size, fragile);
          assert.ok(Number.isFinite(total), `${km} km ${size}: ${total}`);
          assert.ok(total >= tariff.minimumFare, `${km} km ${size}: ${total} below the minimum`);
          assert.ok(total <= MAX_DELIVERY_FARE, `${km} km ${size}: ${total} above the ceiling`);
        }
      }
    }
  });

  it('the receipt lines always add up to the total, to the pesewa', () => {
    for (const size of PACKAGE_SIZES) {
      for (const fragile of [false, true]) {
        for (const km of SWEEP_KM) {
          const p = price(km, size, fragile);
          assert.equal(roundMoney(p.distanceFare + p.sizeFee + p.fragileFee), p.total);
          assert.equal(p.total, roundMoney(p.total), 'total has fractions of a pesewa');
        }
      }
    }
  });

  it('refuses a delivery beyond the maximum distance', () => {
    throwsCode(() => price(tariff.maxDistanceKm + 0.01), 'DELIVERY_TOO_FAR', 400);
    assert.doesNotThrow(() => price(tariff.maxDistanceKm));
  });

  it('refuses a distance that is not a real number', () => {
    for (const km of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      throwsCode(() => price(km), 'INVALID_DISTANCE', 400);
    }
  });

  it('refuses an unknown package size', () => {
    throwsCode(() => price(5, 'HUGE' as PackageSize), 'INVALID_PACKAGE_SIZE', 400);
  });

  it('the final guard rejects a zero, negative, non-numeric or runaway price', () => {
    for (const total of [0, -5, Number.NaN, tariff.minimumFare - 0.01, MAX_DELIVERY_FARE + 0.01]) {
      throwsCode(() => assertSaneFare(total, tariff), 'DELIVERY_PRICE_OUT_OF_RANGE', 500);
    }
    assert.doesNotThrow(() => assertSaneFare(tariff.minimumFare, tariff));
  });
});

describe('rider earnings and platform commission', () => {
  it('the two shares always add back up to the fare', () => {
    for (const size of PACKAGE_SIZES) {
      for (const km of SWEEP_KM) {
        const { total } = price(km, size);
        const { riderEarning, platformFee } = splitDeliveryFare(total, 0.1);
        assert.equal(roundMoney(riderEarning + platformFee), total);
      }
    }
  });

  it('splits like ride fares: commission rounded, the rider keeps the rest', () => {
    assert.deepEqual(splitDeliveryFare(11.25, 0.1), { riderEarning: 10.12, platformFee: 1.13 });
    assert.deepEqual(splitDeliveryFare(20, 0.1), { riderEarning: 18, platformFee: 2 });
    assert.deepEqual(splitDeliveryFare(20, 0), { riderEarning: 20, platformFee: 0 });
  });

  it('refuses a commission rate outside 0–100%', () => {
    for (const rate of [-0.1, 1.5, Number.NaN]) {
      throwsCode(() => splitDeliveryFare(20, rate), 'INVALID_COMMISSION_RATE', 500);
    }
  });

  // Riders still have to earn enough: never under GHS 9 a job, and on longer
  // jobs at least GHS 0.90 per km — comfortably above a motorbike's running cost.
  it('a rider never takes home less than GHS 9 for a job', () => {
    const { riderEarning } = splitDeliveryFare(price(0.5).total, 0.1);
    assert.ok(riderEarning >= 9);
  });

  it('a rider earns at least GHS 0.90 per km on longer jobs', () => {
    for (const km of [5, 10, 15, 25, 40, 70, 100]) {
      const { riderEarning } = splitDeliveryFare(price(km).total, 0.1);
      assert.ok(riderEarning / km >= 0.9, `${km} km pays ${riderEarning}`);
    }
  });
});

describe('below competitors (Accra, Nov 2026 published ranges)', () => {
  // Bolt Send 20–40, Glovo 18–35, Yango Delivery 15–35 for intra-city runs.
  const cheapestFloor = 15;
  const lowestCeiling = 35;
  const midpoints = { bolt: 30, glovo: 26.5, yango: 25 };

  it('a short small or medium parcel costs less than any competitor’s cheapest job', () => {
    assert.ok(price(3, 'SMALL').total < cheapestFloor);
    assert.ok(price(3, 'MEDIUM').total < cheapestFloor);
  });

  it('a cross-town small parcel costs less than any competitor’s typical job', () => {
    for (const mid of Object.values(midpoints)) assert.ok(price(10).total < mid);
  });

  it('a long-distance small parcel costs less than any competitor’s dearest job', () => {
    assert.ok(price(25).total < lowestCeiling);
  });
});

describe('tariff validation — what an admin can save', () => {
  const withChange = (change: (t: DeliveryTariffConfig) => void) => {
    const draft = structuredClone(DEFAULT_DELIVERY_TARIFF);
    change(draft);
    return deliveryTariffConfigSchema.safeParse(draft);
  };

  it('accepts the built-in tariff', () => {
    assert.ok(deliveryTariffConfigSchema.safeParse(DEFAULT_DELIVERY_TARIFF).success);
  });

  it('rejects a zero or negative minimum fare', () => {
    assert.equal(withChange((t) => (t.minimumFare = 0)).success, false);
    assert.equal(withChange((t) => (t.minimumFare = -1)).success, false);
  });

  it('rejects fractions of a pesewa', () => {
    assert.equal(withChange((t) => (t.perKm = 1.255)).success, false);
  });

  it('rejects a bigger size that would cost less than a smaller one', () => {
    assert.equal(withChange((t) => (t.sizes.LARGE.multiplier = 1.1)).success, false);
    assert.equal(withChange((t) => (t.sizes.MEDIUM.flatFee = 0)).success, true);
    assert.equal(withChange((t) => (t.sizes.LARGE.flatFee = 1)).success, false);
  });

  it('rejects size weight limits that do not go up with size', () => {
    assert.equal(withChange((t) => (t.sizes.MEDIUM.maxWeightKg = 5)).success, false);
  });

  it('rejects a tariff whose dearest job would break the price ceiling', () => {
    const result = withChange((t) => {
      t.maxDistanceKm = 300;
      t.longDistancePerKm = 5;
    });
    assert.equal(result.success, false);
  });

  it('rejects a long-distance rate that starts past the maximum distance', () => {
    assert.equal(withChange((t) => (t.longDistanceFromKm = 150)).success, false);
  });

  it('rejects unknown settings rather than silently ignoring them', () => {
    const draft = { ...DEFAULT_DELIVERY_TARIFF, nightFee: 5 };
    assert.equal(deliveryTariffConfigSchema.safeParse(draft).success, false);
  });

  it('a saved tariff is the one that prices', () => {
    const cheaper = structuredClone(DEFAULT_DELIVERY_TARIFF);
    cheaper.baseFee = 4;
    cheaper.minimumFare = 8;
    assert.equal(
      priceDelivery({ distanceKm: 10, packageSize: 'SMALL', fragile: false }, cheaper).total,
      16.5
    );
  });
});
