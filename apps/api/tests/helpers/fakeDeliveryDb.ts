import { Prisma } from '@prisma/client';

/**
 * An in-memory stand-in for the slice of Prisma the delivery flow touches:
 * quoting, booking, dispatch acceptance, status updates, completion,
 * settlement, rider earnings and the admin price control page.
 *
 * It reproduces the behaviour that logic depends on rather than agreeing with
 * everything: `updateMany` only touches rows that still match its `where`
 * (settlement's once-only claim relies on it), `$transaction` runs against the
 * same store, nested creates/updates land in the right tables, wallet
 * increments use Decimal arithmetic, and tariff versions are unique.
 */

type Row = Record<string, unknown>;

export type FakeDeliveryDb = ReturnType<typeof createFakeDeliveryDb>;

let idSequence = 0;
const nextId = (prefix: string) => `${prefix}-${++idSequence}`;

function isPlainObject(value: unknown): value is Row {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    !(value instanceof Date) &&
    !(value instanceof Prisma.Decimal)
  );
}

function comparable(value: unknown) {
  if (value instanceof Date) return value.getTime();
  if (value instanceof Prisma.Decimal) return value.toNumber();
  return value;
}

export function createFakeDeliveryDb() {
  const tables = {
    users: [] as Row[],
    deliveries: [] as Row[],
    assignments: [] as Row[],
    riders: [] as Row[],
    payments: [] as Row[],
    proofs: [] as Row[],
    statusEvents: [] as Row[],
    wallets: [] as Row[],
    walletTransactions: [] as Row[],
    tariffs: [] as Row[],
  };

  /** Relation filters, keyed by `table.relation`, resolving to the related row. */
  const relations: Record<string, (row: Row) => Row | undefined> = {
    'assignments.riderProfile': (row) => tables.riders.find((r) => r.id === row.riderProfileId),
    'assignments.delivery': (row) => tables.deliveries.find((d) => d.id === row.deliveryId),
    'payments.delivery': (row) => tables.deliveries.find((d) => d.id === row.deliveryId),
  };

  function matches(table: keyof typeof tables, row: Row, where: Row | undefined): boolean {
    if (!where) return true;
    return Object.entries(where).every(([key, condition]) => {
      if (key === 'OR') return (condition as Row[]).some((c) => matches(table, row, c));
      if (table === 'deliveries' && key === 'assignments') {
        const some = (condition as { some: Row }).some;
        return tables.assignments.some(
          (a) => a.deliveryId === row.id && matches('assignments', a, some)
        );
      }
      const relation = relations[`${table}.${key}`];
      if (relation) {
        const related = relation(row);
        const relatedTable =
          key === 'riderProfile' ? 'riders' : key === 'delivery' ? 'deliveries' : table;
        return !!related && matches(relatedTable, related, condition as Row);
      }
      const value = comparable(row[key]);
      if (isPlainObject(condition)) {
        if ('in' in condition) return (condition.in as unknown[]).includes(value);
        if ('not' in condition) return value !== comparable(condition.not);
        if ('gte' in condition)
          return value != null && (value as number) >= (comparable(condition.gte) as number);
        return false;
      }
      return value === comparable(condition ?? null) || (condition === null && value == null);
    });
  }

  function applyData(row: Row, data: Row) {
    for (const [key, value] of Object.entries(data)) {
      if (isPlainObject(value) && ('increment' in value || 'decrement' in value)) {
        const current = new Prisma.Decimal((row[key] as Prisma.Decimal.Value | undefined) ?? 0);
        const delta = new Prisma.Decimal(
          (value.increment ?? value.decrement) as Prisma.Decimal.Value
        );
        row[key] = 'increment' in value ? current.add(delta) : current.sub(delta);
        // Integer counters stay plain numbers, as Prisma returns them.
        if (key === 'totalDeliveries' || key === 'totalTrips')
          row[key] = (row[key] as Prisma.Decimal).toNumber();
      } else {
        row[key] = value;
      }
    }
    row.updatedAt = new Date();
  }

  function pickFirst(rows: Row[], orderBy?: Row) {
    if (!orderBy) return rows[0];
    const [[field, direction]] = Object.entries(orderBy) as [[string, 'asc' | 'desc']];
    return [...rows].sort((a, b) => {
      const av = comparable(a[field]) as number;
      const bv = comparable(b[field]) as number;
      return direction === 'desc' ? (bv ?? 0) - (av ?? 0) : (av ?? 0) - (bv ?? 0);
    })[0];
  }

  /** Shallow copies with the related rows code commonly includes. No cycles. */
  const withDeliveryRelations = (row: Row) => ({
    ...row,
    payment: tables.payments.find((p) => p.deliveryId === row.id) ?? null,
    assignments: tables.assignments.filter((a) => a.deliveryId === row.id).map((a) => ({ ...a })),
  });
  const withAssignmentRelations = (row: Row) => ({
    ...row,
    delivery: { ...(tables.deliveries.find((d) => d.id === row.deliveryId) ?? {}) },
    riderProfile: { ...(tables.riders.find((r) => r.id === row.riderProfileId) ?? {}) },
  });

  const prisma = {
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(prisma),

    user: {
      findUnique: async ({ where }: { where: Row }) =>
        tables.users.find((u) => matches('users', u, where)) ?? null,
      findMany: async () => [],
    },

    delivery: {
      create: async ({ data }: { data: Row }) => {
        const { payment, ...columns } = data as Row & { payment?: { create: Row } };
        // The chat thread is its own table, which none of these flows read.
        delete columns.chatThread;
        const row: Row = {
          id: nextId('delivery'),
          settledAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...columns,
        };
        tables.deliveries.push(row);
        if (payment?.create) {
          tables.payments.push({
            id: nextId('payment'),
            deliveryId: row.id,
            status: 'PENDING',
            ...payment.create,
          });
        }
        return withDeliveryRelations(row);
      },
      findUnique: async ({ where }: { where: Row }) => {
        const row = tables.deliveries.find((d) => matches('deliveries', d, where));
        return row ? withDeliveryRelations(row) : null;
      },
      findFirst: async ({ where }: { where: Row }) => {
        const row = tables.deliveries.find((d) => matches('deliveries', d, where));
        return row ? withDeliveryRelations(row) : null;
      },
      findMany: async ({ where }: { where?: Row } = {}) =>
        tables.deliveries.filter((d) => matches('deliveries', d, where)).map(withDeliveryRelations),
      update: async ({ where, data }: { where: Row; data: Row }) => {
        const row = tables.deliveries.find((d) => matches('deliveries', d, where));
        if (!row) throw new Error('delivery not found');
        applyData(row, data);
        return withDeliveryRelations(row);
      },
      updateMany: async ({ where, data }: { where: Row; data: Row }) => {
        const rows = tables.deliveries.filter((d) => matches('deliveries', d, where));
        rows.forEach((row) => applyData(row, data));
        return { count: rows.length };
      },
      count: async ({ where }: { where?: Row } = {}) =>
        tables.deliveries.filter((d) => matches('deliveries', d, where)).length,
      aggregate: async ({ where, _sum }: { where?: Row; _sum: Record<string, boolean> }) => {
        const rows = tables.deliveries.filter((d) => matches('deliveries', d, where));
        const sums: Record<string, Prisma.Decimal | null> = {};
        for (const field of Object.keys(_sum)) {
          const present = rows.filter((r) => r[field] != null);
          sums[field] = present.length
            ? present.reduce(
                (total: Prisma.Decimal, r) =>
                  total.add(new Prisma.Decimal(r[field] as Prisma.Decimal.Value)),
                new Prisma.Decimal(0)
              )
            : null;
        }
        return { _count: { _all: rows.length }, _sum: sums };
      },
    },

    deliveryAssignment: {
      findFirst: async ({ where, orderBy }: { where: Row; orderBy?: Row }) => {
        const row = pickFirst(
          tables.assignments.filter((a) => matches('assignments', a, where)),
          orderBy
        );
        return row ? withAssignmentRelations(row) : null;
      },
      findMany: async ({ where }: { where?: Row } = {}) =>
        tables.assignments
          .filter((a) => matches('assignments', a, where))
          .map(withAssignmentRelations),
      count: async ({ where }: { where?: Row } = {}) =>
        tables.assignments.filter((a) => matches('assignments', a, where)).length,
      updateMany: async ({ where, data }: { where: Row; data: Row }) => {
        const rows = tables.assignments.filter((a) => matches('assignments', a, where));
        rows.forEach((row) => applyData(row, data));
        return { count: rows.length };
      },
      update: async ({ where, data }: { where: Row; data: Row }) => {
        const row = tables.assignments.find((a) => matches('assignments', a, where));
        if (!row) throw new Error('assignment not found');
        const { delivery, riderProfile, ...columns } = data as Row & {
          delivery?: { update: Row };
          riderProfile?: { update: Row };
        };
        applyData(row, columns);
        if (delivery?.update) {
          const d = tables.deliveries.find((x) => x.id === row.deliveryId);
          if (d) applyData(d, delivery.update);
        }
        if (riderProfile?.update) {
          const r = tables.riders.find((x) => x.id === row.riderProfileId);
          if (r) applyData(r, riderProfile.update);
        }
        return withAssignmentRelations(row);
      },
    },

    // No GPS is recorded in these flows; reads just need to succeed.
    deliveryTrackingPoint: {
      findMany: async () => [],
    },

    riderProfile: {
      findUnique: async ({ where }: { where: Row }) =>
        tables.riders.find((r) => matches('riders', r, where)) ?? null,
      findMany: async () => [], // nobody online: automatic dispatch offers nothing
      update: async ({ where, data }: { where: Row; data: Row }) => {
        const row = tables.riders.find((r) => matches('riders', r, where));
        if (!row) throw new Error('rider not found');
        applyData(row, data);
        return row;
      },
      updateMany: async ({ where, data }: { where: Row; data: Row }) => {
        const rows = tables.riders.filter((r) => matches('riders', r, where));
        rows.forEach((row) => applyData(row, data));
        return { count: rows.length };
      },
    },

    payment: {
      findUnique: async ({ where }: { where: Row }) =>
        tables.payments.find((p) => matches('payments', p, where)) ?? null,
      findFirst: async ({ where }: { where: Row }) =>
        tables.payments.find((p) => matches('payments', p, where)) ?? null,
      create: async ({ data }: { data: Row }) => {
        const row = { id: nextId('payment'), ...data };
        tables.payments.push(row);
        return row;
      },
      update: async ({ where, data }: { where: Row; data: Row }) => {
        const row = tables.payments.find((p) => matches('payments', p, where));
        if (!row) throw new Error('payment not found');
        applyData(row, data);
        return row;
      },
      updateMany: async ({ where, data }: { where: Row; data: Row }) => {
        const rows = tables.payments.filter((p) => matches('payments', p, where));
        rows.forEach((row) => applyData(row, data));
        return { count: rows.length };
      },
    },

    deliveryProof: {
      upsert: async ({ where, create, update }: { where: Row; create: Row; update: Row }) => {
        const row = tables.proofs.find((p) => matches('proofs', p, where));
        if (row) {
          applyData(row, update);
          return row;
        }
        const created = { id: nextId('proof'), ...create };
        tables.proofs.push(created);
        return created;
      },
    },

    deliveryStatusEvent: {
      create: async ({ data }: { data: Row }) => {
        tables.statusEvents.push(data);
        return data;
      },
    },

    wallet: {
      findUnique: async ({ where }: { where: Row }) =>
        tables.wallets.find((w) => matches('wallets', w, where)) ?? null,
      create: async ({ data }: { data: Row }) => {
        const row = { id: nextId('wallet'), balance: new Prisma.Decimal(0), ...data };
        tables.wallets.push(row);
        return row;
      },
      update: async ({ where, data }: { where: Row; data: Row }) => {
        const row = tables.wallets.find((w) => matches('wallets', w, where));
        if (!row) throw new Error('wallet not found');
        applyData(row, data);
        return row;
      },
    },

    walletTransaction: {
      findFirst: async ({ where }: { where: Row }) =>
        tables.walletTransactions.find((t) => matches('walletTransactions', t, where)) ?? null,
      create: async ({ data }: { data: Row }) => {
        const row = { id: nextId('wtx'), createdAt: new Date(), ...data };
        tables.walletTransactions.push(row);
        return row;
      },
    },

    deliveryTariff: {
      findFirst: async ({ orderBy }: { orderBy?: Row } = {}) =>
        pickFirst(tables.tariffs, orderBy) ?? null,
      findMany: async ({ take }: { take?: number } = {}) =>
        [...tables.tariffs]
          .sort((a, b) => (b.version as number) - (a.version as number))
          .slice(0, take ?? tables.tariffs.length),
      create: async ({ data }: { data: Row }) => {
        if (tables.tariffs.some((t) => t.version === data.version)) {
          throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed on version', {
            code: 'P2002',
            clientVersion: 'fake',
          });
        }
        const row = { id: nextId('tariff'), createdAt: new Date(), note: null, ...data };
        tables.tariffs.push(row);
        return row;
      },
    },

    // Touched by best-effort notification fan-out, which swallows failures.
    notification: { createMany: async () => ({ count: 0 }), create: async () => ({}) },
    deviceToken: { findMany: async () => [], deleteMany: async () => ({ count: 0 }) },
  };

  /** Empties every table, keeping the same objects so references stay valid. */
  function reset() {
    for (const rows of Object.values(tables)) rows.length = 0;
  }

  /** The balance of a user's wallet, or 0 when they have none yet. */
  function walletBalance(userId: string) {
    const wallet = tables.wallets.find((w) => w.userId === userId);
    return wallet ? new Prisma.Decimal(wallet.balance as Prisma.Decimal.Value).toNumber() : 0;
  }

  return { prisma, tables, reset, walletBalance };
}
