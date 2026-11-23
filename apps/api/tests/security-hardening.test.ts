import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, it, mock } from 'node:test';

// Same isolation as delivery-flow.test.ts: the real apps/api/.env is never
// read, and the database is the in-memory fake.
process.env.DOTENV_CONFIG_PATH = 'tests/.env.does-not-exist';
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = 'postgresql://test:test@127.0.0.1:59999/benbax_test';
process.env.JWT_ACCESS_SECRET = 'test-access-secret-must-be-at-least-24-chars';
process.env.JWT_REFRESH_SECRET = 'test-refresh-secret-must-be-at-least-24-chars';
process.env.PLATFORM_COMMISSION_RATE = '0.1';
delete process.env.REDIS_URL;
delete process.env.GOOGLE_MAPS_API_KEY;

import jwt from 'jsonwebtoken';
import { createFakeDeliveryDb } from './helpers/fakeDeliveryDb';

/**
 * Regression tests for the November 2026 security review. Each case is an
 * attack that used to succeed; the assertions pin the refusal.
 */

const fake = createFakeDeliveryDb();

const CUSTOMER_ID = 'customer-1';
const RIDER_USER_ID = 'rider-user-1';
const RIDER_PROFILE_ID = 'rider-profile-1';
const OTHER_RIDER_USER_ID = 'rider-user-2';
const OTHER_RIDER_PROFILE_ID = 'rider-profile-2';
const ADMIN_ID = 'admin-1';

const MAKOLA = { label: 'Makola Market', latitude: 5.549, longitude: -0.209 };
const EAST_LEGON = { label: 'East Legon', latitude: 5.636, longitude: -0.158 };

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let server: http.Server;
let baseUrl: string;
let clearTariffCache: () => void;

function token(sub: string, role: string, staffRole?: string, options: jwt.SignOptions = {}) {
  return jwt.sign(
    { sub, role, ...(staffRole ? { staffRole } : {}) },
    process.env.JWT_ACCESS_SECRET!,
    { expiresIn: '5m', ...options }
  );
}
const customer = () => token(CUSTOMER_ID, 'CUSTOMER');
const rider = () => token(RIDER_USER_ID, 'RIDER');
const otherRider = () => token(OTHER_RIDER_USER_ID, 'RIDER');
const driver = () => token('driver-user-9', 'DRIVER');
const admin = () => token(ADMIN_ID, 'CUSTOMER', 'ADMIN');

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

async function book() {
  const job = { category: 'PARCEL', pickup: MAKOLA, dropoff: EAST_LEGON };
  const quote = await api('POST', '/deliveries/quote', customer(), job);
  assert.equal(quote.status, 200, quote.text);
  const created = await api('POST', '/deliveries', customer(), {
    ...job,
    paymentMethod: 'CASH_ON_DELIVERY',
    expectedTotal: quote.data.total,
  });
  assert.equal(created.status, 201, created.text);
  return created.data;
}

function offer(deliveryId: string, riderProfileId = RIDER_PROFILE_ID) {
  const assignment = {
    id: `assignment-${deliveryId}-${riderProfileId}`,
    deliveryId,
    riderProfileId,
    status: 'OFFERED',
    offeredAt: new Date(),
    respondedAt: null,
  };
  fake.tables.assignments.push(assignment);
  return assignment;
}

describe('security hardening', () => {
  before(async () => {
    mock.module('../src/config/prisma', {
      exports: { prisma: fake.prisma },
    } as unknown as Parameters<typeof mock.module>[1]);

    ({ clearDeliveryTariffCache: clearTariffCache } =
      await import('../src/modules/deliveries/delivery-tariff'));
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
    fake.tables.users.push({ id: ADMIN_ID, name: 'Ama Admin' });
    fake.tables.riders.push(
      { id: RIDER_PROFILE_ID, userId: RIDER_USER_ID, status: 'ACTIVE', rating: 4.9 },
      { id: OTHER_RIDER_PROFILE_ID, userId: OTHER_RIDER_USER_ID, status: 'ACTIVE', rating: 4.8 }
    );
  });

  describe('delivery offers', () => {
    it('refuses a rider accepting an offer made to somebody else', async () => {
      const delivery = await book();
      const assignment = offer(delivery.id, RIDER_PROFILE_ID);

      const stolen = await api(
        'POST',
        `/dispatch/assignments/${assignment.id}/accept`,
        otherRider()
      );
      assert.equal(stolen.status, 404, stolen.text);
      assert.equal(assignment.status, 'OFFERED', 'the real rider keeps their offer');

      const accepted = await api('POST', `/dispatch/assignments/${assignment.id}/accept`, rider());
      assert.equal(accepted.status, 200, accepted.text);
      assert.equal(assignment.status, 'ACCEPTED');
    });

    it("refuses a rider rejecting somebody else's offer", async () => {
      const delivery = await book();
      const assignment = offer(delivery.id, RIDER_PROFILE_ID);

      const sabotage = await api(
        'POST',
        `/dispatch/assignments/${assignment.id}/reject`,
        otherRider()
      );
      assert.equal(sabotage.status, 404, sabotage.text);
      assert.equal(assignment.status, 'OFFERED');
    });

    it('lets only one rider win a delivery offered to two', async () => {
      const delivery = await book();
      const first = offer(delivery.id, RIDER_PROFILE_ID);
      const second = offer(delivery.id, OTHER_RIDER_PROFILE_ID);

      const won = await api('POST', `/dispatch/assignments/${first.id}/accept`, rider());
      assert.equal(won.status, 200, won.text);
      const late = await api('POST', `/dispatch/assignments/${second.id}/accept`, otherRider());
      assert.equal(late.status, 409, late.text);
      assert.equal(late.error.code, 'OFFER_CLOSED');
    });

    it('treats a repeated accept from the same rider as success', async () => {
      const delivery = await book();
      const assignment = offer(delivery.id);
      await api('POST', `/dispatch/assignments/${assignment.id}/accept`, rider());
      const again = await api('POST', `/dispatch/assignments/${assignment.id}/accept`, rider());
      assert.equal(again.status, 200, again.text);
    });
  });

  describe('delivery status updates', () => {
    it('refuses a rider moving a delivery they are not assigned to', async () => {
      const delivery = await book();
      const assignment = offer(delivery.id, RIDER_PROFILE_ID);
      await api('POST', `/dispatch/assignments/${assignment.id}/accept`, rider());

      const moved = await api('PATCH', `/deliveries/${delivery.id}/status`, otherRider(), {
        status: 'IN_TRANSIT',
      });
      assert.equal(moved.status, 403, moved.text);
    });

    it('refuses DELIVERED through the status route, even from the assigned rider', async () => {
      const delivery = await book();
      const assignment = offer(delivery.id);
      await api('POST', `/dispatch/assignments/${assignment.id}/accept`, rider());

      const shortcut = await api('PATCH', `/deliveries/${delivery.id}/status`, rider(), {
        status: 'DELIVERED',
      });
      assert.equal(shortcut.status, 403, shortcut.text);
      const payment = fake.tables.payments.find((p) => p.deliveryId === delivery.id);
      assert.notEqual(payment?.status, 'PAID', 'cash must not be recorded as collected');
    });

    it('still lets the assigned rider report progress, and staff override', async () => {
      const delivery = await book();
      const assignment = offer(delivery.id);
      await api('POST', `/dispatch/assignments/${assignment.id}/accept`, rider());

      const progress = await api('PATCH', `/deliveries/${delivery.id}/status`, rider(), {
        status: 'PICKING_UP',
      });
      assert.equal(progress.status, 200, progress.text);

      const override = await api('PATCH', `/deliveries/${delivery.id}/status`, admin(), {
        status: 'CANCELLED',
      });
      assert.equal(override.status, 200, override.text);
    });
  });

  describe('ride status override', () => {
    it('is closed to drivers', async () => {
      const result = await api('PATCH', '/rides/trip-123/status', driver(), {
        status: 'COMPLETED',
      });
      assert.equal(result.status, 403, result.text);
    });
  });

  describe('GPS trails', () => {
    it("refuses a stranger reading a delivery's GPS trail", async () => {
      const delivery = await book();
      const stranger = await api('GET', `/tracking/deliveries/${delivery.id}/points`, otherRider());
      assert.equal(stranger.status, 404, stranger.text);
    });

    it('serves the trail to the customer and to staff', async () => {
      const delivery = await book();
      const own = await api('GET', `/tracking/deliveries/${delivery.id}/points`, customer());
      assert.equal(own.status, 200, own.text);
      const staff = await api('GET', `/tracking/deliveries/${delivery.id}/points`, admin());
      assert.equal(staff.status, 200, staff.text);
    });
  });

  describe('KYC documents', () => {
    for (const fileUrl of [
      'javascript:alert(document.cookie)',
      'data:text/html,<script>alert(1)</script>',
      'http://res.cloudinary.com/benbax/image/upload/id.jpg',
      'https://evil.example.com/id.jpg',
    ]) {
      it(`refuses ${fileUrl.split(':')[0]} link ${fileUrl.slice(0, 40)}`, async () => {
        const result = await api('POST', '/riders/me/kyc', rider(), {
          documentType: 'NATIONAL_ID',
          fileUrl,
        });
        assert.equal(result.status, 400, result.text);
      });
    }
  });

  describe('tokens', () => {
    it('refuses an access token signed with another algorithm', async () => {
      const forged = jwt.sign({ sub: ADMIN_ID, role: 'ADMIN' }, process.env.JWT_ACCESS_SECRET!, {
        algorithm: 'HS512',
      });
      const result = await api('GET', '/admin/dashboard', forged);
      assert.equal(result.status, 401, result.text);
    });

    it('refuses an unsigned token', async () => {
      const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
      const body = Buffer.from(JSON.stringify({ sub: ADMIN_ID, role: 'ADMIN' })).toString(
        'base64url'
      );
      const result = await api('GET', '/admin/dashboard', `${header}.${body}.`);
      assert.equal(result.status, 401, result.text);
    });
  });
});

describe('Google sign-in audience', () => {
  it("accepts Benbax's own OAuth clients and refuses everyone else's", async () => {
    const { isBenbaxGoogleClient } = await import('../src/modules/auth/auth.service');
    // The customer, partner and web clients shipped in the apps' eas.json.
    assert.equal(
      isBenbaxGoogleClient(
        '227842274371-0cpmprbna9se4tsl3v53n3tgrergnb5r.apps.googleusercontent.com'
      ),
      true
    );
    assert.equal(
      isBenbaxGoogleClient(
        '227842274371-n0cvmj1u88nrp82kbfhsoqaf3qmgsbv4.apps.googleusercontent.com'
      ),
      true
    );
    // Another client in the same project (a future iOS build, say).
    assert.equal(isBenbaxGoogleClient('227842274371-newclient.apps.googleusercontent.com'), true);
    // Somebody else's app.
    assert.equal(isBenbaxGoogleClient('999999999999-attacker.apps.googleusercontent.com'), false);
    assert.equal(isBenbaxGoogleClient('227842274371-x.attacker.example.com'), false);
    assert.equal(isBenbaxGoogleClient(undefined), false);
    assert.equal(isBenbaxGoogleClient(''), false);
  });
});
