import { Prisma, UserRole } from '@prisma/client';
import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../config/prisma';
import { requireAuth, requireRoles } from '../../middleware/auth';
import { validate } from '../../middleware/validate';
import { realtimeEvents } from '../../realtime/events';
import { asyncHandler } from '../../utils/asyncHandler';
import { notFound } from '../../utils/http';
import { ok } from '../../utils/response';
import { canWatchDelivery, canWatchRide } from '../access/tripAccess';
import { evaluateTrackingSafety } from './routeSafety';

export const trackingRouter = Router();

const pointSchema = z.object({
  params: z.object({ deliveryId: z.string().min(1) }),
  body: z.object({
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180),
    heading: z.number().min(0).max(360).optional(),
    speedKph: z.number().min(0).max(400).optional(),
    batteryLevel: z.number().int().min(0).max(100).optional(),
    source: z.string().max(20).default('GPS'),
  }),
});

const ridePointSchema = z.object({
  params: z.object({ tripId: z.string().min(1) }),
  body: pointSchema.shape.body,
});

trackingRouter.use(requireAuth);

trackingRouter.post(
  '/deliveries/:deliveryId/points',
  requireRoles(UserRole.RIDER),
  validate(pointSchema),
  asyncHandler(async (req, res) => {
    const rider = await prisma.riderProfile.findUnique({ where: { userId: req.user!.id } });
    if (!rider) throw notFound('Rider profile not found');
    const deliveryId = req.params.deliveryId;
    if (!deliveryId) throw notFound('Delivery not found');
    const delivery = await prisma.delivery.findFirst({
      where: {
        id: deliveryId,
        assignments: { some: { riderProfileId: rider.id } },
      },
    });
    if (!delivery) throw notFound('Delivery not found');

    const point = await prisma.deliveryTrackingPoint.create({
      data: {
        deliveryId,
        riderProfileId: rider.id,
        latitude: new Prisma.Decimal(req.body.latitude),
        longitude: new Prisma.Decimal(req.body.longitude),
        ...(typeof req.body.heading === 'number'
          ? { heading: new Prisma.Decimal(req.body.heading) }
          : {}),
        ...(typeof req.body.speedKph === 'number'
          ? { speedKph: new Prisma.Decimal(req.body.speedKph) }
          : {}),
        ...(typeof req.body.batteryLevel === 'number'
          ? { batteryLevel: req.body.batteryLevel }
          : {}),
        source: req.body.source ?? 'GPS',
      },
    });

    await prisma.riderProfile.update({
      where: { id: rider.id },
      data: {
        currentLatitude: point.latitude,
        currentLongitude: point.longitude,
        lastLocationAt: new Date(),
      },
    });

    req.app.get('io')?.to(`delivery:${deliveryId}`).emit(realtimeEvents.trackingPoint, point);
    req.app
      .get('io')
      ?.to('admins')
      .emit(realtimeEvents.trackingPoint, { ...point, deliveryId });
    await evaluateTrackingSafety({
      delivery,
      rider,
      point,
      io: req.app.get('io'),
    });
    return ok(res, point);
  })
);

trackingRouter.get(
  '/deliveries/:deliveryId/points',
  asyncHandler(async (req, res) => {
    const deliveryId = req.params.deliveryId!;
    // Same answer for 'no such delivery' and 'not yours', so ids can't be probed.
    if (!(await canWatchDelivery(req.user!, deliveryId))) throw notFound('Delivery not found');

    const points = await prisma.deliveryTrackingPoint.findMany({
      where: { deliveryId },
      orderBy: { capturedAt: 'desc' },
      take: 100,
    });
    return ok(res, points.reverse());
  })
);

trackingRouter.post(
  '/rides/:tripId/points',
  requireRoles(UserRole.DRIVER),
  validate(ridePointSchema),
  asyncHandler(async (req, res) => {
    const driver = await prisma.driverProfile.findUnique({ where: { userId: req.user!.id } });
    if (!driver) throw notFound('Driver profile not found');
    const tripId = req.params.tripId;
    if (!tripId) throw notFound('Ride trip not found');
    const trip = await prisma.rideTrip.findFirst({
      where: {
        id: tripId,
        assignments: { some: { driverProfileId: driver.id } },
      },
    });
    if (!trip) throw notFound('Ride trip not found');

    const point = await prisma.rideTrackingPoint.create({
      data: {
        tripId,
        driverProfileId: driver.id,
        latitude: new Prisma.Decimal(req.body.latitude),
        longitude: new Prisma.Decimal(req.body.longitude),
        ...(typeof req.body.heading === 'number'
          ? { heading: new Prisma.Decimal(req.body.heading) }
          : {}),
        ...(typeof req.body.speedKph === 'number'
          ? { speedKph: new Prisma.Decimal(req.body.speedKph) }
          : {}),
        ...(typeof req.body.batteryLevel === 'number'
          ? { batteryLevel: req.body.batteryLevel }
          : {}),
        source: req.body.source ?? 'GPS',
      },
    });

    await prisma.driverProfile.update({
      where: { id: driver.id },
      data: {
        currentLatitude: point.latitude,
        currentLongitude: point.longitude,
        lastLocationAt: new Date(),
      },
    });

    req.app.get('io')?.to(`ride:${tripId}`).emit(realtimeEvents.rideTrackingPoint, point);
    req.app
      .get('io')
      ?.to('admins')
      .emit(realtimeEvents.rideTrackingPoint, { ...point, tripId });
    return ok(res, point);
  })
);

trackingRouter.get(
  '/rides/:tripId/points',
  asyncHandler(async (req, res) => {
    const tripId = req.params.tripId!;
    if (!(await canWatchRide(req.user!, tripId))) throw notFound('Ride trip not found');

    const points = await prisma.rideTrackingPoint.findMany({
      where: { tripId },
      orderBy: { capturedAt: 'desc' },
      take: 100,
    });
    return ok(res, points.reverse());
  })
);
