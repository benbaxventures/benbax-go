import { DeliveryCategory, DeliveryPackageSize, DeliveryStatus, UserRole } from '@prisma/client';
import { Router } from 'express';
import { z } from 'zod';
import { requireAuth, requireRoles, rolesOf } from '../../middleware/auth';
import { validate } from '../../middleware/validate';
import { realtimeEvents } from '../../realtime/events';
import { asyncHandler } from '../../utils/asyncHandler';
import { created, ok } from '../../utils/response';
import { httpsUrl } from '../../utils/safeFields';
import { dispatchDelivery } from '../dispatch/dispatch.service';
import * as service from './deliveries.service';

export const deliveriesRouter = Router();

const addressSchema = z.object({
  label: z.string().min(2).max(200),
  address: z.string().max(500).optional(),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  landmark: z.string().max(200).optional(),
  voiceNoteUrl: httpsUrl.optional(),
  whatsappLocationUrl: httpsUrl.optional(),
  contactName: z.string().max(120).optional(),
  contactPhone: z.string().max(32).optional(),
});

const quoteSchema = z.object({
  body: z.object({
    category: z.nativeEnum(DeliveryCategory),
    pickup: addressSchema,
    dropoff: addressSchema,
    // Optional so apps released before package sizes keep booking (as SMALL).
    packageSize: z.nativeEnum(DeliveryPackageSize).optional(),
    fragile: z.boolean().optional(),
  }),
});

const createSchema = z.object({
  body: quoteSchema.shape.body.extend({
    scheduledFor: z.string().datetime().optional(),
    recipientName: z.string().max(120).optional(),
    recipientPhone: z.string().max(32).optional(),
    notes: z.string().max(500).optional(),
    paymentMethod: z.enum(['MTN_MOMO', 'PAYSTACK_CARD', 'WALLET', 'CASH_ON_DELIVERY']).optional(),
    // The total the customer saw; booking is refused if the price has moved since.
    expectedTotal: z.number().positive().optional(),
  }),
});

const statusSchema = z.object({
  params: z.object({ id: z.string().min(1) }),
  body: z.object({ status: z.nativeEnum(DeliveryStatus) }),
});

const cancelSchema = z.object({
  params: z.object({ id: z.string().min(1) }),
  body: z
    .object({ reason: z.string().max(300).optional() })
    .optional()
    .default({}),
});

// Hand-over evidence is optional and permissive on purpose: a rider standing at
// the door must never be blocked from closing a job because the proof photo
// would not validate. `proofUri` is what the partner app sends today.
const completeSchema = z.object({
  params: z.object({ id: z.string().min(1) }),
  body: z
    .object({
      proofUri: z.string().max(2000).optional(),
      proofUrl: z.string().max(2000).optional(),
      recipientName: z.string().max(120).optional(),
      notes: z.string().max(500).optional(),
    })
    .optional()
    .default({}),
});

deliveriesRouter.use(requireAuth);

deliveriesRouter.post(
  '/quote',
  validate(quoteSchema),
  asyncHandler(async (req, res) => ok(res, await service.quoteDelivery(req.body)))
);

deliveriesRouter.post(
  '/',
  // Any authenticated end user can request a delivery. Blocking non-CUSTOMER
  // roles here surfaced as a 403 "Permission denied" when booking.
  requireRoles(
    UserRole.CUSTOMER,
    UserRole.RIDER,
    UserRole.DRIVER,
    UserRole.ADMIN,
    UserRole.OPERATIONS
  ),
  validate(createSchema),
  asyncHandler(async (req, res) => {
    const delivery = await service.createDelivery({
      ...req.body,
      customerId: req.user!.id,
    });
    const scheduledTime = delivery.scheduledFor?.getTime();
    if (scheduledTime && scheduledTime > Date.now()) {
      setTimeout(
        () => {
          void dispatchDelivery(delivery.id, req.app.get('io')).catch((error) =>
            console.error('[api] scheduled delivery dispatch failed', {
              deliveryId: delivery.id,
              error,
            })
          );
        },
        Math.min(scheduledTime - Date.now(), 2_147_483_647)
      );
    } else {
      void dispatchDelivery(delivery.id, req.app.get('io')).catch((error) =>
        console.error('[api] delivery dispatch failed', { deliveryId: delivery.id, error })
      );
    }
    return created(res, delivery);
  })
);

deliveriesRouter.get(
  '/',
  asyncHandler(async (req, res) => ok(res, await service.listCustomerDeliveries(req.user!.id)))
);

deliveriesRouter.get(
  '/:id',
  asyncHandler(async (req, res) => ok(res, await service.getDelivery(req.params.id!, req.user!.id)))
);

// Operations staff may set any status on any delivery. A rider may only report
// progress (picked up, on the way, arrived) on a job they have accepted; this
// route used to take any status from any rider for any delivery.
deliveriesRouter.patch(
  '/:id/status',
  requireRoles(UserRole.RIDER, UserRole.ADMIN, UserRole.OPERATIONS),
  validate(statusSchema),
  asyncHandler(async (req, res) => {
    const canOverride = rolesOf(req.user!).some(
      (role) => role === UserRole.ADMIN || role === UserRole.OPERATIONS
    );
    const delivery = canOverride
      ? await service.updateDeliveryStatus(req.params.id!, req.body.status, req.user!.id)
      : await service.advanceDeliveryByRider(req.params.id!, req.user!.id, req.body.status);
    return ok(res, delivery);
  })
);

// The rider's own "delivered" action. The partner app has always called this;
// until now the route did not exist, so the button 404'd and the rider stayed
// marked ON_DELIVERY forever.
deliveriesRouter.post(
  '/:id/complete',
  requireRoles(UserRole.RIDER),
  validate(completeSchema),
  asyncHandler(async (req, res) => {
    // The app currently sends the camera's local `file://` URI, which means
    // nothing to anyone else, so only a real uploaded URL is stored. Capturing
    // the photo still has to go through /media for it to be viewable.
    const candidate = req.body?.proofUrl ?? req.body?.proofUri;
    const photoUrl =
      typeof candidate === 'string' && /^https:\/\//i.test(candidate) ? candidate : undefined;

    const delivery = await service.completeDeliveryByRider(req.params.id!, req.user!.id, {
      ...(photoUrl ? { photoUrl } : {}),
      ...(req.body?.recipientName ? { recipientName: req.body.recipientName } : {}),
      ...(req.body?.notes ? { notes: req.body.notes } : {}),
    });

    const io = req.app.get('io');
    io?.to(`delivery:${delivery.id}`).emit(realtimeEvents.deliveryUpdated, delivery);
    io?.to(`user:${delivery.customerId}`).emit(realtimeEvents.deliveryUpdated, delivery);
    io?.to('admins').emit(realtimeEvents.deliveryUpdated, delivery);
    return ok(res, delivery);
  })
);

deliveriesRouter.post(
  '/:id/cancel',
  validate(cancelSchema),
  asyncHandler(async (req, res) => {
    const delivery = await service.cancelDelivery(req.params.id!, req.user!, req.body?.reason);
    const io = req.app.get('io');
    io?.to(`delivery:${delivery.id}`).emit(realtimeEvents.deliveryUpdated, delivery);
    io?.to(`user:${delivery.customerId}`).emit(realtimeEvents.deliveryUpdated, delivery);
    io?.to('admins').emit(realtimeEvents.deliveryUpdated, delivery);
    return ok(res, delivery);
  })
);
