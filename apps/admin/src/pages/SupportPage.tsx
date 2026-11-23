import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Headphones, Phone } from 'lucide-react';
import { useState } from 'react';
import { EmptyState, ErrorState, LoadingState } from '../components/QueryState';
import { formatDateTime, formatRelativeTime } from '../lib/format';
import { humanize, ticketStatusLabel, urgencyTone } from '../lib/labels';
import { apiRequest, describeApiError } from '../services/api';

type TicketStatus = 'OPEN' | 'TRIAGED' | 'WAITING_ON_CUSTOMER' | 'RESOLVED' | 'CLOSED';

type Ticket = {
  id: string;
  subject: string;
  description: string;
  status: TicketStatus;
  priority: string;
  createdAt: string;
  updatedAt: string;
  requester: { id: string; name: string; phone: string; role: string };
  delivery: { id: string; trackingCode: string; status: string } | null;
};

type TicketList = { tickets: Ticket[]; openCount: number };

const VIEWS = [
  { key: 'open', label: 'Open' },
  { key: 'resolved', label: 'Resolved' },
  { key: 'all', label: 'All' },
] as const;

type View = (typeof VIEWS)[number]['key'];

/** The next steps that make sense from each status. */
const NEXT_STEPS: Record<TicketStatus, { status: TicketStatus; label: string }[]> = {
  OPEN: [
    { status: 'TRIAGED', label: 'Start working on it' },
    { status: 'RESOLVED', label: 'Mark resolved' },
  ],
  TRIAGED: [
    { status: 'WAITING_ON_CUSTOMER', label: 'Waiting on customer' },
    { status: 'RESOLVED', label: 'Mark resolved' },
  ],
  WAITING_ON_CUSTOMER: [
    { status: 'TRIAGED', label: 'Customer replied' },
    { status: 'RESOLVED', label: 'Mark resolved' },
  ],
  RESOLVED: [{ status: 'OPEN', label: 'Reopen' }],
  CLOSED: [{ status: 'OPEN', label: 'Reopen' }],
};

/**
 * Complaints and help requests customers, riders and drivers file from the
 * apps. Urgent and high-priority tickets come first, then the longest waiting.
 */
export function SupportPage() {
  const [view, setView] = useState<View>('open');
  const [notice, setNotice] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const queryClient = useQueryClient();

  const list = useQuery({
    queryKey: ['admin-support', view],
    queryFn: () => apiRequest<TicketList>(`/admin/support/tickets?view=${view}`),
    refetchInterval: 30_000,
  });

  const update = useMutation({
    mutationFn: ({ ticket, status }: { ticket: Ticket; status: TicketStatus }) =>
      apiRequest<Ticket>(`/admin/support/tickets/${ticket.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ status }),
      }),
    onSuccess: (_result, { ticket, status }) => {
      setNotice({
        tone: 'ok',
        text: `“${ticket.subject}” is now ${ticketStatusLabel(status).toLowerCase()}.`,
      });
      void queryClient.invalidateQueries({ queryKey: ['admin-support'] });
    },
    onError: (error) => setNotice({ tone: 'error', text: describeApiError(error) }),
  });

  function move(ticket: Ticket, status: TicketStatus) {
    if (status === 'RESOLVED') {
      const confirmed = window.confirm(
        `Mark “${ticket.subject}” as resolved?\n\nDo this once ${ticket.requester.name}'s problem is sorted. You can reopen it later.`
      );
      if (!confirmed) return;
    }
    update.mutate({ ticket, status });
  }

  const tickets = list.data?.tickets ?? [];

  return (
    <section className="page">
      <div className="page-heading">
        <div>
          <h1>Support</h1>
          <p>
            Complaints and help requests from customers, riders and drivers. Urgent tickets are
            listed first.
          </p>
        </div>
        {list.data ? (
          <span className={`status-chip${list.data.openCount ? ' chip-warning' : ''}`}>
            {list.data.openCount} open
          </span>
        ) : null}
      </div>

      <div className="tab-row" role="tablist" aria-label="Ticket status">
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

      {list.isLoading ? (
        <div className="panel">
          <LoadingState label="Loading tickets…" />
        </div>
      ) : list.isError ? (
        <div className="panel">
          <ErrorState error={list.error} onRetry={() => void list.refetch()} />
        </div>
      ) : tickets.length === 0 ? (
        <div className="panel">
          <EmptyState
            title={view === 'open' ? 'No open tickets' : 'No tickets here'}
            icon={<Headphones size={20} aria-hidden="true" />}
          >
            {view === 'open'
              ? 'Everything customers have reported is resolved. New tickets from the apps appear here.'
              : 'Tickets will be listed here once there are some.'}
          </EmptyState>
        </div>
      ) : (
        <ul className="ticket-list">
          {tickets.map((ticket) => {
            const busy = update.isPending && update.variables?.ticket.id === ticket.id;
            const tone = urgencyTone(ticket.priority);
            return (
              <li key={ticket.id} className="panel ticket">
                <div className="ticket-head">
                  <div>
                    <h2>{ticket.subject}</h2>
                    <p className="muted">
                      {ticket.requester.name} · {humanize(ticket.requester.role)} ·{' '}
                      <span title={formatDateTime(ticket.createdAt)}>
                        {formatRelativeTime(ticket.createdAt)}
                      </span>
                    </p>
                  </div>
                  <div className="ticket-chips">
                    <span className={`status-chip chip-${tone}`}>
                      {humanize(ticket.priority)} priority
                    </span>
                    <span className="status-chip chip-muted">
                      {ticketStatusLabel(ticket.status)}
                    </span>
                  </div>
                </div>
                <p className="ticket-body">{ticket.description}</p>
                <div className="ticket-foot">
                  <div className="ticket-meta">
                    {ticket.requester.phone && !ticket.requester.phone.startsWith('google:') ? (
                      <a href={`tel:${ticket.requester.phone}`} className="link-button">
                        <Phone size={14} aria-hidden="true" /> Call {ticket.requester.phone}
                      </a>
                    ) : null}
                    {ticket.delivery ? (
                      <span className="muted">
                        Delivery {ticket.delivery.trackingCode} · {humanize(ticket.delivery.status)}
                      </span>
                    ) : null}
                  </div>
                  <div className="row-actions">
                    {NEXT_STEPS[ticket.status].map((step) => (
                      <button
                        key={step.status}
                        type="button"
                        className={`small-button ${step.status === 'RESOLVED' ? 'primary-button' : 'secondary-button'}`}
                        disabled={busy}
                        onClick={() => move(ticket, step.status)}
                      >
                        {step.label}
                      </button>
                    ))}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
