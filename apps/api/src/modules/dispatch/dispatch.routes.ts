import { Prisma, UserRole } from '@prisma/client';
import { Router } from 'express';
import { prisma } from '../../config/prisma';
import { requireAuth, requireRoles } from '../../middleware/auth';
import { realtimeEvents } from '../../realtime/events';
import { asyncHandler } from '../../utils/asyncHandler';
import { badRequest, conflict, notFound } from '../../utils/http';
import { ok } from '../../utils/response';
import { PUBLIC_USER_SELECT } from '../../utils/safeFields';
import { recordDeliveryStatusEvent } from '../orders/status-events';
import { rankRiders } from './dispatch.engine';

export const dispatchRouter = Router();

dispatchRouter.use(requireAuth);

dispatchRouter.post(
  '/deliveries/:id/assign',
  requireRoles(UserRole.ADMIN, UserRole.OPERATIONS),
  asyncHandler(async (req, res) => {
    const deliveryId = req.params.id;
    if (!deliveryId) throw badRequest('Delivery id is required');

    const delivery = await prisma.delivery.findUnique({ where: { id: deliveryId } });
    if (!delivery) throw notFound('Delivery not found');

    const riders = await prisma.riderProfile.findMany({
      where: {
        isOnline: true,
        status: 'ACTIVE',
        currentLatitude: { not: null },
        currentLongitude: { not: null },
      },
      take: 25,
    });

    if (!riders.length) throw badRequest('No available riders near pickup');

    const ranked = rankRiders(
      {
        latitude: Number(delivery.pickupLatitude),
        longitude: Number(delivery.pickupLongitude),
      },
      riders.map((rider) => ({
        id: rider.id,
        latitude: Number(rider.currentLatitude),
        longitude: Number(rider.currentLongitude),
        rating: Number(rider.rating),
        activeDeliveries: rider.status === 'ON_DELIVERY' ? 1 : 0,
        lastLocationAgeSeconds: rider.lastLocationAt
          ? Math.floor((Date.now() - rider.lastLocationAt.getTime()) / 1000)
          : 300,
      }))
    );

    const best = ranked[0];
    if (!best) throw badRequest('No dispatch candidates could be ranked');

    const assignment = await prisma.deliveryAssignment.create({
      data: {
        deliveryId: delivery.id,
        riderProfileId: best.riderId,
        score: new Prisma.Decimal(best.score),
        expiresAt: new Date(Date.now() + 45_000),
      },
      include: {
        riderProfile: { include: { user: { select: PUBLIC_USER_SELECT } } },
        delivery: {
          include: {
            customer: { select: { id: true, name: true, phone: true } },
            // So the offer can say whether the rider collects cash at drop-off.
            payment: { select: { method: true, status: true } },
          },
        },
      },
    });

    await prisma.delivery.update({
      where: { id: delivery.id },
      data: { status: 'ASSIGNING' },
    });

    await recordDeliveryStatusEvent(delivery.id, {
      fromStatus: delivery.status,
      toStatus: 'ASSIGNING',
      actorId: req.user!.id,
      note: `Manually dispatched to ${assignment.riderProfile.user.name}`,
    });

    req.app
      .get('io')
      ?.to(`rider:${assignment.riderProfile.userId}`)
      .emit(realtimeEvents.riderOffer, assignment);
    req.app.get('io')?.to('admins').emit(realtimeEvents.deliveryAssigned, assignment);

    return ok(res, { assignment, ranked });
  })
);

/** A delivery still waiting for a rider; once one accepts, nobody else can. */
const OPEN_FOR_ACCEPTANCE = ['REQUESTED', 'ASSIGNING'] as const;

async function requireRiderProfile(userId: string) {
  const rider = await prisma.riderProfile.findUnique({ where: { userId }, select: { id: true } });
  if (!rider) throw notFound('Rider profile not found');
  return rider;
}

// Accept an offer. Only the rider it was offered to, only while it is still
// open, and only while the delivery has no rider yet. This used to update the
// assignment by id alone, so any rider could accept — or reject — an offer
// made to somebody else.
dispatchRouter.post(
  '/assignments/:id/accept',
  requireRoles(UserRole.RIDER),
  asyncHandler(async (req, res) => {
    const rider = await requireRiderProfile(req.user!.id);
    const assignmentId = req.params.id;
    if (!assignmentId) throw badRequest('Assignment id is required');

    const claimed = await prisma.deliveryAssignment.updateMany({
      where: {
        id: assignmentId,
        riderProfileId: rider.id,
        status: 'OFFERED',
        delivery: { status: { in: [...OPEN_FOR_ACCEPTANCE] } },
      },
      data: { status: 'ACCEPTED', respondedAt: new Date() },
    });

    if (claimed.count === 0) {
      const existing = await prisma.deliveryAssignment.findFirst({
        where: { id: assignmentId, riderProfileId: rider.id },
        include: { delivery: true },
      });
      if (!existing) throw notFound('Delivery offer not found');
      // A second tap on a flaky connection: already theirs, nothing to do.
      if (existing.status === 'ACCEPTED') return ok(res, existing);
      throw conflict('This delivery offer is no longer available.', 'OFFER_CLOSED');
    }

    const assignment = await prisma.deliveryAssignment.update({
      where: { id: assignmentId },
      data: {
        delivery: { update: { status: 'ASSIGNED' } },
        riderProfile: { update: { status: 'ON_DELIVERY' } },
      },
      include: { delivery: true },
    });

    await recordDeliveryStatusEvent(assignment.deliveryId, {
      fromStatus: 'ASSIGNING',
      toStatus: 'ASSIGNED',
      actorId: req.user!.id,
      note: 'Rider accepted the offer',
    });

    req.app
      .get('io')
      ?.to(`delivery:${assignment.deliveryId}`)
      .emit(realtimeEvents.deliveryAssigned, assignment);
    return ok(res, assignment);
  })
);

dispatchRouter.post(
  '/assignments/:id/reject',
  requireRoles(UserRole.RIDER),
  asyncHandler(async (req, res) => {
    const rider = await requireRiderProfile(req.user!.id);
    const assignmentId = req.params.id;
    if (!assignmentId) throw badRequest('Assignment id is required');

    await prisma.deliveryAssignment.updateMany({
      where: { id: assignmentId, riderProfileId: rider.id, status: 'OFFERED' },
      data: { status: 'REJECTED', respondedAt: new Date() },
    });
    const assignment = await prisma.deliveryAssignment.findFirst({
      where: { id: assignmentId, riderProfileId: rider.id },
    });
    if (!assignment) throw notFound('Delivery offer not found');
    return ok(res, assignment);
  })
);
