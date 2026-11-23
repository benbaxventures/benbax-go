import { PrismaClient } from '@prisma/client';

/**
 * Columns that must never leave the database by accident.
 *
 * Omitted from every query result unless the query asks for the column by
 * name (`omit: { passwordHash: false }`), which only sign-in does. Before this,
 * any `include: { user: true }` returned the bcrypt hash: a customer viewing
 * their delivery received their rider's hash, and so did every staff socket in
 * the realtime dispatch feed.
 */
const omit = { user: { passwordHash: true } } as const;

function createClient() {
  return new PrismaClient({
    log: process.env.NODE_ENV === 'development' ? ['query', 'error', 'warn'] : ['error'],
    omit,
  });
}

export type AppPrismaClient = ReturnType<typeof createClient>;

/** A transaction handle from the app client (same omit rules as `prisma`). */
export type AppTransactionClient = Parameters<
  Extract<Parameters<AppPrismaClient['$transaction']>[0], (...args: never[]) => unknown>
>[0];

const globalForPrisma = globalThis as unknown as { prisma?: AppPrismaClient };

export const prisma = globalForPrisma.prisma ?? createClient();

if (process.env.NODE_ENV !== 'production') {
  globalForPrisma.prisma = prisma;
}
