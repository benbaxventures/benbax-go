import { PayoutStatus, Prisma, UserRole } from '@prisma/client';
import { Router } from 'express';
import { prisma } from '../../config/prisma';
import { requireAuth, requireRoles } from '../../middleware/auth';
import { asyncHandler } from '../../utils/asyncHandler';
import { badRequest, notFound } from '../../utils/http';
import { ok } from '../../utils/response';
import { PUBLIC_USER_SELECT } from '../../utils/safeFields';
import { WalletTxType } from '../payments/settlement';
import { careRouter } from './care.routes';
import { documentsRouter } from './documents.routes';
import { monitoringRouter } from './monitoring.routes';
import { operationsRouter } from './operations.routes';
import { pricingRouter } from './pricing.routes';

export const adminRouter = Router();

/** Payouts staff can still decide on. */
const OPEN_PAYOUT_STATUSES: PayoutStatus[] = [PayoutStatus.PENDING, PayoutStatus.PROCESSING];

/** Who released or refused a driver's money, kept in the audit log. */
async function recordPayoutDecision(actorId: string, payoutId: string, action: string) {
  try {
    await prisma.auditLog.create({
      data: { actorId, action, entity: 'Payout', entityId: payoutId },
    });
  } catch (error) {
    console.error('[admin] failed to audit payout decision', { payoutId, action, error });
  }
}

adminRouter.use(requireAuth, requireRoles(UserRole.ADMIN, UserRole.OPERATIONS, UserRole.SUPPORT));
adminRouter.use(monitoringRouter);
adminRouter.use(documentsRouter);
adminRouter.use(operationsRouter);
adminRouter.use(pricingRouter);
adminRouter.use(careRouter);

adminRouter.get(
  '/dashboard',
  asyncHandler(async (_req, res) => {
    const [users, riders, activeDeliveries, revenue] = await Promise.all([
      prisma.user.count(),
      prisma.riderProfile.count(),
      prisma.delivery.count({
        where: {
          status: { in: ['REQUESTED', 'ASSIGNING', 'ASSIGNED', 'PICKING_UP', 'IN_TRANSIT'] },
        },
      }),
      prisma.payment.aggregate({
        where: { status: 'PAID' },
        _sum: { amount: true },
      }),
    ]);

    return ok(res, {
      users,
      riders,
      activeDeliveries,
      revenueGhs: revenue._sum.amount ?? 0,
    });
  })
);

adminRouter.get(
  '/deliveries/live',
  asyncHandler(async (_req, res) => {
    const deliveries = await prisma.delivery.findMany({
      where: { status: { in: ['REQUESTED', 'ASSIGNING', 'ASSIGNED', 'PICKING_UP', 'IN_TRANSIT'] } },
      orderBy: { createdAt: 'desc' },
      take: 100,
      include: {
        assignments: {
          include: {
            riderProfile: { include: { user: { select: PUBLIC_USER_SELECT }, vehicle: true } },
          },
          orderBy: { offeredAt: 'desc' },
          take: 1,
        },
        trackingPoints: {
          orderBy: { capturedAt: 'desc' },
          take: 1,
        },
        suspiciousEvents: {
          orderBy: { createdAt: 'desc' },
          take: 5,
        },
        payment: true,
      },
    });
    return ok(res, deliveries);
  })
);

adminRouter.get(
  '/payouts',
  asyncHandler(async (req, res) => {
    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    const where =
      status && status in PayoutStatus
        ? { status: status as PayoutStatus }
        : { status: { in: [PayoutStatus.PENDING, PayoutStatus.PROCESSING] } };

    const payouts = await prisma.payout.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 200,
      include: { user: { select: { id: true, name: true, phone: true, role: true } } },
    });
    return ok(res, payouts);
  })
);

adminRouter.post(
  '/payouts/:id/mark-paid',
  requireRoles(UserRole.ADMIN, UserRole.OPERATIONS),
  asyncHandler(async (req, res) => {
    const id = req.params.id;
    if (!id) throw badRequest('Payout id is required');

    // One atomic move from open to paid: a payout that was failed (and
    // refunded) a moment ago by another staff member stays failed.
    const moved = await prisma.payout.updateMany({
      where: { id, status: { in: OPEN_PAYOUT_STATUSES } },
      data: { status: PayoutStatus.PAID, processedAt: new Date() },
    });

    const payout = await prisma.payout.findUnique({ where: { id } });
    if (!payout) throw notFound('Payout not found');
    if (moved.count === 0 && payout.status !== PayoutStatus.PAID) {
      throw badRequest('This payout was already marked failed or cancelled, so it cannot be paid.');
    }
    if (moved.count > 0) await recordPayoutDecision(req.user!.id, payout.id, 'PAYOUT_MARKED_PAID');
    return ok(res, payout);
  })
);

adminRouter.post(
  '/payouts/:id/mark-failed',
  requireRoles(UserRole.ADMIN, UserRole.OPERATIONS),
  asyncHandler(async (req, res) => {
    const id = req.params.id;
    if (!id) throw badRequest('Payout id is required');
    const reason =
      typeof req.body?.reason === 'string' && req.body.reason.trim()
        ? req.body.reason.trim().slice(0, 300)
        : 'Rejected by admin';

    const payout = await prisma.payout.findUnique({ where: { id } });
    if (!payout) throw notFound('Payout not found');
    if (payout.status === PayoutStatus.PAID) throw badRequest('Cannot fail an already-paid payout');
    if (payout.status === PayoutStatus.FAILED || payout.status === PayoutStatus.CANCELLED) {
      return ok(res, payout);
    }

    // Refund the reserved amount back to the user's wallet — once. The status
    // move is the claim: two clicks (or two staff members) used to both pass
    // the check above and both refund, crediting the driver twice.
    const updated = await prisma.$transaction(async (tx) => {
      const claimed = await tx.payout.updateMany({
        where: { id, status: { in: OPEN_PAYOUT_STATUSES } },
        data: { status: PayoutStatus.FAILED, failureReason: reason },
      });
      if (claimed.count === 0) return tx.payout.findUniqueOrThrow({ where: { id } });

      const wallet = await tx.wallet.findUnique({ where: { userId: payout.userId } });
      if (wallet) {
        await tx.wallet.update({
          where: { id: wallet.id },
          data: { balance: { increment: new Prisma.Decimal(payout.amount) } },
        });
        await tx.walletTransaction.create({
          data: {
            walletId: wallet.id,
            type: WalletTxType.WITHDRAWAL_REVERSAL,
            amount: new Prisma.Decimal(payout.amount),
            reference: `PAYOUT-${payout.id}-REVERSAL`,
            metadata: { payoutId: payout.id },
          },
        });
      }
      await tx.auditLog.create({
        data: {
          actorId: req.user!.id,
          action: 'PAYOUT_MARKED_FAILED',
          entity: 'Payout',
          entityId: id,
          metadata: { reason, amount: payout.amount.toString(), refunded: Boolean(wallet) },
        },
      });
      return tx.payout.findUniqueOrThrow({ where: { id } });
    });

    if (updated.status !== PayoutStatus.FAILED) {
      throw badRequest('This payout was already marked paid, so it cannot be failed.');
    }
    return ok(res, updated);
  })
);
