import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, it, mock } from 'node:test';

// Set before the module graph loads: dotenv is pointed at a file that does not
// exist so the real apps/api/.env (production credentials) can never be read,
// and the database is replaced outright by the in-memory fake below.
process.env.DOTENV_CONFIG_PATH = 'tests/.env.does-not-exist';
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = 'postgresql://test:test@127.0.0.1:59999/benbax_test';
process.env.JWT_ACCESS_SECRET = 'test-access-secret-must-be-at-least-24-chars';
process.env.JWT_REFRESH_SECRET = 'test-refresh-secret-must-be-at-least-24-chars';
process.env.PLATFORM_COMMISSION_RATE = '0.1';
delete process.env.REDIS_URL;
delete process.env.GOOGLE_MAPS_API_KEY;

import jwt from 'jsonwebtoken';
import { DEFAULT_DELIVERY_TARIFF } from '../src/modules/deliveries/delivery-pricing';
import { createFakeDeliveryDb } from './helpers/fakeDeliveryDb';

const fake = createFakeDeliveryDb();

const CUSTOMER_ID = 'customer-1';
const RIDER_USER_ID = 'rider-user-1';
const RIDER_PROFILE_ID = 'rider-profile-1';
const ADMIN_ID = 'admin-1';
const SUPPORT_ID = 'support-1';

// Makola Market → East Legon: 11.2 km straight line, a typical cross-town job.
const MAKOLA = { label: 'Makola Market', latitude: 5.549, longitude: -0.209 };
const EAST_LEGON = { label: 'East Legon', latitude: 5.636, longitude: -0.158 };
const KUMASI = { label: 'Kejetia Market', latitude: 6.696, longitude: -1.624 };

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let server: http.Server;
let baseUrl: string;
let clearTariffCache: () => void;
let settleDelivery: (id: string) => Promise<{ settled: boolean; reason?: string }>;

function token(sub: string, role: string, staffRole?: string) {
  return jwt.sign(
    { sub, role, ...(staffRole ? { staffRole } : {}) },
    process.env.JWT_ACCESS_SECRET!,
    {
      expiresIn: '5m',
    }
  );
}
const customer = () => token(CUSTOMER_ID, 'CUSTOMER');
const rider = () => token(RIDER_USER_ID, 'RIDER');
const admin = () => token(ADMIN_ID, 'CUSTOMER', 'ADMIN');
const support = () => token(SUPPORT_ID, 'CUSTOMER', 'SUPPORT');

async function api(method: string, path: string, auth: string, body?: unknown) {
  const response = await fetch(`${baseUrl}/api/v1${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth}` },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let json: Json = {};
  try {
    json = JSON.parse(text);
  } catch {
    /* asserted on by the caller */
  }
  return { status: response.status, data: json.data as Json, error: json.error as Json, text };
}

const job = (extra: Json = {}) => ({
  category: 'PARCEL',
  pickup: MAKOLA,
  dropoff: EAST_LEGON,
  ...extra,
});

async function book(extra: Json = {}) {
  const quote = await api('POST', '/deliveries/quote', customer(), job(extra));
  assert.equal(quote.status, 200, quote.text);
  const created = await api('POST', '/deliveries', customer(), {
    ...job(extra),
    paymentMethod: 'CASH_ON_DELIVERY',
    expectedTotal: quote.data.total,
    ...extra,
  });
  assert.equal(created.status, 201, created.text);
  return { quote: quote.data, delivery: created.data };
}

/** What dispatch does when it picks our rider: an open offer. */
function offerToRider(deliveryId: string) {
  const assignment = {
    id: `assignment-${deliveryId}`,
    deliveryId,
    riderProfileId: RIDER_PROFILE_ID,
    status: 'OFFERED',
    offeredAt: new Date(),
    respondedAt: null,
  };
  fake.tables.assignments.push(assignment);
  return assignment.id;
}

/** Rider accepts, picks up, rides, arrives and hands over. */
async function runDelivery(deliveryId: string) {
  const assignmentId = offerToRider(deliveryId);
  const accepted = await api('POST', `/dispatch/assignments/${assignmentId}/accept`, rider());
  assert.equal(accepted.status, 200, accepted.text);
  for (const status of ['PICKING_UP', 'IN_TRANSIT', 'ARRIVED']) {
    const moved = await api('PATCH', `/deliveries/${deliveryId}/status`, rider(), { status });
    assert.equal(moved.status, 200, moved.text);
  }
  const completed = await api('POST', `/deliveries/${deliveryId}/complete`, rider(), {});
  assert.equal(completed.status, 200, completed.text);
  return completed.data;
}

const deliveryRow = (id: string) => fake.tables.deliveries.find((d) => d.id === id)!;
const paymentRow = (id: string) => fake.tables.payments.find((p) => p.deliveryId === id)!;

describe('delivery pricing, end to end', () => {
  before(async () => {
    // `exports` is the current option name; the installed @types/node still
    // only declares the deprecated `namedExports`, hence the cast.
    mock.module('../src/config/prisma', {
      exports: { prisma: fake.prisma },
    } as unknown as Parameters<typeof mock.module>[1]);

    ({ clearDeliveryTariffCache: clearTariffCache } =
      await import('../src/modules/deliveries/delivery-tariff'));
    ({ settleDelivery } = await import('../src/modules/payments/settlement'));
    const { createApp } = (await import('../src/app')) as { createApp: () => http.RequestListener };
    server = http.createServer(createApp());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    fake.reset();
    clearTariffCache();
    fake.tables.users.push(
      { id: ADMIN_ID, name: 'Ama Admin' },
      { id: SUPPORT_ID, name: 'Kofi Support' }
    );
    fake.tables.riders.push({
      id: RIDER_PROFILE_ID,
      userId: RIDER_USER_ID,
      status: 'ACTIVE',
      rating: 4.9,
      totalDeliveries: 0,
    });
  });

  describe('booking', () => {
    it('quotes the chosen size and every other size for the same job', async () => {
      const { status, data } = await api(
        'POST',
        '/deliveries/quote',
        customer(),
        job({ packageSize: 'MEDIUM', fragile: true })
      );
      assert.equal(status, 200);
      assert.equal(data.distanceKm, 11.2);
      assert.equal(data.total, 27.8);
      assert.deepEqual(data.breakdown, { distanceFare: 19, sizeFee: 5.8, fragileFee: 3 });
      assert.equal(data.packageSize, 'MEDIUM');
      assert.equal(data.fragile, true);
      // Each size priced with the same fragile choice, cheapest first.
      assert.deepEqual(
        data.sizeOptions.map((o: Json) => [o.packageSize, o.total]),
        [
          ['SMALL', 22],
          ['MEDIUM', 27.8],
          ['LARGE', 36.5],
        ]
      );
    });

    it('books at exactly the quoted price, with the rider’s share fixed', async () => {
      const { quote, delivery } = await book({ packageSize: 'LARGE' });
      const row = deliveryRow(delivery.id);
      assert.equal(row.totalFare, quote.total);
      assert.equal(paymentRow(delivery.id).amount, quote.total);
      assert.equal(row.packageSize, 'LARGE');
      assert.equal(row.fragile, false);
      assert.equal(row.platformFee, 3.35); // 10% of 33.50, to the pesewa
      assert.equal(row.riderEarning, 30.15);
      assert.deepEqual((row.metadata as Json).pricing, {
        tariffVersion: 0,
        distanceKm: 11.2,
        distanceFare: 19,
        sizeFee: 14.5,
        fragileFee: 0,
        total: 33.5,
      });
    });

    it('books a small parcel for an app that predates package sizes', async () => {
      const created = await api('POST', '/deliveries', customer(), {
        ...job(),
        paymentMethod: 'CASH_ON_DELIVERY',
      });
      assert.equal(created.status, 201, created.text);
      assert.equal(deliveryRow(created.data.id).packageSize, 'SMALL');
      assert.equal(deliveryRow(created.data.id).totalFare, 19);
    });

    it('refuses to book at a price the customer was not shown', async () => {
      const result = await api('POST', '/deliveries', customer(), {
        ...job(),
        paymentMethod: 'CASH_ON_DELIVERY',
        expectedTotal: 18,
      });
      assert.equal(result.status, 409, result.text);
      assert.equal(result.error.code, 'PRICE_CHANGED');
      assert.equal(result.error.details.quote.total, 19);
      assert.equal(fake.tables.deliveries.length, 0);
    });

    it('refuses a delivery beyond the maximum distance', async () => {
      const result = await api('POST', '/deliveries/quote', customer(), job({ dropoff: KUMASI }));
      assert.equal(result.status, 400, result.text);
      assert.equal(result.error.code, 'DELIVERY_TOO_FAR');
    });

    it('refuses coordinates that are not on Earth', async () => {
      const result = await api(
        'POST',
        '/deliveries/quote',
        customer(),
        job({ dropoff: { ...EAST_LEGON, latitude: 120 } })
      );
      assert.equal(result.status, 400, result.text);
    });

    it('refuses an unknown package size', async () => {
      const result = await api('POST', '/deliveries/quote', customer(), job({ packageSize: 'XL' }));
      assert.equal(result.status, 400, result.text);
    });
  });

  describe('start to finish', () => {
    it('cash: booked, accepted, picked up, delivered and settled at the booked price', async () => {
      const { quote, delivery } = await book({ packageSize: 'MEDIUM' });
      const row = deliveryRow(delivery.id);

      await runDelivery(delivery.id);

      assert.equal(row.status, 'DELIVERED');
      assert.equal(paymentRow(delivery.id).status, 'PAID');
      assert.equal(paymentRow(delivery.id).amount, quote.total);
      assert.ok(row.settledAt instanceof Date);
      // The rider holds the cash, so the platform's share comes off their wallet.
      assert.equal(fake.walletBalance(RIDER_USER_ID), -(row.platformFee as number));
      assert.equal(fake.tables.walletTransactions.length, 1);
      assert.equal(fake.tables.walletTransactions[0]!.type, 'COMMISSION');
      assert.equal(fake.tables.riders[0]!.totalDeliveries, 1);
      assert.equal(fake.tables.riders[0]!.status, 'ACTIVE', 'rider back in the pool');

      const earnings = await api('GET', '/riders/me/earnings', rider());
      assert.equal(earnings.status, 200, earnings.text);
      assert.deepEqual(earnings.data.today, { amount: row.riderEarning, tripCount: 1 });
    });

    it('card: the rider is paid once Paystack confirms, never before', async () => {
      const { delivery } = await book({ paymentMethod: 'PAYSTACK_CARD' });
      const row = deliveryRow(delivery.id);
      assert.equal(paymentRow(delivery.id).method, 'PAYSTACK_CARD');

      // Dropped off while the card payment is still clearing.
      await runDelivery(delivery.id);
      assert.equal(row.status, 'DELIVERED');
      assert.equal(row.settledAt, null);
      assert.equal(fake.walletBalance(RIDER_USER_ID), 0);

      // Paystack confirms: the webhook settles.
      paymentRow(delivery.id).status = 'PAID';
      assert.equal((await settleDelivery(delivery.id)).settled, true);
      assert.equal(fake.walletBalance(RIDER_USER_ID), row.riderEarning);
      assert.equal(fake.tables.walletTransactions[0]!.type, 'DELIVERY_EARNING');

      // A re-sent webhook pays nothing twice.
      assert.deepEqual(await settleDelivery(delivery.id), {
        settled: false,
        reason: 'already_settled',
      });
      assert.equal(fake.walletBalance(RIDER_USER_ID), row.riderEarning);
    });

    it('a price change after booking does not change what this delivery pays', async () => {
      const { quote, delivery } = await book();
      const row = deliveryRow(delivery.id);

      const doubled = structuredClone(DEFAULT_DELIVERY_TARIFF);
      doubled.baseFee = 10;
      doubled.perKm = 2.5;
      doubled.minimumFare = 20;
      const saved = await api('PUT', '/admin/pricing/delivery', admin(), {
        config: doubled,
        baseVersion: 0,
      });
      assert.equal(saved.status, 200, saved.text);
      const requote = await api('POST', '/deliveries/quote', customer(), job());
      assert.notEqual(requote.data.total, quote.total, 'new bookings get the new price');

      await runDelivery(delivery.id);
      assert.equal(row.totalFare, quote.total);
      assert.equal(paymentRow(delivery.id).amount, quote.total);
      assert.equal(fake.walletBalance(RIDER_USER_ID), -(row.platformFee as number));
    });
  });

  describe('admin price control', () => {
    it('staff see the live tariff and what it charges', async () => {
      const { status, data } = await api('GET', '/admin/pricing/delivery', support());
      assert.equal(status, 200);
      assert.equal(data.active.version, 0);
      assert.equal(data.active.source, 'built-in');
      assert.equal(data.commissionRate, 0.1);
      const crossTown = data.examples.find((e: Json) => e.key === 'cross-town');
      assert.deepEqual(crossTown.sizes[0], {
        packageSize: 'SMALL',
        total: 17.5,
        riderEarning: 15.75,
        platformFee: 1.75,
      });
    });

    it('totals what delivered jobs earned riders and the platform', async () => {
      const { delivery } = await book();
      await runDelivery(delivery.id);
      const { data } = await api('GET', '/admin/pricing/delivery', admin());
      assert.deepEqual(data.totals.today, {
        count: 1,
        gross: 19,
        riderEarnings: 17.1,
        platformFees: 1.9,
        averageFare: 19,
        unsettled: 0,
      });
    });

    it('previews a draft without changing any price', async () => {
      const draft = structuredClone(DEFAULT_DELIVERY_TARIFF);
      draft.baseFee = 4;
      const { status, data } = await api('POST', '/admin/pricing/delivery/preview', admin(), {
        config: draft,
      });
      assert.equal(status, 200);
      assert.equal(data.examples[1].sizes[0].total, 16.5);
      assert.equal(fake.tables.tariffs.length, 0);
    });

    it('only admins can change prices', async () => {
      const result = await api('PUT', '/admin/pricing/delivery', support(), {
        config: DEFAULT_DELIVERY_TARIFF,
        baseVersion: 0,
      });
      assert.equal(result.status, 403);
      assert.equal(fake.tables.tariffs.length, 0);
    });

    it('refuses invalid prices', async () => {
      const result = await api('PUT', '/admin/pricing/delivery', admin(), {
        config: { ...DEFAULT_DELIVERY_TARIFF, minimumFare: 0 },
        baseVersion: 0,
      });
      assert.equal(result.status, 400, result.text);
      assert.equal(fake.tables.tariffs.length, 0);
    });

    it('saves a new version that new quotes use at once, and records who changed it', async () => {
      const cheaper = structuredClone(DEFAULT_DELIVERY_TARIFF);
      cheaper.baseFee = 4;
      const saved = await api('PUT', '/admin/pricing/delivery', admin(), {
        config: cheaper,
        baseVersion: 0,
        note: 'Launch week promo',
      });
      assert.equal(saved.status, 200, saved.text);
      assert.equal(saved.data.active.version, 1);

      const quote = await api('POST', '/deliveries/quote', customer(), job());
      assert.equal(quote.data.total, 18);
      assert.equal(quote.data.tariffVersion, 1);

      const page = await api('GET', '/admin/pricing/delivery', admin());
      assert.equal(page.data.history[0].createdByName, 'Ama Admin');
      assert.equal(page.data.history[0].note, 'Launch week promo');
    });

    it('will not overwrite prices someone else saved in the meantime', async () => {
      const first = await api('PUT', '/admin/pricing/delivery', admin(), {
        config: DEFAULT_DELIVERY_TARIFF,
        baseVersion: 0,
      });
      assert.equal(first.status, 200, first.text);
      const stale = await api('PUT', '/admin/pricing/delivery', admin(), {
        config: DEFAULT_DELIVERY_TARIFF,
        baseVersion: 0,
      });
      assert.equal(stale.status, 409, stale.text);
      assert.equal(stale.error.code, 'TARIFF_CHANGED');
      assert.equal(fake.tables.tariffs.length, 1);
    });
  });

  describe('rides and deliveries are priced independently', () => {
    const ride = async (requestedVehicleType?: string) =>
      api('POST', '/rides/quote', customer(), {
        pickup: MAKOLA,
        dropoff: EAST_LEGON,
        ...(requestedVehicleType ? { requestedVehicleType } : {}),
      });

    it('ride fares are exactly what they were before delivery pricing changed', async () => {
      assert.equal((await ride()).data.total, 24.44);
      assert.equal((await ride('COMFORT')).data.total, 30.55);
    });

    it('changing the delivery tariff leaves ride fares alone', async () => {
      const before = await ride();
      const pricier = structuredClone(DEFAULT_DELIVERY_TARIFF);
      pricier.baseFee = 20;
      pricier.perKm = 5;
      pricier.longDistancePerKm = 3;
      pricier.maxDistanceKm = 60; // keeps the dearest possible job under the ceiling
      const saved = await api('PUT', '/admin/pricing/delivery', admin(), {
        config: pricier,
        baseVersion: 0,
      });
      assert.equal(saved.status, 200, saved.text);

      const delivery = await api('POST', '/deliveries/quote', customer(), job());
      assert.equal(delivery.data.total, 76);
      const afterChange = await ride();
      assert.deepEqual(afterChange.data, before.data);
    });
  });
});
