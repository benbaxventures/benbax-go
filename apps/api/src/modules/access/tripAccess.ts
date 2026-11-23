import { AssignmentStatus } from '@prisma/client';
import { prisma } from '../../config/prisma';
import { isStaff, type AuthUser } from '../../middleware/auth';

/**
 * Who may watch a trip: its live position, its GPS trail, its realtime room.
 *
 * The customer who booked it, the rider or driver it was offered to or is
 * being done by, and staff. Before this, any signed-in account could fetch
 * any trip's full GPS trail by id, or join its live room and follow the
 * driver — and the passenger — in real time.
 *
 * A partner who declined or let an offer expire loses access: they have no
 * reason to keep following someone else's trip.
 */
const ACTIVE_ASSIGNMENT: AssignmentStatus[] = [
  AssignmentStatus.OFFERED,
  AssignmentStatus.ACCEPTED,
  AssignmentStatus.COMPLETED,
];

type Viewer = Pick<AuthUser, 'id' | 'role' | 'staffRole'>;

/** Ids are cuids; anything else is not worth a database round trip. */
function plausibleId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && id.length <= 64;
}

export async function canWatchDelivery(viewer: Viewer, deliveryId: unknown): Promise<boolean> {
  if (!plausibleId(deliveryId)) return false;
  if (isStaff(viewer)) return true;
  const match = await prisma.delivery.findFirst({
    where: {
      id: deliveryId,
      OR: [
        { customerId: viewer.id },
        {
          assignments: {
            some: { riderProfile: { userId: viewer.id }, status: { in: ACTIVE_ASSIGNMENT } },
          },
        },
      ],
    },
    select: { id: true },
  });
  return match !== null;
}

export async function canWatchRide(viewer: Viewer, tripId: unknown): Promise<boolean> {
  if (!plausibleId(tripId)) return false;
  if (isStaff(viewer)) return true;
  const match = await prisma.rideTrip.findFirst({
    where: {
      id: tripId,
      OR: [
        { passengerId: viewer.id },
        {
          assignments: {
            some: { driverProfile: { userId: viewer.id }, status: { in: ACTIVE_ASSIGNMENT } },
          },
        },
      ],
    },
    select: { id: true },
  });
  return match !== null;
}
