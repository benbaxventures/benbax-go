import { Prisma } from '@prisma/client';
import { prisma } from '../../config/prisma';
import { badRequest, conflict } from '../../utils/http';
import {
  DEFAULT_DELIVERY_TARIFF,
  deliveryTariffConfigSchema,
  type DeliveryTariffConfig,
} from './delivery-pricing';

/**
 * Which delivery tariff is live. Admins save new versions from the price
 * control page; the newest version is the one customers are charged. With no
 * saved versions the tariff built into the API applies (version 0).
 */
export type ActiveDeliveryTariff = {
  /** 0 is the built-in tariff; saved versions count up from 1. */
  version: number;
  config: DeliveryTariffConfig;
  source: 'built-in' | 'admin';
  note: string | null;
  createdByName: string | null;
  createdAt: string | null;
};

export const BUILT_IN_DELIVERY_TARIFF: ActiveDeliveryTariff = {
  version: 0,
  config: DEFAULT_DELIVERY_TARIFF,
  source: 'built-in',
  note: null,
  createdByName: null,
  createdAt: null,
};

/**
 * Quotes are frequent and the tariff rarely changes, so it is cached briefly.
 * A save clears this instance's cache at once; any other instance picks the
 * change up within this window.
 */
const CACHE_TTL_MS = 15_000;
let cached: { value: ActiveDeliveryTariff; expiresAt: number } | null = null;

export function clearDeliveryTariffCache() {
  cached = null;
}

type TariffRow = {
  version: number;
  config: Prisma.JsonValue;
  note: string | null;
  createdByName: string | null;
  createdAt: Date;
};

function toActive(row: TariffRow): ActiveDeliveryTariff {
  const parsed = deliveryTariffConfigSchema.safeParse(row.config);
  if (!parsed.success) {
    // Saves are validated, so this means the row was edited by hand. Keep
    // deliveries bookable at the built-in prices rather than refuse them all.
    console.error('[pricing] delivery tariff version is invalid; using built-in tariff', {
      version: row.version,
      issues: parsed.error.flatten(),
    });
    return BUILT_IN_DELIVERY_TARIFF;
  }
  return {
    version: row.version,
    config: parsed.data,
    source: 'admin',
    note: row.note,
    createdByName: row.createdByName,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function getActiveDeliveryTariff(): Promise<ActiveDeliveryTariff> {
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  const row = await prisma.deliveryTariff.findFirst({ orderBy: { version: 'desc' } });
  const value = row ? toActive(row) : BUILT_IN_DELIVERY_TARIFF;
  cached = { value, expiresAt: Date.now() + CACHE_TTL_MS };
  return value;
}

export async function listDeliveryTariffHistory(limit = 10) {
  const rows = await prisma.deliveryTariff.findMany({
    orderBy: { version: 'desc' },
    take: limit,
    select: { version: true, note: true, createdByName: true, createdAt: true, config: true },
  });
  return rows.map((row) => ({
    version: row.version,
    note: row.note,
    createdByName: row.createdByName,
    createdAt: row.createdAt.toISOString(),
    config: row.config,
  }));
}

/**
 * Saves a new tariff version. `baseVersion` is the version the admin was
 * looking at when they edited: if someone else saved in the meantime the save
 * is refused rather than silently overwriting their prices.
 */
export async function saveDeliveryTariff(input: {
  config: unknown;
  baseVersion: number;
  note?: string;
  actor: { id: string; name: string | null };
}): Promise<ActiveDeliveryTariff> {
  const parsed = deliveryTariffConfigSchema.safeParse(input.config);
  if (!parsed.success) {
    throw badRequest('These delivery prices are not valid', { issues: parsed.error.flatten() });
  }

  const latest = await prisma.deliveryTariff.findFirst({
    orderBy: { version: 'desc' },
    select: { version: true },
  });
  const currentVersion = latest?.version ?? 0;
  const changedMeanwhile = () =>
    conflict(
      'Delivery prices were changed by someone else while you were editing. Reload to see them.',
      'TARIFF_CHANGED',
      { currentVersion }
    );
  if (input.baseVersion !== currentVersion) throw changedMeanwhile();

  let row: TariffRow;
  try {
    row = await prisma.deliveryTariff.create({
      data: {
        version: currentVersion + 1,
        config: parsed.data as unknown as Prisma.InputJsonObject,
        note: input.note?.trim() || null,
        createdById: input.actor.id,
        createdByName: input.actor.name,
      },
    });
  } catch (error) {
    // Two saves raced for the same version number: the other one won.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw changedMeanwhile();
    }
    throw error;
  }

  clearDeliveryTariffCache();
  return toActive(row);
}
