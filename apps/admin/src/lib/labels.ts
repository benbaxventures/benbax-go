/**
 * Plain-language names for the codes the API sends. Operators should read
 * "Waiting on customer", not WAITING_ON_CUSTOMER.
 */

const STAFF_ROLE_LABELS: Record<string, string> = {
  ADMIN: 'Administrator',
  OPERATIONS: 'Operations',
  SUPPORT: 'Customer support',
};

/** The hat this person wears in the dashboard (staffRole wins over role). */
export function staffRoleLabel(user: { role: string; staffRole?: string | null }): string {
  return STAFF_ROLE_LABELS[user.staffRole ?? ''] ?? STAFF_ROLE_LABELS[user.role] ?? 'Staff';
}

/** Turns an API code into a sentence-case label: IN_TRANSIT → "In transit". */
export function humanize(code: string | null | undefined): string {
  if (!code) return '—';
  const words = code.replaceAll('_', ' ').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const TICKET_STATUS_LABELS: Record<string, string> = {
  OPEN: 'New',
  TRIAGED: 'In progress',
  WAITING_ON_CUSTOMER: 'Waiting on customer',
  RESOLVED: 'Resolved',
  CLOSED: 'Closed',
};

export function ticketStatusLabel(status: string): string {
  return TICKET_STATUS_LABELS[status] ?? humanize(status);
}

const PAYOUT_STATUS_LABELS: Record<string, string> = {
  PENDING: 'Waiting for review',
  PROCESSING: 'Sending',
  PAID: 'Paid',
  FAILED: 'Rejected · refunded',
  CANCELLED: 'Cancelled',
};

export function payoutStatusLabel(status: string): string {
  return PAYOUT_STATUS_LABELS[status] ?? humanize(status);
}

/** Chip tone for a priority or severity: urgent things are red, routine is quiet. */
export function urgencyTone(level: string | null | undefined): 'danger' | 'warning' | 'muted' {
  const value = (level ?? '').toUpperCase();
  if (value === 'URGENT' || value === 'CRITICAL' || value === 'HIGH') return 'danger';
  if (value === 'MEDIUM' || value === 'NORMAL') return 'warning';
  return 'muted';
}

export function formatCedis(amount: number | string | null | undefined): string {
  const value = Number(amount ?? 0);
  return `GHS ${Number.isFinite(value) ? value.toFixed(2) : '0.00'}`;
}
