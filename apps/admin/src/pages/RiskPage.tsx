import { useQuery } from '@tanstack/react-query';
import { ShieldAlert, ShieldCheck, Siren } from 'lucide-react';
import { EmptyState, ErrorState, LoadingState } from '../components/QueryState';
import { formatDateTime, formatRelativeTime } from '../lib/format';
import { humanize, urgencyTone } from '../lib/labels';
import { apiRequest } from '../services/api';

type Signal = {
  id: string;
  type: string;
  severity: string;
  details: Record<string, unknown> | null;
  createdAt: string;
  delivery: { id: string; trackingCode: string; status: string } | null;
  riderProfile: { id: string; user: { name: string; phone: string } } | null;
};

type Incident = {
  id: string;
  status: string;
  details: string | null;
  latitude: string | null;
  longitude: string | null;
  createdAt: string;
  resolvedAt: string | null;
  delivery: { id: string; trackingCode: string } | null;
};

type RiskData = { signals: Signal[]; incidents: Incident[]; windowDays: number };

/** The readable part of a signal's details, if it carries a message. */
function signalSummary(signal: Signal): string | null {
  const details = signal.details ?? {};
  for (const key of ['message', 'reason', 'summary']) {
    const value = details[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return null;
}

/**
 * Safety: emergency reports from riders and customers, and the automatic
 * route checks that flag a rider far off course or moving impossibly fast.
 */
export function RiskPage() {
  const risk = useQuery({
    queryKey: ['admin-risk'],
    queryFn: () => apiRequest<RiskData>('/admin/risk'),
    refetchInterval: 30_000,
  });

  const openIncidents = risk.data?.incidents.filter((incident) => incident.status === 'OPEN') ?? [];

  return (
    <section className="page">
      <div className="page-heading">
        <div>
          <h1>Safety</h1>
          <p>
            Emergency reports and automatic route alerts. Open emergencies need a call to the person
            who raised them.
          </p>
        </div>
        {risk.data ? (
          <span className={`status-chip${openIncidents.length ? ' chip-danger' : ''}`}>
            {openIncidents.length
              ? `${openIncidents.length} open emergency`
              : 'No open emergencies'}
          </span>
        ) : null}
      </div>

      {risk.isLoading ? (
        <div className="panel">
          <LoadingState label="Loading safety reports…" />
        </div>
      ) : risk.isError ? (
        <div className="panel">
          <ErrorState error={risk.error} onRetry={() => void risk.refetch()} />
        </div>
      ) : (
        <div className="panel-grid two-column">
          <div className="panel">
            <div className="panel-header">
              <h2>Emergency reports</h2>
              <Siren size={18} aria-hidden="true" />
            </div>
            {risk.data!.incidents.length === 0 ? (
              <EmptyState
                title="No emergency reports"
                icon={<ShieldCheck size={20} aria-hidden="true" />}
              >
                Reports raised with the emergency button in the apps appear here at once.
              </EmptyState>
            ) : (
              <ul className="dense-list alert-list">
                {risk.data!.incidents.map((incident) => (
                  <li key={incident.id}>
                    <strong>
                      {incident.delivery
                        ? `Delivery ${incident.delivery.trackingCode}`
                        : 'Emergency report'}
                      <span className="table-subtext muted">
                        {incident.details ?? 'No details given'} ·{' '}
                        <span title={formatDateTime(incident.createdAt)}>
                          {formatRelativeTime(incident.createdAt)}
                        </span>
                      </span>
                    </strong>
                    <span
                      className={`status-chip${incident.status === 'OPEN' ? ' chip-danger' : ' chip-muted'}`}
                    >
                      {humanize(incident.status)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="panel">
            <div className="panel-header">
              <h2>Route alerts · last {risk.data!.windowDays} days</h2>
              <ShieldAlert size={18} aria-hidden="true" />
            </div>
            {risk.data!.signals.length === 0 ? (
              <EmptyState
                title="No route alerts"
                icon={<ShieldCheck size={20} aria-hidden="true" />}
              >
                Riders who leave the expected route or report impossible speeds are flagged here.
              </EmptyState>
            ) : (
              <ul className="dense-list alert-list">
                {risk.data!.signals.map((signal) => (
                  <li key={signal.id}>
                    <strong>
                      {humanize(signal.type)}
                      <span className="table-subtext muted">
                        {[
                          signal.riderProfile?.user.name,
                          signal.delivery ? `delivery ${signal.delivery.trackingCode}` : null,
                          signalSummary(signal),
                          formatRelativeTime(signal.createdAt),
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </span>
                    </strong>
                    <span className={`status-chip chip-${urgencyTone(signal.severity)}`}>
                      {humanize(signal.severity)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
