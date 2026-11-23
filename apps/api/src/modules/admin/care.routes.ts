import { SupportStatus } from '@prisma/client';
import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../config/prisma';
import { validate } from '../../middleware/validate';
import { asyncHandler } from '../../utils/asyncHandler';
import { notFound } from '../../utils/http';
import { ok } from '../../utils/response';

/**
 * Customer care and safety queues for the dashboard. Mounted under the admin
 * router, which already limits it to staff (admin, operations, support).
 *
 * Customers could always file support tickets from the apps, but nothing in
 * the dashboard listed them, so complaints went unseen.
 */
export const careRouter = Router();

const OPEN_STATUSES: SupportStatus[] = [
  SupportStatus.OPEN,
  SupportStatus.TRIAGED,
  SupportStatus.WAITING_ON_CUSTOMER,
];

const PRIORITY_RANK: Record<string, number> = { URGENT: 0, HIGH: 1, NORMAL: 2, LOW: 3 };

const ticketListSchema = z.object({
  query: z.object({
    view: z.enum(['open', 'resolved', 'all']).default('open'),
  }),
});

// GET /admin/support/tickets?view=open|resolved|all — urgent first, then oldest.
careRouter.get(
  '/support/tickets',
  validate(ticketListSchema),
  asyncHandler(async (req, res) => {
    const view = (req.query.view as 'open' | 'resolved' | 'all') ?? 'open';
    const where =
      view === 'open'
        ? { status: { in: OPEN_STATUSES } }
        : view === 'resolved'
          ? { status: { in: [SupportStatus.RESOLVED, SupportStatus.CLOSED] } }
          : {};

    const [tickets, openCount] = await Promise.all([
      prisma.supportTicket.findMany({
        where,
        orderBy: { createdAt: view === 'open' ? 'asc' : 'desc' },
        take: 200,
        select: {
          id: true,
          subject: true,
          description: true,
          status: true,
          priority: true,
          createdAt: true,
          updatedAt: true,
          requester: { select: { id: true, name: true, phone: true, role: true } },
          delivery: { select: { id: true, trackingCode: true, status: true } },
        },
      }),
      prisma.supportTicket.count({ where: { status: { in: OPEN_STATUSES } } }),
    ]);

    const sorted =
      view === 'open'
        ? [...tickets].sort(
            (a, b) => (PRIORITY_RANK[a.priority] ?? 9) - (PRIORITY_RANK[b.priority] ?? 9)
          )
        : tickets;

    return ok(res, { tickets: sorted, openCount });
  })
);

const ticketUpdateSchema = z.object({
  params: z.object({ id: z.string().min(1).max(64) }),
  body: z.object({ status: z.nativeEnum(SupportStatus) }),
});

// PATCH /admin/support/tickets/:id — move a ticket through the queue.
careRouter.patch(
  '/support/tickets/:id',
  validate(ticketUpdateSchema),
  asyncHandler(async (req, res) => {
    const id = req.params.id!;
    const status = req.body.status as SupportStatus;
    const existing = await prisma.supportTicket.findUnique({
      where: { id },
      select: { id: true, status: true },
    });
    if (!existing) throw notFound('Ticket not found');

    const ticket = await prisma.supportTicket.update({ where: { id }, data: { status } });
    if (existing.status !== status) {
      await prisma.auditLog
        .create({
          data: {
            actorId: req.user!.id,
            action: 'SUPPORT_TICKET_UPDATED',
            entity: 'SupportTicket',
            entityId: id,
            metadata: { from: existing.status, to: status },
          },
        })
        .catch((error) => console.error('[admin] failed to audit ticket update', error));
    }
    return ok(res, ticket);
  })
);

// GET /admin/risk — route-safety alerts and emergency reports, newest first.
careRouter.get(
  '/risk',
  asyncHandler(async (_req, res) => {
    const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const [signals, incidents] = await Promise.all([
      prisma.suspiciousActivity.findMany({
        where: { createdAt: { gte: since } },
        orderBy: { createdAt: 'desc' },
        take: 100,
        select: {
          id: true,
          type: true,
          severity: true,
          details: true,
          createdAt: true,
          delivery: { select: { id: true, trackingCode: true, status: true } },
          riderProfile: { select: { id: true, user: { select: { name: true, phone: true } } } },
        },
      }),
      prisma.emergencyIncident.findMany({
        orderBy: { createdAt: 'desc' },
        take: 50,
        select: {
          id: true,
          status: true,
          details: true,
          latitude: true,
          longitude: true,
          createdAt: true,
          resolvedAt: true,
          delivery: { select: { id: true, trackingCode: true } },
        },
      }),
    ]);
    return ok(res, { signals, incidents, windowDays: 30 });
  })
);
