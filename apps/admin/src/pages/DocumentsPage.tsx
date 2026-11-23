import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { EmptyState, ErrorState, LoadingState } from '../components/QueryState';
import { formatDateTime } from '../lib/format';
import { humanize } from '../lib/labels';
import { safeExternalUrl } from '../lib/safeUrl';
import { apiRequest, describeApiError } from '../services/api';

const KYC_STATUS_FILTERS = ['ALL', 'SUBMITTED', 'VERIFIED', 'REJECTED'] as const;

const KYC_STATUS_LABELS: Record<string, string> = {
  ALL: 'All',
  SUBMITTED: 'Waiting for review',
  VERIFIED: 'Approved',
  REJECTED: 'Rejected',
};

const DOC_TYPE_LABELS: Record<string, string> = {
  SELFIE: 'Selfie / Portrait',
  GHANA_CARD: 'Ghana Card',
  PASSPORT_PHOTO: 'Passport photo',
  DRIVER_LICENSE: "Driver's licence",
  DRIVERS_LICENSE: "Driver's licence",
  VEHICLE_PHOTO: 'Vehicle photo',
};

type KycDoc = {
  id: string;
  kind: 'RIDER' | 'DRIVER';
  type: string;
  fileUrl: string;
  status: string;
  createdAt: string;
  reviewedAt: string | null;
  profileKycStatus: string;
  user: { id: string; name: string; phone: string; email: string | null };
};

type MediaResponse = {
  proofs: Array<{
    id: string;
    trackingCode: string;
    deliveryStatus: string;
    customer: { name: string; phone: string };
    photoUrl: string | null;
    signatureUrl: string | null;
    recipientName: string | null;
    verifiedAt: string | null;
    createdAt: string;
  }>;
  voiceNotes: Array<{
    id: string;
    trackingCode: string;
    deliveryStatus: string;
    customer: { name: string; phone: string };
    stage: 'PICKUP' | 'DROPOFF';
    url: string;
    createdAt: string;
  }>;
};

export function DocumentsPage() {
  const [tab, setTab] = useState<'kyc' | 'media'>('kyc');

  return (
    <section className="page">
      <div className="page-heading">
        <div>
          <h1>Documents</h1>
          <p>
            Every file uploaded from the driver, rider, and customer apps — KYC documents, delivery
            proof photos, signatures, and voice notes.
          </p>
        </div>
      </div>

      <div className="tab-row" role="tablist" aria-label="Document type">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'kyc'}
          className={`tab-button${tab === 'kyc' ? ' tab-active' : ''}`}
          onClick={() => setTab('kyc')}
        >
          KYC documents
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'media'}
          className={`tab-button${tab === 'media' ? ' tab-active' : ''}`}
          onClick={() => setTab('media')}
        >
          Delivery proofs &amp; voice notes
        </button>
      </div>

      {tab === 'kyc' ? <KycDocumentsTab /> : <MediaTab />}
    </section>
  );
}

function docLabel(type: string) {
  return DOC_TYPE_LABELS[type] ?? humanize(type);
}

function KycDocumentsTab() {
  const [statusFilter, setStatusFilter] =
    useState<(typeof KYC_STATUS_FILTERS)[number]>('SUBMITTED');
  const queryClient = useQueryClient();

  const query = statusFilter === 'ALL' ? '' : `?status=${statusFilter}`;
  const [notice, setNotice] = useState<string | null>(null);
  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['admin-kyc-docs', statusFilter],
    queryFn: () => apiRequest<KycDoc[]>(`/admin/documents/kyc${query}`),
  });

  const review = useMutation({
    mutationFn: ({ doc, decision }: { doc: KycDoc; decision: 'VERIFIED' | 'REJECTED' }) =>
      apiRequest(`/admin/documents/kyc/${doc.kind}/${doc.id}/review`, {
        method: 'POST',
        body: JSON.stringify({ decision }),
      }),
    onSuccess: (_result, { doc, decision }) => {
      setNotice(
        decision === 'VERIFIED'
          ? `Approved ${doc.user.name}'s ${docLabel(doc.type)}.`
          : `Rejected ${doc.user.name}'s ${docLabel(doc.type)}. They will need to upload it again.`
      );
      void queryClient.invalidateQueries({ queryKey: ['admin-kyc-docs'] });
      void queryClient.invalidateQueries({ queryKey: ['admin-supply'] });
    },
  });

  const docs = data ?? [];

  function decide(doc: KycDoc, decision: 'VERIFIED' | 'REJECTED') {
    const label = docLabel(doc.type);
    const confirmed = window.confirm(
      decision === 'VERIFIED'
        ? `Approve ${doc.user.name}'s ${label}?

Once every document is approved, they can start taking jobs.`
        : `Reject ${doc.user.name}'s ${label}?

They will be asked to upload it again before they can work.`
    );
    if (confirmed) {
      setNotice(null);
      review.mutate({ doc, decision });
    }
  }

  return (
    <>
      <div className="filters-row">
        {KYC_STATUS_FILTERS.map((option) => (
          <button
            key={option}
            type="button"
            className={`tab-button${statusFilter === option ? ' tab-active' : ''}`}
            onClick={() => setStatusFilter(option)}
          >
            {KYC_STATUS_LABELS[option]}
          </button>
        ))}
      </div>

      {review.isError ? (
        <p className="form-error" role="alert">
          The review was not saved. {describeApiError(review.error)}
        </p>
      ) : notice ? (
        <p className="form-notice" role="status">
          {notice}
        </p>
      ) : null}

      {isLoading ? (
        <LoadingState label="Loading documents…" />
      ) : isError ? (
        <ErrorState error={error} onRetry={() => void refetch()} />
      ) : docs.length ? (
        <div className="doc-grid">
          {docs.map((doc) => (
            <article key={`${doc.kind}-${doc.id}`} className="doc-card">
              {safeExternalUrl(doc.fileUrl) ? (
                <a href={safeExternalUrl(doc.fileUrl)!} target="_blank" rel="noopener noreferrer">
                  <img
                    className="doc-thumb"
                    src={safeExternalUrl(doc.fileUrl)!}
                    alt={`${docLabel(doc.type)} uploaded by ${doc.user.name}`}
                    loading="lazy"
                  />
                </a>
              ) : (
                <div className="doc-thumb" role="img" aria-label="File link not available" />
              )}
              <div className="doc-body">
                <div className="timeline-row">
                  <strong>{docLabel(doc.type)}</strong>
                  <span
                    className={`status-chip${doc.status === 'REJECTED' ? ' chip-danger' : doc.status === 'SUBMITTED' ? ' chip-muted' : ''}`}
                  >
                    {KYC_STATUS_LABELS[doc.status] ?? humanize(doc.status)}
                  </span>
                </div>
                <span className="muted">
                  {doc.user.name} · {doc.user.phone} · {doc.kind === 'DRIVER' ? 'Driver' : 'Rider'}
                </span>
                <span className="muted">Uploaded {formatDateTime(doc.createdAt)}</span>
                {doc.status === 'SUBMITTED' ? (
                  <div className="doc-actions">
                    <button
                      type="button"
                      className="primary-button"
                      disabled={review.isPending}
                      onClick={() => decide(doc, 'VERIFIED')}
                    >
                      Approve
                    </button>
                    <button
                      type="button"
                      className="secondary-button danger-text"
                      disabled={review.isPending}
                      onClick={() => decide(doc, 'REJECTED')}
                    >
                      Reject
                    </button>
                  </div>
                ) : doc.reviewedAt ? (
                  <span className="muted">Reviewed {formatDateTime(doc.reviewedAt)}</span>
                ) : null}
              </div>
            </article>
          ))}
        </div>
      ) : (
        <EmptyState
          title={statusFilter === 'SUBMITTED' ? 'Nothing waiting for review' : 'No documents here'}
        >
          {statusFilter === 'SUBMITTED'
            ? 'Documents riders and drivers upload during sign-up appear here for approval.'
            : 'Try another filter.'}
        </EmptyState>
      )}
    </>
  );
}

function MediaTab() {
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ['admin-media-docs'],
    queryFn: () => apiRequest<MediaResponse>('/admin/documents/media'),
  });

  if (isLoading) return <p className="muted">Loading media...</p>;
  if (isError) return <p className="muted">Failed to load media: {(error as Error).message}</p>;

  const proofs = data?.proofs ?? [];
  const voiceNotes = data?.voiceNotes ?? [];

  return (
    <>
      <div className="panel">
        <h2>Delivery proofs</h2>
        {proofs.length ? (
          <div className="doc-grid">
            {proofs.map((proof) => (
              <article key={proof.id} className="doc-card">
                {safeExternalUrl(proof.photoUrl) ? (
                  <a
                    href={safeExternalUrl(proof.photoUrl)!}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    <img
                      className="doc-thumb"
                      src={safeExternalUrl(proof.photoUrl)!}
                      alt={`Proof photo for ${proof.trackingCode}`}
                      loading="lazy"
                    />
                  </a>
                ) : null}
                <div className="doc-body">
                  <strong>{proof.trackingCode}</strong>
                  <span className="muted">
                    {proof.customer.name} · {humanize(proof.deliveryStatus)}
                  </span>
                  {proof.recipientName ? (
                    <span className="muted">Received by {proof.recipientName}</span>
                  ) : null}
                  {safeExternalUrl(proof.signatureUrl) ? (
                    <a
                      href={safeExternalUrl(proof.signatureUrl)!}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      View signature
                    </a>
                  ) : null}
                  <span className="muted">{formatDateTime(proof.createdAt)}</span>
                </div>
              </article>
            ))}
          </div>
        ) : (
          <p className="muted">No delivery proofs uploaded yet.</p>
        )}
      </div>

      <div className="panel">
        <h2>Customer voice notes</h2>
        {voiceNotes.length ? (
          <ul className="timeline">
            {voiceNotes.map((note) => (
              <li key={note.id}>
                <div className="timeline-row">
                  <strong>
                    {note.trackingCode} · {note.stage === 'PICKUP' ? 'Pickup' : 'Drop-off'}
                  </strong>
                  <time>{formatDateTime(note.createdAt)}</time>
                </div>
                <span className="muted">
                  {note.customer.name} · {note.customer.phone}
                </span>
                {safeExternalUrl(note.url) ? (
                  <audio
                    className="voice-note"
                    controls
                    preload="none"
                    src={safeExternalUrl(note.url)!}
                  />
                ) : (
                  <span className="muted">Recording link not available</span>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted">No voice notes uploaded yet.</p>
        )}
      </div>
    </>
  );
}
