import type { Delivery, DeliveryCategory } from '@prisma/client';
import {
  CancelActor,
  DeliveryStatus,
  PaymentMethod,
  PaymentStatus,
  Prisma,
  RiderStatus,
} from '@prisma/client';
import { nanoid } from 'nanoid';
import { prisma } from '../../config/prisma';
import { isStaff, type AuthUser } from '../../middleware/auth';
import { badRequest, conflict, forbidden, notFound } from '../../utils/http';
import { PUBLIC_USER_SELECT } from '../../utils/safeFields';
import { haversineKm } from '../dispatch/dispatch.engine';
import { notifyDeliveryRequested } from '../notifications/triggers';
import { recordDeliveryStatusEvent } from '../orders/status-events';
import { commissionRate, settleDelivery } from '../payments/settlement';
import { buildExpectedRoute } from '../tracking/routeSafety';
import {
  estimateDeliveryMinutes,
  priceDelivery,
  priceEverySize,
  splitDeliveryFare,
  type PackageSize,
} from './delivery-pricing';
import { getActiveDeliveryTariff, type ActiveDeliveryTariff } from './delivery-tariff';

/** Who is asking to cancel, including any back-office hat they wear. */
type CancelRequester = Pick<AuthUser, 'id' | 'role' | 'staffRole'>;

const CANCELLABLE_STATUSES: DeliveryStatus[] = [
  DeliveryStatus.DRAFT,
  DeliveryStatus.REQUESTED,
  DeliveryStatus.ASSIGNING,
  DeliveryStatus.ASSIGNED,
  DeliveryStatus.PICKING_UP,
];

type CoordinateInput = {
  label: string;
  address?: string;
  latitude: number;
  longitude: number;
  landmark?: string;
  voiceNoteUrl?: string;
  whatsappLocationUrl?: string;
  contactName?: string;
  contactPhone?: string;
};

type CreateDeliveryInput = {
  customerId: string;
  category: DeliveryCategory;
  pickup: CoordinateInput;
  dropoff: CoordinateInput;
  scheduledFor?: string;
  recipientName?: string;
  recipientPhone?: string;
  notes?: string;
  paymentMethod?: 'MTN_MOMO' | 'PAYSTACK_CARD' | 'WALLET' | 'CASH_ON_DELIVERY';
  packageSize?: PackageSize;
  fragile?: boolean;
  /**
   * The total the customer was shown. When sent, booking is refused if the
   * price has moved since, so nobody is charged a price they did not see.
   */
  expectedTotal?: number;
};

type QuoteInput = Pick<
  CreateDeliveryInput,
  'category' | 'pickup' | 'dropoff' | 'packageSize' | 'fragile'
>;

/**
 * Prices a delivery against the given tariff. Pure: the same job and tariff
 * always give the same quote, which is why the price at booking is the price
 * at drop-off.
 */
function buildDeliveryQuote(input: QuoteInput, tariff: ActiveDeliveryTariff) {
  const packageSize = input.packageSize ?? 'SMALL';
  const fragile = input.fragile ?? false;
  const straightLineKm = haversineKm(input.pickup, input.dropoff);
  const price = priceDelivery({ distanceKm: straightLineKm, packageSize, fragile }, tariff.config);

  return {
    distanceKm: price.distanceKm,
    estimatedMinutes: estimateDeliveryMinutes(price.distanceKm),
    // Kept for apps that read the old quote shape. There is no service fee or
    // surge on deliveries any more: the total is the whole price.
    baseFare: tariff.config.baseFee,
    serviceFee: 0,
    surgeMultiplier: 1,
    total: price.total,
    currency: 'GHS' as const,
    packageSize,
    fragile,
    breakdown: {
      distanceFare: price.distanceFare,
      sizeFee: price.sizeFee,
      fragileFee: price.fragileFee,
    },
    /** Every size priced for this same job, so the customer can compare before choosing. */
    sizeOptions: priceEverySize({ distanceKm: straightLineKm, fragile }, tariff.config),
    /** What ticking "fragile" adds, shown before they tick it. */
    fragileSurcharge: tariff.config.fragileFee,
    tariffVersion: tariff.version,
  };
}

export async function quoteDelivery(input: QuoteInput) {
  return buildDeliveryQuote(input, await getActiveDeliveryTariff());
}

export async function createDelivery(input: CreateDeliveryInput) {
  const quote = await quoteDelivery(input);
  if (input.expectedTotal != null && Math.abs(input.expectedTotal - quote.total) >= 0.005) {
    throw conflict(
      `The price for this delivery is now GHS ${quote.total.toFixed(2)}. Please check it and book again.`,
      'PRICE_CHANGED',
      { quote }
    );
  }
  // Fixed now, with the commission in force at booking: the rider is paid what
  // the offer showed even if the commission changes before drop-off.
  const { riderEarning, platformFee } = splitDeliveryFare(quote.total, commissionRate());
  const expectedRoute = await buildExpectedRoute(
    { latitude: input.pickup.latitude, longitude: input.pickup.longitude },
    { latitude: input.dropoff.latitude, longitude: input.dropoff.longitude }
  );

  const delivery = await prisma.delivery.create({
    data: {
      trackingCode: `BBX-${nanoid(8).toUpperCase()}`,
      customerId: input.customerId,
      category: input.category,
      status: DeliveryStatus.REQUESTED,
      pickupLabel: input.pickup.label,
      pickupAddress: input.pickup.address ?? null,
      pickupLatitude: new Prisma.Decimal(input.pickup.latitude),
      pickupLongitude: new Prisma.Decimal(input.pickup.longitude),
      pickupLandmark: input.pickup.landmark ?? null,
      pickupVoiceNoteUrl: input.pickup.voiceNoteUrl ?? null,
      pickupWhatsappUrl: input.pickup.whatsappLocationUrl ?? null,
      dropoffLabel: input.dropoff.label,
      dropoffAddress: input.dropoff.address ?? null,
      dropoffLatitude: new Prisma.Decimal(input.dropoff.latitude),
      dropoffLongitude: new Prisma.Decimal(input.dropoff.longitude),
      dropoffLandmark: input.dropoff.landmark ?? null,
      dropoffVoiceNoteUrl: input.dropoff.voiceNoteUrl ?? null,
      dropoffWhatsappUrl: input.dropoff.whatsappLocationUrl ?? null,
      recipientName: input.recipientName ?? input.dropoff.contactName ?? null,
      recipientPhone: input.recipientPhone ?? input.dropoff.contactPhone ?? null,
      ...(input.scheduledFor ? { scheduledFor: new Date(input.scheduledFor) } : {}),
      distanceKm: quote.distanceKm,
      etaMinutes: quote.estimatedMinutes,
      baseFare: quote.baseFare,
      serviceFee: quote.serviceFee,
      surgeMultiplier: quote.surgeMultiplier,
      totalFare: quote.total,
      packageSize: quote.packageSize,
      fragile: quote.fragile,
      riderEarning,
      platformFee,
      notes: input.notes ?? null,
      metadata: {
        expectedRoute,
        // The receipt lines, frozen at booking so a later tariff change can
        // never rewrite what this customer was charged.
        pricing: {
          tariffVersion: quote.tariffVersion,
          distanceKm: quote.distanceKm,
          ...quote.breakdown,
          total: quote.total,
        },
      },
      ...(input.paymentMethod
        ? {
            payment: {
              create: {
                method: input.paymentMethod,
                amount: quote.total,
                currency: 'GHS',
              },
            },
          }
        : {}),
      chatThread: { create: {} },
    },
    include: {
      payment: true,
      assignments: true,
    },
  });

  await recordDeliveryStatusEvent(delivery.id, {
    fromStatus: null,
    toStatus: DeliveryStatus.REQUESTED,
    actorId: input.customerId,
    note: 'Delivery requested',
  });

  // Alert the rider fleet and ops team that a new delivery is up for grabs.
  notifyDeliveryRequested(delivery);

  return delivery;
}

// The Delivery row stores pickup/dropoff/fare as flat columns, but the client
// contract (DeliverySummary) expects nested `pickup`, `dropoff`, and `quote`
// objects. Returning the raw row makes `delivery.pickup` undefined on the
// client, which crashes the Orders list. Map to the nested shape here so the
// API response matches the shared contract.
/** The receipt lines stored at booking; absent on deliveries booked before them. */
function bookedPricing(metadata: Prisma.JsonValue) {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return undefined;
  const pricing = (metadata as Record<string, unknown>).pricing;
  if (!pricing || typeof pricing !== 'object' || Array.isArray(pricing)) return undefined;
  const { distanceFare, sizeFee, fragileFee } = pricing as Record<string, unknown>;
  if (typeof distanceFare !== 'number') return undefined;
  return {
    distanceFare,
    sizeFee: typeof sizeFee === 'number' ? sizeFee : 0,
    fragileFee: typeof fragileFee === 'number' ? fragileFee : 0,
  };
}

function toDeliverySummary(d: Delivery) {
  const breakdown = bookedPricing(d.metadata);
  return {
    id: d.id,
    trackingCode: d.trackingCode,
    category: d.category,
    status: d.status,
    pickup: {
      label: d.pickupLabel,
      formattedAddress: d.pickupAddress ?? undefined,
      landmark: d.pickupLandmark ?? undefined,
      latitude: Number(d.pickupLatitude),
      longitude: Number(d.pickupLongitude),
    },
    dropoff: {
      label: d.dropoffLabel,
      formattedAddress: d.dropoffAddress ?? undefined,
      landmark: d.dropoffLandmark ?? undefined,
      latitude: Number(d.dropoffLatitude),
      longitude: Number(d.dropoffLongitude),
    },
    quote: {
      distanceKm: Number(d.distanceKm),
      estimatedMinutes: d.etaMinutes,
      baseFare: Number(d.baseFare),
      surgeMultiplier: Number(d.surgeMultiplier),
      serviceFee: Number(d.serviceFee),
      total: Number(d.totalFare),
      currency: 'GHS' as const,
      packageSize: d.packageSize,
      fragile: d.fragile,
      ...(breakdown ? { breakdown } : {}),
    },
    scheduledFor: d.scheduledFor?.toISOString(),
    createdAt: d.createdAt.toISOString(),
  };
}

export async function listCustomerDeliveries(customerId: string) {
  const deliveries = await prisma.delivery.findMany({
    where: { customerId },
    orderBy: { createdAt: 'desc' },
    take: 50,
    include: { payment: true, assignments: { take: 1, orderBy: { offeredAt: 'desc' } } },
  });

  return deliveries.map(toDeliverySummary);
}

export async function getDelivery(id: string, requesterId: string) {
  const delivery = await prisma.delivery.findFirst({
    where: {
      id,
      OR: [
        { customerId: requesterId },
        { assignments: { some: { riderProfile: { userId: requesterId } } } },
      ],
    },
    include: {
      payment: true,
      proof: true,
      customer: { select: { id: true, name: true, phone: true } },
      trackingPoints: { orderBy: { capturedAt: 'desc' }, take: 25 },
      assignments: {
        include: {
          riderProfile: { include: { user: { select: PUBLIC_USER_SELECT }, vehicle: true } },
        },
        orderBy: { offeredAt: 'desc' },
      },
    },
  });

  if (!delivery) throw notFound('Delivery not found');
  return delivery;
}

export async function updateDeliveryStatus(id: string, status: DeliveryStatus, actorId?: string) {
  const current = await prisma.delivery.findUnique({ where: { id }, select: { status: true } });
  if (!current) throw notFound('Delivery not found');

  const updated = await prisma.delivery.update({
    where: { id },
    data: { status },
  });

  if (current.status !== status) {
    await recordDeliveryStatusEvent(id, {
      fromStatus: current.status,
      toStatus: status,
      actorId: actorId ?? null,
    });
  }

  // The rider hands over the package and takes the cash in the same moment, so a
  // cash delivery is paid once it is delivered.
  if (status === DeliveryStatus.DELIVERED) {
    await prisma.payment.updateMany({
      where: {
        deliveryId: id,
        method: PaymentMethod.CASH_ON_DELIVERY,
        status: { not: PaymentStatus.PAID },
      },
      data: { status: PaymentStatus.PAID },
    });

    // Pay the rider and take the platform's commission. Runs on every
    // DELIVERED update, not just the first, so a retry after a failure here
    // finishes the job; settlement itself makes sure it only happens once.
    await settleDelivery(id);
  }

  return updated;
}

/** The steps a rider reports on their own job between accepting and handing over. */
const RIDER_PROGRESS_STATUSES: DeliveryStatus[] = [
  DeliveryStatus.PICKING_UP,
  DeliveryStatus.IN_TRANSIT,
  DeliveryStatus.ARRIVED,
];

/** Statuses a rider's progress report may move a delivery on from. */
const RIDER_PROGRESSABLE_FROM: DeliveryStatus[] = [
  DeliveryStatus.ASSIGNED,
  DeliveryStatus.PICKING_UP,
  DeliveryStatus.IN_TRANSIT,
  DeliveryStatus.ARRIVED,
];

/**
 * A rider reporting progress on a job they hold: picked up, on the way,
 * arrived. Handing over goes through completeDeliveryByRider, which records
 * proof and settles; cancelling goes through cancelDelivery.
 *
 * The status endpoint used to accept any status from any rider for any
 * delivery, so one rider could mark another's job DELIVERED and have its
 * cash recorded as collected.
 */
export async function advanceDeliveryByRider(
  id: string,
  riderUserId: string,
  status: DeliveryStatus
) {
  if (!RIDER_PROGRESS_STATUSES.includes(status)) {
    throw forbidden(
      'Riders can report pickup, transit and arrival here. Use Complete delivery to hand the package over.'
    );
  }

  const assignment = await prisma.deliveryAssignment.findFirst({
    where: { deliveryId: id, riderProfile: { userId: riderUserId }, status: 'ACCEPTED' },
    select: { id: true },
  });
  if (!assignment) throw forbidden('You are not assigned to this delivery');

  const delivery = await prisma.delivery.findUnique({ where: { id }, select: { status: true } });
  if (!delivery) throw notFound('Delivery not found');
  if (!RIDER_PROGRESSABLE_FROM.includes(delivery.status)) {
    throw badRequest(`This delivery can no longer be updated (status: ${delivery.status})`);
  }

  return updateDeliveryStatus(id, status, riderUserId);
}

/** Statuses a rider may hand the package over from. */
const COMPLETABLE_STATUSES: DeliveryStatus[] = [
  DeliveryStatus.ASSIGNED,
  DeliveryStatus.PICKING_UP,
  DeliveryStatus.IN_TRANSIT,
  DeliveryStatus.ARRIVED,
  // Already delivered: a second tap (bad signal, retry) is a no-op, not an error.
  DeliveryStatus.DELIVERED,
];

/**
 * The rider's own "delivered" action, mirroring updateDriverRideStatus for rides.
 *
 * Checks the caller actually holds the assignment first, so one rider can
 * never close another rider's job.
 *
 * Completing also releases the rider. Accepting a job sets their profile to
 * ON_DELIVERY, and nothing else ever clears it — so without this they stay
 * marked busy forever and dispatch keeps scoring them as unavailable.
 */
export async function completeDeliveryByRider(
  id: string,
  riderUserId: string,
  proof?: { photoUrl?: string; recipientName?: string; notes?: string }
) {
  const assignment = await prisma.deliveryAssignment.findFirst({
    where: {
      deliveryId: id,
      riderProfile: { userId: riderUserId },
      status: { in: ['ACCEPTED', 'COMPLETED'] },
    },
    select: { id: true, status: true, riderProfileId: true },
  });
  if (!assignment) throw forbidden('You are not assigned to this delivery');

  const delivery = await prisma.delivery.findUnique({ where: { id }, select: { status: true } });
  if (!delivery) throw notFound('Delivery not found');
  if (!COMPLETABLE_STATUSES.includes(delivery.status)) {
    throw badRequest(`Delivery can no longer be completed (status: ${delivery.status})`);
  }

  // Evidence is written before the status flips, so a failure here surfaces
  // while the job is still open rather than after it is closed.
  const hasProof = proof && (proof.photoUrl ?? proof.recipientName ?? proof.notes);
  if (hasProof) {
    await prisma.deliveryProof.upsert({
      where: { deliveryId: id },
      create: { deliveryId: id, ...proof, verifiedAt: new Date() },
      update: { ...proof, verifiedAt: new Date() },
    });
  }

  const updated = await updateDeliveryStatus(id, DeliveryStatus.DELIVERED, riderUserId);

  if (assignment.status === 'ACCEPTED') {
    await prisma.deliveryAssignment.update({
      where: { id: assignment.id },
      data: { status: 'COMPLETED', respondedAt: new Date() },
    });
  }

  // Hand the rider back to the pool. Guarded on ON_DELIVERY so a rider who
  // went offline mid-job is not silently pulled back online.
  await prisma.riderProfile.updateMany({
    where: { id: assignment.riderProfileId, status: RiderStatus.ON_DELIVERY },
    data: { status: RiderStatus.ACTIVE },
  });

  return updated;
}

/**
 * Which hat the canceller was wearing, for the cancellation record.
 *
 * Order matters now that one account can be both a rider and staff: someone
 * dropping a job they are actually assigned to is abandoning it as the rider,
 * whatever back-office access they also hold, so that outranks the staff check.
 */
function resolveCancelActor(
  requester: CancelRequester,
  ownerId: string,
  isAssignedRider = false
): CancelActor {
  if (requester.id === ownerId) return CancelActor.CUSTOMER;
  if (isAssignedRider) return CancelActor.RIDER;
  if (isStaff(requester)) return CancelActor.ADMIN;
  if (requester.role === 'RIDER') return CancelActor.RIDER;
  if (requester.role === 'DRIVER') return CancelActor.DRIVER;
  return CancelActor.SYSTEM;
}

export async function cancelDelivery(id: string, requester: CancelRequester, reason?: string) {
  const delivery = await prisma.delivery.findUnique({
    where: { id },
    include: {
      assignments: {
        where: { status: { in: ['OFFERED', 'ACCEPTED'] } },
        include: { riderProfile: { select: { id: true, userId: true } } },
      },
    },
  });
  if (!delivery) throw notFound('Delivery not found');

  const isOwner = delivery.customerId === requester.id;
  const isAssignedRider = delivery.assignments.some(
    (assignment) => assignment.riderProfile.userId === requester.id
  );
  if (!isOwner && !isStaff(requester) && !isAssignedRider) {
    throw forbidden('You cannot cancel this delivery');
  }

  if (delivery.status === DeliveryStatus.CANCELLED) return delivery;
  if (!CANCELLABLE_STATUSES.includes(delivery.status)) {
    throw badRequest(`Delivery can no longer be cancelled (status: ${delivery.status})`);
  }

  const cancelledBy = resolveCancelActor(requester, delivery.customerId, isAssignedRider);

  const updated = await prisma.$transaction(async (tx) => {
    // Release the rider and expire any open offers so they can take new jobs.
    for (const assignment of delivery.assignments) {
      await tx.deliveryAssignment.update({
        where: { id: assignment.id },
        data: { status: 'EXPIRED', respondedAt: assignment.respondedAt ?? new Date() },
      });
      await tx.riderProfile.update({
        where: { id: assignment.riderProfile.id },
        data: { status: 'ACTIVE' },
      });
    }
    return tx.delivery.update({
      where: { id },
      data: {
        status: DeliveryStatus.CANCELLED,
        cancelledBy,
        cancellationReason: reason ?? null,
      },
    });
  });

  await recordDeliveryStatusEvent(id, {
    fromStatus: delivery.status,
    toStatus: DeliveryStatus.CANCELLED,
    actorId: requester.id,
    note: reason ? `Cancelled by ${cancelledBy}: ${reason}` : `Cancelled by ${cancelledBy}`,
  });

  return updated;
}
