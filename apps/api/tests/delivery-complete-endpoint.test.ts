import { DeliveryStatus, PaymentMethod, PaymentStatus, RiderStatus } from '@prisma/client';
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
delete process.env.REDIS_URL;

import jwt from 'jsonwebtoken';

const RIDER_USER_ID = 'rider-user-1';
const RIDER_PROFILE_ID = 'rider-profile-1';
const OTHER_RIDER_USER_ID = 'rider-user-2';
const DELIVERY_ID = 'delivery-under-test';

type Row = Record<string, unknown>;

/** Mutable stand-in for the tables this endpoint touches. */
const db = {
  deliveries: [] as Row[],
  assignments: [] as Row[],
  riders: [] as Row[],
  payments: [] as Row[],
  proofs: [] as Row[],
  statusEvents: [] as Row[],
  wallets: [] as Row[],
  walletTransactions: [] as Row[],
};

/** Object.assign, plus Prisma's `{ increment }` / `{ decrement }` on numeric columns. */
function applyData(row: Row, data: Row) {
  for (const [key, value] of Object.entries(data)) {
    if (value && typeof value === 'object' && ('increment' in value || 'decrement' in value)) {
      const change = value as { increment?: unknown; decrement?: unknown };
      const delta = Number(change.increment ?? change.decrement);
      row[key] = Number(row[key] ?? 0) + ('increment' in change ? delta : -delta);
    } else {
      row[key] = value;
    }
  }
}

/** True when `row` satisfies a (shallow, possibly nested) Prisma where clause. */
function matches(row: Row, where: Row | undefined): boolean {
  if (!where) return true;
  return Object.entries(where).every(([key, condition]) => {
    const value = row[key];
    if (condition && typeof condition === 'object' && !Array.isArray(condition)) {
      const c = condition as Row;
      if ('in' in c) return (c.in as unknown[]).includes(value);
      if ('not' in c) return value !== c.not;
      // A relation filter, e.g. riderProfile: { userId }.
      if (key === 'riderProfile') {
        const rider = db.riders.find((r) => r.id === row.riderProfileId);
        return !!rider && matches(rider, c);
      }
      return false;
    }
    return value === condition;
  });
}

const prismaStub = {
  // Settlement runs in a transaction; the stub runs it against the same store.
  $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(prismaStub),
  delivery: {
    findUnique: async ({ where }: { where: Row }) =>
      db.deliveries.find((d) => matches(d, where)) ?? null,
    update: async ({ where, data }: { where: Row; data: Row }) => {
      const row = db.deliveries.find((d) => matches(d, where));
      if (!row) throw new Error('delivery not found');
      Object.assign(row, data);
      return row;
    },
    // Only touches rows still matching — settlement's once-only claim relies on it.
    updateMany: async ({ where, data }: { where: Row; data: Row }) => {
      const rows = db.deliveries.filter((d) => matches(d, where));
      rows.forEach((d) => Object.assign(d, data));
      return { count: rows.length };
    },
  },
  deliveryAssignment: {
    findFirst: async ({ where }: { where: Row }) =>
      db.assignments.find((a) => matches(a, where)) ?? null,
    update: async ({ where, data }: { where: Row; data: Row }) => {
      const row = db.assignments.find((a) => matches(a, where));
      if (!row) throw new Error('assignment not found');
      Object.assign(row, data);
      return row;
    },
  },
  riderProfile: {
    findUnique: async ({ where }: { where: Row }) =>
      db.riders.find((r) => matches(r, where)) ?? null,
    update: async ({ where, data }: { where: Row; data: Row }) => {
      const row = db.riders.find((r) => matches(r, where));
      if (!row) throw new Error('rider not found');
      applyData(row, data);
      return row;
    },
    updateMany: async ({ where, data }: { where: Row; data: Row }) => {
      const rows = db.riders.filter((r) => matches(r, where));
      rows.forEach((r) => Object.assign(r, data));
      return { count: rows.length };
    },
  },
  payment: {
    findUnique: async ({ where }: { where: Row }) =>
      db.payments.find((p) => matches(p, where)) ?? null,
    create: async ({ data }: { data: Row }) => {
      db.payments.push({ ...data });
      return data;
    },
    update: async ({ where, data }: { where: Row; data: Row }) => {
      const row = db.payments.find((p) => matches(p, where));
      if (!row) throw new Error('payment not found');
      Object.assign(row, data);
      return row;
    },
    updateMany: async ({ where, data }: { where: Row; data: Row }) => {
      const rows = db.payments.filter((p) => matches(p, where));
      rows.forEach((p) => Object.assign(p, data));
      return { count: rows.length };
    },
  },
  wallet: {
    findUnique: async ({ where }: { where: Row }) =>
      db.wallets.find((w) => matches(w, where)) ?? null,
    create: async ({ data }: { data: Row }) => {
      const row = { id: `wallet-${db.wallets.length + 1}`, balance: 0, ...data };
      db.wallets.push(row);
      return row;
    },
    update: async ({ where, data }: { where: Row; data: Row }) => {
      const row = db.wallets.find((w) => matches(w, where));
      if (!row) throw new Error('wallet not found');
      applyData(row, data);
      return row;
    },
  },
  walletTransaction: {
    findFirst: async ({ where }: { where: Row }) =>
      db.walletTransactions.find((t) => matches(t, where)) ?? null,
    create: async ({ data }: { data: Row }) => {
      db.walletTransactions.push({ ...data });
      return data;
    },
  },
  deliveryProof: {
    upsert: async ({ where, create, update }: { where: Row; create: Row; update: Row }) => {
      const row = db.proofs.find((p) => matches(p, where));
      if (row) {
        Object.assign(row, update);
        return row;
      }
      const created = { ...create };
      db.proofs.push(created);
      return created;
    },
  },
  deliveryStatusEvent: {
    create: async ({ data }: { data: Row }) => {
      db.statusEvents.push(data);
      return data;
    },
  },
  // Touched by the best-effort notification fan-out, which swallows failures.
  notification: { createMany: async () => ({ count: 0 }), create: async () => ({}) },
  user: { findUnique: async () => null, findMany: async () => [] },
  deviceToken: { findMany: async () => [] },
};

let server: http.Server;
let baseUrl: string;

function riderToken(userId = RIDER_USER_ID) {
  return jwt.sign({ sub: userId, role: 'RIDER' }, process.env.JWT_ACCESS_SECRET!, {
    expiresIn: '5m',
  });
}

async function complete(body: Row = {}, token = riderToken(), id = DELIVERY_ID) {
  const response = await fetch(`${baseUrl}/api/v1/deliveries/${id}/complete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* left null — asserted on by the caller */
  }
  return { status: response.status, body: parsed as Row | null, text };
}

/** Rider is mid-job on an assigned, cash-on-delivery delivery. */
function seed(status: DeliveryStatus = DeliveryStatus.IN_TRANSIT) {
  db.deliveries = [
    {
      id: DELIVERY_ID,
      trackingCode: 'BBX-TEST0001',
      customerId: 'customer-1',
      status,
      // The split fixed at booking: GHS 20 fare, 10% to the platform.
      totalFare: 20,
      riderEarning: 18,
      platformFee: 2,
      settledAt: null,
    },
  ];
  db.assignments = [
    {
      id: 'assignment-1',
      deliveryId: DELIVERY_ID,
      riderProfileId: RIDER_PROFILE_ID,
      status: 'ACCEPTED',
    },
  ];
  db.riders = [
    { id: RIDER_PROFILE_ID, userId: RIDER_USER_ID, status: RiderStatus.ON_DELIVERY },
    { id: 'rider-profile-2', userId: OTHER_RIDER_USER_ID, status: RiderStatus.ACTIVE },
  ];
  db.payments = [
    {
      id: 'payment-1',
      deliveryId: DELIVERY_ID,
      method: PaymentMethod.CASH_ON_DELIVERY,
      status: PaymentStatus.PENDING,
    },
  ];
  db.proofs = [];
  db.statusEvents = [];
  db.wallets = [];
  db.walletTransactions = [];
}

describe('POST /deliveries/:id/complete', () => {
  before(async () => {
    // `exports` is the current option name; the installed @types/node still
    // only declares the deprecated `namedExports`, hence the cast.
    mock.module('../src/config/prisma', {
      exports: { prisma: prismaStub },
    } as unknown as Parameters<typeof mock.module>[1]);

    const { createApp } = (await import('../src/app')) as { createApp: () => http.RequestListener };
    server = http.createServer(createApp());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => seed());

  // The bug this endpoint was added for: the partner app had always called it.
  it('exists — the partner app’s complete button does not 404', async () => {
    const result = await complete();
    assert.notEqual(result.status, 404, 'route is missing');
    assert.equal(result.status, 200, result.text);
    assert.equal((result.body as { ok: boolean }).ok, true);
  });

  it('marks the delivery DELIVERED', async () => {
    await complete();
    assert.equal(db.deliveries[0]!.status, DeliveryStatus.DELIVERED);
    assert.equal(db.assignments[0]!.status, 'COMPLETED');
  });

  // Without this the rider is sidelined forever: accepting sets ON_DELIVERY
  // and nothing else ever clears it.
  it('releases the rider back into the dispatch pool', async () => {
    await complete();
    assert.equal(db.riders[0]!.status, RiderStatus.ACTIVE);
  });

  it('does not drag a rider who went offline mid-job back online', async () => {
    db.riders[0]!.status = RiderStatus.OFFLINE;
    await complete();
    assert.equal(db.riders[0]!.status, RiderStatus.OFFLINE);
  });

  it('settles the cash payment on hand-over', async () => {
    await complete();
    assert.equal(db.payments[0]!.status, PaymentStatus.PAID);
  });

  // The rider took GHS 20 in cash; the platform's GHS 2 is owed from their wallet.
  it('takes the platform commission on a cash delivery', async () => {
    await complete();
    const riderWallet = db.wallets.find((w) => w.userId === RIDER_USER_ID);
    assert.equal(riderWallet?.balance, -2);
    assert.equal(db.walletTransactions.length, 1);
    assert.equal(db.walletTransactions[0]!.type, 'COMMISSION');
    assert.ok(db.deliveries[0]!.settledAt instanceof Date);
  });

  it('takes the commission only once when tapped twice', async () => {
    await complete();
    await complete();
    const riderWallet = db.wallets.find((w) => w.userId === RIDER_USER_ID);
    assert.equal(riderWallet?.balance, -2);
    assert.equal(db.walletTransactions.length, 1);
  });

  it('refuses a rider who does not hold the assignment', async () => {
    const result = await complete({}, riderToken(OTHER_RIDER_USER_ID));
    assert.equal(result.status, 403, result.text);
    assert.equal(db.deliveries[0]!.status, DeliveryStatus.IN_TRANSIT);
  });

  it('refuses a delivery that was already cancelled', async () => {
    seed(DeliveryStatus.CANCELLED);
    const result = await complete();
    assert.equal(result.status, 400, result.text);
    assert.equal(db.deliveries[0]!.status, DeliveryStatus.CANCELLED);
  });

  // Retrying after a dropped response must not look like a failure.
  it('is idempotent when tapped twice', async () => {
    await complete();
    const second = await complete();
    assert.equal(second.status, 200, second.text);
    assert.equal(db.deliveries[0]!.status, DeliveryStatus.DELIVERED);
  });

  it('stores an uploaded proof photo', async () => {
    await complete({ proofUrl: 'https://cdn.benbax.test/proof-1.jpg', recipientName: 'Ama' });
    assert.equal(db.proofs.length, 1);
    assert.equal(db.proofs[0]!.photoUrl, 'https://cdn.benbax.test/proof-1.jpg');
    assert.equal(db.proofs[0]!.recipientName, 'Ama');
  });

  // The app currently sends the camera's local URI, which is meaningless to
  // anyone else. It must not be stored as if it were a viewable photo, and it
  // must not stop the rider closing the job.
  it('ignores a local file URI but still completes', async () => {
    const result = await complete({ proofUri: 'file:///data/user/0/cache/proof.jpg' });
    assert.equal(result.status, 200, result.text);
    assert.equal(db.deliveries[0]!.status, DeliveryStatus.DELIVERED);
    assert.equal(db.proofs.length, 0);
  });

  it('rejects an unauthenticated call', async () => {
    const response = await fetch(`${baseUrl}/api/v1/deliveries/${DELIVERY_ID}/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(response.status, 401);
  });
});
