import { DeliveryStatus, Prisma, UserRole } from '@prisma/client';
import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../config/prisma';
import { requireAuth, requireRoles } from '../../middleware/auth';
import { validate } from '../../middleware/validate';
import { realtimeEvents } from '../../realtime/events';
import { asyncHandler } from '../../utils/asyncHandler';
import { notFound } from '../../utils/http';
import { startOfDay, startOfMonth, startOfWeek } from '../../utils/periods';
import { ok } from '../../utils/response';
import { cloudinaryFileUrl } from '../../utils/safeFields';
import { roundMoney } from '../deliveries/delivery-pricing';
import { commissionRate } from '../payments/settlement';

export const ridersRouter = Router();

const availabilitySchema = z.object({
  body: z.object({
    isOnline: z.boolean(),
    latitude: z.number().optional(),
    longitude: z.number().optional(),
  }),
});

const kycSchema = z.object({
  body: z.object({
    documentType: z.string().min(2).max(60),
    fileUrl: cloudinaryFileUrl,
    vehicleType: z.string().max(40).optional(),
    plateNumber: z.string().max(20).optional(),
  }),
});

ridersRouter.use(requireAuth);

ridersRouter.get(
  '/me',
  requireRoles(UserRole.RIDER),
  asyncHandler(async (req, res) => {
    const rider = await prisma.riderProfile.findUnique({
      where: { userId: req.user!.id },
      include: { user: true, vehicle: true, kycDocuments: true },
    });
    if (!rider) throw notFound('Rider profile not found');
    return ok(res, rider);
  })
);

ridersRouter.patch(
  '/me/availability',
  requireRoles(UserRole.RIDER),
  validate(availabilitySchema),
  asyncHandler(async (req, res) => {
    const locationUpdate =
      typeof req.body.latitude === 'number' && typeof req.body.longitude === 'number'
        ? {
            currentLatitude: new Prisma.Decimal(req.body.latitude),
            currentLongitude: new Prisma.Decimal(req.body.longitude),
            lastLocationAt: new Date(),
          }
        : {};

    const rider = await prisma.riderProfile.update({
      where: { userId: req.user!.id },
      data: {
        isOnline: req.body.isOnline,
        status: req.body.isOnline ? 'ACTIVE' : 'OFFLINE',
        ...locationUpdate,
      },
    });

    const io = req.app.get('io');
    io?.to(`rider:${rider.userId}`).emit(realtimeEvents.riderAvailability, rider);
    io?.to('admins').emit(realtimeEvents.riderAvailability, rider);
    return ok(res, rider);
  })
);

ridersRouter.post(
  '/me/kyc',
  requireRoles(UserRole.RIDER),
  validate(kycSchema),
  asyncHandler(async (req, res) => {
    const vehicleUpdate = req.body.vehicleType
      ? {
          vehicle: {
            upsert: {
              create: {
                type: req.body.vehicleType,
                plateNumber: req.body.plateNumber ?? null,
              },
              update: {
                type: req.body.vehicleType,
                plateNumber: req.body.plateNumber ?? null,
              },
            },
          },
        }
      : {};

    const rider = await prisma.riderProfile.update({
      where: { userId: req.user!.id },
      data: {
        kycStatus: 'SUBMITTED',
        kycDocuments: {
          create: {
            type: req.body.documentType,
            fileUrl: req.body.fileUrl,
          },
        },
        ...vehicleUpdate,
      },
      include: { kycDocuments: true, vehicle: true },
    });
    return ok(res, rider);
  })
);

/**
 * Delivery earnings for the partner app's Earnings screen — the same shape the
 * driver endpoint returns, so one screen serves both. Amounts are what the
 * rider takes home: the share fixed at booking, not the customer's total.
 */
ridersRouter.get(
  '/me/earnings',
  requireRoles(UserRole.RIDER),
  asyncHandler(async (req, res) => {
    const rider = await prisma.riderProfile.findUnique({
      where: { userId: req.user!.id },
      select: { id: true, rating: true, totalDeliveries: true },
    });
    if (!rider) throw notFound('Rider profile not found');

    const rate = commissionRate();
    const delivered = await prisma.deliveryAssignment.findMany({
      where: {
        riderProfileId: rider.id,
        status: { in: ['ACCEPTED', 'COMPLETED'] },
        delivery: { status: DeliveryStatus.DELIVERED },
      },
      select: {
        delivery: { select: { totalFare: true, riderEarning: true, updatedAt: true } },
      },
    });

    const now = new Date();
    const dayStart = startOfDay(now);
    const weekStart = startOfWeek(now);
    const monthStart = startOfMonth(now);
    const empty = () => ({ amount: 0, tripCount: 0 });
    const today = empty();
    const thisWeek = empty();
    const thisMonth = empty();

    for (const { delivery } of delivered) {
      // Deliveries booked before the split was stored: same rate as settlement uses.
      const earned =
        delivery.riderEarning != null
          ? Number(delivery.riderEarning)
          : Number(delivery.totalFare) - roundMoney(Number(delivery.totalFare) * rate);
      for (const [bucket, since] of [
        [today, dayStart],
        [thisWeek, weekStart],
        [thisMonth, monthStart],
      ] as const) {
        if (delivery.updatedAt >= since) {
          bucket.amount += earned;
          bucket.tripCount += 1;
        }
      }
    }

    const [accepted, rejected] = await Promise.all([
      prisma.deliveryAssignment.count({
        where: { riderProfileId: rider.id, status: { in: ['ACCEPTED', 'COMPLETED'] } },
      }),
      prisma.deliveryAssignment.count({ where: { riderProfileId: rider.id, status: 'REJECTED' } }),
    ]);
    const responded = accepted + rejected;

    return ok(res, {
      today: { amount: roundMoney(today.amount), tripCount: today.tripCount },
      thisWeek: { amount: roundMoney(thisWeek.amount), tripCount: thisWeek.tripCount },
      thisMonth: { amount: roundMoney(thisMonth.amount), tripCount: thisMonth.tripCount },
      totalTrips: Math.max(rider.totalDeliveries, delivered.length),
      averageRating: rider.rating != null ? Number(rider.rating) : null,
      acceptanceRate: responded > 0 ? Math.round((accepted / responded) * 100) : null,
      completionRate: accepted > 0 ? Math.round((delivered.length / accepted) * 100) : null,
    });
  })
);
