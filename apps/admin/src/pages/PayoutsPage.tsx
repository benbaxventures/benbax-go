import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Banknote, CheckCircle2, Undo2 } from 'lucide-react';
import { useState } from 'react';
import { EmptyState, ErrorState, LoadingState } from '../components/QueryState';
import { formatDateTime, formatRelativeTime } from '../lib/format';
import { formatCedis, humanize, payoutStatusLabel } from '../lib/labels';
import { apiRequest, describeApiError } from '../services/api';
import { useAdminSession } from '../state/adminSession';

type Payout = {
  id: string;
  amount: string;
  currency: string;
  status: 'PENDING' | 'PROCESSING' | 'PAID' | 'FAILED' | 'CANCELLED';
  method: string;
  destination: string;
  accountName: string | null;
  failureReason: string | null;
  processedAt: string | null;
  createdAt: string;
  user: { id: string; name: string; phone: string; role: string };
};

const VIEWS = [
  { key: 'open', label: 'Waiting for review', status: undefined },
  { key: 'PAID', label: 'Paid', status: 'PAID' },
  { key: 'FAILED', label: 'Rejected', status: 'FAILED' },
] as const;

type ViewKey = (typeof VIEWS)[number]['key'];

/** Only admins and operations staff may release or refuse money (the API agrees). */
function canDecide(user: { role: string; staffRole?: string | null } | null) {
  const roles = [user?.role, user?.staffRole];
  return roles.includes('ADMIN') || roles.includes('OPERATIONS');
}

/**
 * Driver withdrawals. A driver's request moves the money out of their wallet
 * at once and waits here; staff pay it by mobile money and mark it paid, or
 * reject it, which puts the money back in the driver's wallet.
 */
export function PayoutsPage() {
  const [view, setView] = useState<ViewKey>('open');
  const [notice, setNotice] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const user = useAdminSession((state) => state.user);
  const decides = canDecide(user);
  const queryClient = useQueryClient();
  const status = VIEWS.find((item) => item.key === view)?.status;

  const payouts = useQuery({
    queryKey: ['admin-payouts', view],
    queryFn: () => apiRequest<Payout[]>(`/admin/payouts${status ? `?status=${status}` : ''}`),
    refetchInterval: 30_000,
  });

  const decide = useMutation({
    mutationFn: ({
      payout,
      action,
      reason,
    }: {
      payout: Payout;
      action: 'paid' | 'failed';
      reason?: string;
    }) =>
      apiRequest<Payout>(`/admin/payouts/${payout.id}/mark-${action}`, {
        method: 'POST',
        body: JSON.stringify(reason ? { reason } : {}),
      }),
    onSuccess: (_result, { payout, action }) => {
      setNotice({
        tone: 'ok',
        text:
          action === 'paid'
            ? `Marked ${formatCedis(payout.amount)} to ${payout.user.name} as paid.`
            : `Rejected ${formatCedis(payout.amount)} for ${payout.user.name}. The money is back in their Benbax wallet.`,
      });
      void queryClient.invalidateQueries({ queryKey: ['admin-payouts'] });
    },
    onError: (error) => setNotice({ tone: 'error', text: describeApiError(error) }),
  });

  function markPaid(payout: Payout) {
    const confirmed = window.confirm(
      `Mark ${formatCedis(payout.amount)} to ${payout.user.name} (${payout.destination}) as paid?\n\n` +
        'Only do this after the mobile money transfer has gone through. This cannot be undone.'
    );
    if (confirmed) decide.mutate({ payout, action: 'paid' });
  }

  function reject(payout: Payout) {
    const reason = window.prompt(
      `Reject ${formatCedis(payout.amount)} for ${payout.user.name}?\n\n` +
        'The amount goes back to their Benbax wallet. Give a short reason they will see:',
      'Mobile money number could not receive the transfer'
    );
    if (reason === null) return;
    decide.mutate({ payout, action: 'failed', reason: reason.trim() || 'Rejected by admin' });
  }

  const rows = payouts.data ?? [];
  const waitingTotal = rows.reduce((sum, payout) => sum + Number(payout.amount), 0);

  return (
    <section className="page">
      <div className="page-heading">
        <div>
          <h1>Payouts</h1>
          <p>
            Driver withdrawals to mobile money. Pay each request, then mark it paid here, or reject
            it to return the money to the driver&apos;s wallet.
          </p>
        </div>
      </div>

      <div className="tab-row" role="tablist" aria-label="Payout status">
        {VIEWS.map((item) => (
          <button
            key={item.key}
            type="button"
            role="tab"
            aria-selected={view === item.key}
            className={`tab-button${view === item.key ? ' tab-active' : ''}`}
            onClick={() => {
              setView(item.key);
              setNotice(null);
            }}
          >
            {item.label}
          </button>
        ))}
      </div>

      {notice ? (
        <p className={notice.tone === 'ok' ? 'form-notice' : 'form-error'} role="status">
          {notice.text}
        </p>
      ) : null}

      {!decides && view === 'open' ? (
        <p className="muted">
          You can see payouts, but only administrators and operations staff can pay or reject them.
        </p>
      ) : null}

      <div className="table-panel">
        {payouts.isLoading ? (
          <LoadingState label="Loading payouts…" />
        ) : payouts.isError ? (
          <ErrorState error={payouts.error} onRetry={() => void payouts.refetch()} />
        ) : rows.length === 0 ? (
          <EmptyState
            title={view === 'open' ? 'No withdrawals waiting' : 'Nothing here yet'}
            icon={<Banknote size={20} aria-hidden="true" />}
          >
            {view === 'open'
              ? 'When a driver withdraws from their wallet, the request appears here for payment.'
              : 'Payouts you decide on will be listed here.'}
          </EmptyState>
        ) : (
          <>
            {view === 'open' ? (
              <p className="table-heading muted">
                {rows.length} {rows.length === 1 ? 'request' : 'requests'} ·{' '}
                <strong className="numeric">{formatCedis(waitingTotal)}</strong> to pay
              </p>
            ) : null}
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Driver</th>
                    <th scope="col">Amount</th>
                    <th scope="col">Send to</th>
                    <th scope="col">Requested</th>
                    <th scope="col">Status</th>
                    {view === 'open' && decides ? <th scope="col">Action</th> : null}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((payout) => {
                    const busy = decide.isPending && decide.variables?.payout.id === payout.id;
                    return (
                      <tr key={payout.id}>
                        <td>
                          <strong>{payout.user.name}</strong>
                          <span className="table-subtext muted">{humanize(payout.user.role)}</span>
                        </td>
                        <td className="numeric">
                          <strong>{formatCedis(payout.amount)}</strong>
                        </td>
                        <td>
                          {payout.destination}
                          <span className="table-subtext muted">
                            {payout.method === 'MTN_MOMO'
                              ? 'Mobile money'
                              : humanize(payout.method)}
                            {payout.accountName ? ` · ${payout.accountName}` : ''}
                          </span>
                        </td>
                        <td>
                          <span title={formatDateTime(payout.createdAt)}>
                            {formatRelativeTime(payout.createdAt)}
                          </span>
                        </td>
                        <td>
                          <span
                            className={`status-chip${payout.status === 'FAILED' ? ' chip-danger' : payout.status === 'PAID' ? '' : ' chip-warning'}`}
                          >
                            {payoutStatusLabel(payout.status)}
                          </span>
                          {payout.failureReason ? (
                            <span className="table-subtext muted">{payout.failureReason}</span>
                          ) : null}
                        </td>
                        {view === 'open' && decides ? (
                          <td>
                            <div className="row-actions">
                              <button
                                type="button"
                                className="primary-button small-button"
                                disabled={busy}
                                onClick={() => markPaid(payout)}
                              >
                                <CheckCircle2 size={14} aria-hidden="true" />
                                Mark as paid
                              </button>
                              <button
                                type="button"
                                className="danger-button small-button"
                                disabled={busy}
                                onClick={() => reject(payout)}
                              >
                                <Undo2 size={14} aria-hidden="true" />
                                Reject and refund
                              </button>
                            </div>
                          </td>
                        ) : null}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>
    </section>
  );
}
