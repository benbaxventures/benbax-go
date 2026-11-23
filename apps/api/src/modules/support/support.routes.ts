import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../config/prisma';
import { requireAuth } from '../../middleware/auth';
import { validate } from '../../middleware/validate';
import { asyncHandler } from '../../utils/asyncHandler';
import { notFound } from '../../utils/http';
import { created, ok } from '../../utils/response';
import { canWatchDelivery } from '../access/tripAccess';

export const supportRouter = Router();

const ticketSchema = z.object({
  body: z.object({
    deliveryId: z.string().max(64).optional(),
    subject: z.string().trim().min(3, 'Add a short subject').max(150),
    description: z.string().trim().min(10, 'Describe the problem in a sentence or two').max(4000),
    priority: z.enum(['LOW', 'NORMAL', 'HIGH', 'URGENT']).default('NORMAL'),
  }),
});

supportRouter.use(requireAuth);

supportRouter.post(
  '/tickets',
  validate(ticketSchema),
  asyncHandler(async (req, res) => {
    // A ticket can only be about a delivery the requester is part of; any id
    // used to be accepted, attaching strangers' deliveries to the ticket.
    if (req.body.deliveryId && !(await canWatchDelivery(req.user!, req.body.deliveryId))) {
      throw notFound('Delivery not found');
    }

    return created(
      res,
      await prisma.supportTicket.create({
        data: {
          requesterId: req.user!.id,
          deliveryId: req.body.deliveryId,
          subject: req.body.subject,
          description: req.body.description,
          priority: req.body.priority,
        },
      })
    );
  })
);

supportRouter.get(
  '/tickets',
  asyncHandler(async (req, res) =>
    ok(
      res,
      await prisma.supportTicket.findMany({
        where: { requesterId: req.user!.id },
        orderBy: { createdAt: 'desc' },
        take: 100,
      })
    )
  )
);
