import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bike, PiggyBank, Receipt, Wallet } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { formatDateTime } from '../lib/format';
import { ApiRequestError, apiRequest, describeApiError } from '../services/api';
import { useAdminSession } from '../state/adminSession';

// Mirrors apps/api/src/modules/deliveries/delivery-pricing.ts. Duplicated
// because this app builds standalone and cannot import the API's code.
type PackageSize = 'SMALL' | 'MEDIUM' | 'LARGE';
const PACKAGE_SIZES: PackageSize[] = ['SMALL', 'MEDIUM', 'LARGE'];

type SizeRate = { maxWeightKg: number; multiplier: number; flatFee: number };

type DeliveryTariff = {
  baseFee: number;
  perKm: number;
  longDistancePerKm: number;
  longDistanceFromKm: number;
  minimumFare: number;
  fragileFee: number;
  maxDistanceKm: number;
  sizes: Record<PackageSize, SizeRate>;
};

type ExampleTrip = {
  key: string;
  label: string;
  distanceKm: number;
  sizes: Array<{
    packageSize: PackageSize;
    total: number | null;
    riderEarning: number | null;
    platformFee: number | null;
  }>;
};

type Totals = {
  count: number;
  gross: number;
  riderEarnings: number;
  platformFees: number;
  averageFare: number | null;
  unsettled: number;
};

type PricingOverview = {
  active: {
    version: number;
    config: DeliveryTariff;
    source: 'built-in' | 'admin';
    note: string | null;
    createdByName: string | null;
    createdAt: string | null;
  };
  builtIn: DeliveryTariff;
  history: Array<{
    version: number;
    note: string | null;
    createdByName: string | null;
    createdAt: string;
  }>;
  commissionRate: number;
  maxFare: number;
  sizeInfo: Record<PackageSize, { label: string; hint: string }>;
  examples: ExampleTrip[];
  competitors: {
    checkedOn: string;
    source: string;
    ranges: Array<{ name: string; minGhs: number; maxGhs: number }>;
  };
  totals: { today: Totals; thisMonth: Totals; allTime: Totals };
};

/** Form fields hold text so a half-typed number is not thrown away. */
type TariffForm = {
  [K in Exclude<keyof DeliveryTariff, 'sizes'>]: string;
} & { sizes: Record<PackageSize, Record<keyof SizeRate, string>> };

const RATE_FIELDS: Array<{
  key: Exclude<keyof DeliveryTariff, 'sizes'>;
  label: string;
  unit: string;
  help: (form: TariffForm) => string;
}> = [
  { key: 'baseFee', label: 'Base fee', unit: 'GHS', help: () => 'Every delivery starts here' },
  {
    key: 'perKm',
    label: 'Per km',
    unit: 'GHS',
    help: (form) => `For the first ${form.longDistanceFromKm || '?'} km`,
  },
  {
    key: 'longDistancePerKm',
    label: 'Long-distance per km',
    unit: 'GHS',
    help: (form) => `Beyond ${form.longDistanceFromKm || '?'} km`,
  },
  {
    key: 'longDistanceFromKm',
    label: 'Long distance starts at',
    unit: 'km',
    help: () => 'Where the cheaper per-km rate begins',
  },
  {
    key: 'minimumFare',
    label: 'Minimum fare',
    unit: 'GHS',
    help: () => 'The least a small parcel costs',
  },
  { key: 'fragileFee', label: 'Fragile fee', unit: 'GHS', help: () => 'Flat, when ticked' },
  {
    key: 'maxDistanceKm',
    label: 'Maximum distance',
    unit: 'km',
    help: () => 'Straight line; longer jobs are refused',
  },
];

const SIZE_FIELDS: Array<{ key: keyof SizeRate; label: string }> = [
  { key: 'maxWeightKg', label: 'Up to (kg)' },
  { key: 'multiplier', label: 'Multiplier (×)' },
  { key: 'flatFee', label: 'Extra fee (GHS)' },
];

const money = (value: number | null | undefined) =>
  value == null ? '—' : `GHS ${value.toFixed(2)}`;

function toForm(tariff: DeliveryTariff): TariffForm {
  const sizes = Object.fromEntries(
    PACKAGE_SIZES.map((size) => [
      size,
      {
        maxWeightKg: String(tariff.sizes[size].maxWeightKg),
        multiplier: String(tariff.sizes[size].multiplier),
        flatFee: String(tariff.sizes[size].flatFee),
      },
    ])
  ) as TariffForm['sizes'];
  return {
    baseFee: String(tariff.baseFee),
    perKm: String(tariff.perKm),
    longDistancePerKm: String(tariff.longDistancePerKm),
    longDistanceFromKm: String(tariff.longDistanceFromKm),
    minimumFare: String(tariff.minimumFare),
    fragileFee: String(tariff.fragileFee),
    maxDistanceKm: String(tariff.maxDistanceKm),
    sizes,
  };
}

/** The form as a tariff, or the first field that is not a number. */
function fromForm(form: TariffForm): { tariff: DeliveryTariff } | { error: string } {
  const num = (text: string, label: string) => {
    const value = Number(text.trim());
    if (text.trim() === '' || !Number.isFinite(value)) throw new Error(`${label} must be a number`);
    return value;
  };
  try {
    const base = Object.fromEntries(
      RATE_FIELDS.map((field) => [field.key, num(form[field.key], field.label)])
    ) as Omit<DeliveryTariff, 'sizes'>;
    const sizes = Object.fromEntries(
      PACKAGE_SIZES.map((size) => [
        size,
        Object.fromEntries(
          SIZE_FIELDS.map((field) => [
            field.key,
            num(form.sizes[size][field.key], `${size.toLowerCase()} ${field.label.toLowerCase()}`),
          ])
        ),
      ])
    ) as DeliveryTariff['sizes'];
    return { tariff: { ...base, sizes } };
  } catch (error) {
    return { error: (error as Error).message };
  }
}

/** Every reason the API gave for refusing a tariff, one per line. */
function validationMessages(error: unknown): string[] {
  if (!(error instanceof ApiRequestError)) return [];
  const issues = error.details?.issues as
    { formErrors?: string[]; fieldErrors?: Record<string, string[]> } | undefined;
  if (!issues) return [];
  // Size messages already name the size; rate messages get the field's label.
  const label = (field: string) => RATE_FIELDS.find((f) => f.key === field)?.label;
  return [
    ...(issues.formErrors ?? []),
    ...Object.entries(issues.fieldErrors ?? {}).flatMap(([field, messages]) =>
      messages.map((message) => (label(field) ? `${label(field)}: ${message}` : message))
    ),
  ];
}

export function PricingPage() {
  const queryClient = useQueryClient();
  const user = useAdminSession((state) => state.user);
  // The API enforces this too; here it only decides whether to offer saving.
  const canEdit = user?.staffRole === 'ADMIN' || user?.role === 'ADMIN';

  const { data, isLoading, error } = useQuery({
    queryKey: ['delivery-pricing'],
    queryFn: () => apiRequest<PricingOverview>('/admin/pricing/delivery'),
  });

  const [form, setForm] = useState<TariffForm | null>(null);
  const [note, setNote] = useState('');
  const [preview, setPreview] = useState<ExampleTrip[] | null>(null);
  const [formError, setFormError] = useState<string[]>([]);
  const [notice, setNotice] = useState<string | null>(null);

  // Load the live tariff into the form, and again whenever a new version lands.
  const activeVersion = data?.active.version;
  useEffect(() => {
    if (data) {
      setForm(toForm(data.active.config));
      setPreview(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeVersion]);

  const parsed = useMemo(() => (form ? fromForm(form) : null), [form]);
  const isDirty =
    !!data &&
    !!parsed &&
    'tariff' in parsed &&
    JSON.stringify(parsed.tariff) !== JSON.stringify(data.active.config);

  const previewMutation = useMutation({
    mutationFn: (tariff: DeliveryTariff) =>
      apiRequest<{ examples: ExampleTrip[] }>('/admin/pricing/delivery/preview', {
        method: 'POST',
        body: JSON.stringify({ config: tariff }),
      }),
    onSuccess: (result) => {
      setPreview(result.examples);
      setFormError([]);
    },
    onError: (err) => {
      setPreview(null);
      const reasons = validationMessages(err);
      setFormError(reasons.length ? reasons : [describeApiError(err)]);
    },
  });

  const saveMutation = useMutation({
    mutationFn: (tariff: DeliveryTariff) =>
      apiRequest<{ active: PricingOverview['active'] }>('/admin/pricing/delivery', {
        method: 'PUT',
        body: JSON.stringify({
          config: tariff,
          baseVersion: data?.active.version ?? 0,
          ...(note.trim() ? { note: note.trim() } : {}),
        }),
      }),
    onSuccess: (result) => {
      setNotice(`Saved. Version ${result.active.version} is now what customers are charged.`);
      setFormError([]);
      setNote('');
      void queryClient.invalidateQueries({ queryKey: ['delivery-pricing'] });
    },
    onError: (err) => {
      const reasons = validationMessages(err);
      setFormError(reasons.length ? reasons : [describeApiError(err)]);
      // Someone else saved first: show their prices instead of ours.
      if (err instanceof ApiRequestError && err.code === 'TARIFF_CHANGED') {
        void queryClient.invalidateQueries({ queryKey: ['delivery-pricing'] });
      }
    },
  });

  function updateRate(key: Exclude<keyof DeliveryTariff, 'sizes'>, value: string) {
    setForm((current) => (current ? { ...current, [key]: value } : current));
    setPreview(null);
    setNotice(null);
  }

  function updateSize(size: PackageSize, key: keyof SizeRate, value: string) {
    setForm((current) =>
      current
        ? {
            ...current,
            sizes: { ...current.sizes, [size]: { ...current.sizes[size], [key]: value } },
          }
        : current
    );
    setPreview(null);
    setNotice(null);
  }

  function withValidTariff(action: (tariff: DeliveryTariff) => void) {
    if (!parsed) return;
    if ('error' in parsed) {
      setFormError([parsed.error]);
      return;
    }
    action(parsed.tariff);
  }

  function handleSave() {
    withValidTariff((tariff) => {
      const confirmed = window.confirm(
        'Customers will be charged these prices on every delivery booked from now on. ' +
          'Deliveries already booked keep their price. Save?'
      );
      if (confirmed) saveMutation.mutate(tariff);
    });
  }

  if (isLoading || !data || !form) {
    return (
      <section className="page">
        <div className="page-heading">
          <div>
            <h1>Delivery pricing</h1>
            <p>{error ? describeApiError(error) : 'Loading prices…'}</p>
          </div>
        </div>
      </section>
    );
  }

  const { totals } = data;
  const commissionPercent = Math.round(data.commissionRate * 1000) / 10;

  return (
    <section className="page">
      <div className="page-heading">
        <div>
          <h1>Delivery pricing</h1>
          <p>
            What customers pay for a delivery, what riders take home, and what a change would do
            before it goes live. Ride fares are set separately and are not affected.
          </p>
        </div>
      </div>

      <div className="metrics-grid">
        <div className="metric-card">
          <Bike className="metric-icon" size={22} />
          <span>Delivered today</span>
          <strong>{totals.today.count}</strong>
          <small>{money(totals.today.gross)} paid by customers</small>
        </div>
        <div className="metric-card">
          <Wallet className="metric-icon" size={22} />
          <span>Rider earnings this month</span>
          <strong>{money(totals.thisMonth.riderEarnings)}</strong>
          <small>
            {totals.thisMonth.count} deliveries · {money(totals.thisMonth.gross)} gross
          </small>
        </div>
        <div className="metric-card">
          <PiggyBank className="metric-icon" size={22} />
          <span>Platform fees this month</span>
          <strong>{money(totals.thisMonth.platformFees)}</strong>
          <small>{commissionPercent}% commission on each delivery</small>
        </div>
        <div className="metric-card">
          <Receipt className="metric-icon" size={22} />
          <span>Average delivery price</span>
          <strong>{money(totals.thisMonth.averageFare)}</strong>
          <small>
            This month
            {totals.allTime.unsettled > 0
              ? ` · ${totals.allTime.unsettled} delivered, awaiting payment`
              : ''}
          </small>
        </div>
      </div>

      <div className="panel-grid">
        <div className="panel span-2">
          <div className="panel-header">
            <h2>Price settings</h2>
            <span className="muted">
              {data.active.source === 'built-in'
                ? 'Built-in prices (never changed here)'
                : `Version ${data.active.version} · ${data.active.createdByName ?? 'unknown'} · ${formatDateTime(data.active.createdAt)}`}
            </span>
          </div>

          <div className="field-grid">
            {RATE_FIELDS.map((field) => (
              <label className="field" key={field.key}>
                {field.label} ({field.unit})
                <input
                  type="number"
                  inputMode="decimal"
                  step="0.01"
                  min="0"
                  value={form[field.key]}
                  disabled={!canEdit}
                  onChange={(event) => updateRate(field.key, event.target.value)}
                />
                <small>{field.help(form)}</small>
              </label>
            ))}
          </div>

          <h3 style={{ margin: '20px 0 4px', fontSize: 15 }}>Package sizes</h3>
          <p className="muted" style={{ margin: '0 0 8px', fontSize: 13 }}>
            Size fee = distance fare × (multiplier − 1) + extra fee. Bigger sizes may not cost less
            than smaller ones.
          </p>
          <table className="size-table">
            <thead>
              <tr>
                <th>Size</th>
                {SIZE_FIELDS.map((field) => (
                  <th key={field.key}>{field.label}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {PACKAGE_SIZES.map((size) => (
                <tr key={size}>
                  <td>
                    <strong>{data.sizeInfo[size].label}</strong>
                    <div className="cell-note">{data.sizeInfo[size].hint}</div>
                  </td>
                  {SIZE_FIELDS.map((field) => (
                    <td key={field.key}>
                      <input
                        type="number"
                        inputMode="decimal"
                        step="0.01"
                        min="0"
                        aria-label={`${data.sizeInfo[size].label} ${field.label}`}
                        value={form.sizes[size][field.key]}
                        disabled={!canEdit}
                        onChange={(event) => updateSize(size, field.key, event.target.value)}
                      />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>

          {formError.length > 0 ? (
            <div className="form-error" role="alert" style={{ marginTop: 12 }}>
              {formError.map((message) => (
                <div key={message}>{message}</div>
              ))}
            </div>
          ) : null}
          {notice ? (
            <p className="form-notice" role="status">
              {notice}
            </p>
          ) : null}

          {canEdit ? (
            <div className="form-actions">
              <button
                type="button"
                className="secondary-button"
                disabled={!isDirty || previewMutation.isPending}
                onClick={() => withValidTariff((tariff) => previewMutation.mutate(tariff))}
              >
                {previewMutation.isPending ? 'Pricing…' : 'Preview prices'}
              </button>
              <input
                type="text"
                placeholder="Why the change (optional)"
                maxLength={300}
                value={note}
                onChange={(event) => setNote(event.target.value)}
              />
              <button
                type="button"
                className="primary-button"
                disabled={!isDirty || saveMutation.isPending}
                onClick={handleSave}
              >
                {saveMutation.isPending ? 'Saving…' : 'Save new prices'}
              </button>
              {isDirty ? (
                <button
                  type="button"
                  className="link-button"
                  onClick={() => {
                    setForm(toForm(data.active.config));
                    setPreview(null);
                    setFormError([]);
                  }}
                >
                  Discard changes
                </button>
              ) : null}
              <button
                type="button"
                className="link-button"
                onClick={() => {
                  setForm(toForm(data.builtIn));
                  setPreview(null);
                  setNotice(null);
                }}
              >
                Load built-in prices
              </button>
            </div>
          ) : (
            <p className="muted" style={{ marginTop: 14 }}>
              Only admins can change prices.
            </p>
          )}
        </div>

        <div className="panel">
          <h2>Competitors</h2>
          <p className="muted" style={{ fontSize: 13 }}>
            Published intra-city prices, Accra. {data.competitors.source}.
          </p>
          <dl className="definition-grid">
            {data.competitors.ranges.map((range) => (
              <div key={range.name} style={{ display: 'contents' }}>
                <dt>{range.name}</dt>
                <dd>
                  GHS {range.minGhs}–{range.maxGhs}
                </dd>
              </div>
            ))}
          </dl>
          <p className="muted" style={{ fontSize: 13, marginBottom: 0 }}>
            Riders keep {Math.round((1 - data.commissionRate) * 1000) / 10}% of every delivery
            price. No delivery may cost more than GHS {data.maxFare}.
          </p>
        </div>

        <div className="panel span-2">
          <div className="panel-header">
            <h2>What customers pay</h2>
            <span className="muted">
              {preview ? 'Preview — not live yet' : 'Live prices · rider share below each'}
            </span>
          </div>
          <table className="price-table">
            <thead>
              <tr>
                <th>Trip</th>
                {PACKAGE_SIZES.map((size) => (
                  <th key={size}>{data.sizeInfo[size].label}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {(preview ?? data.examples).map((trip, row) => (
                <tr key={trip.key}>
                  <td>
                    <strong>{trip.label}</strong>
                    <div className="cell-note">{trip.distanceKm} km</div>
                  </td>
                  {trip.sizes.map((cell, column) => {
                    const live = data.examples[row]?.sizes[column];
                    const changed = preview && live && live.total !== cell.total;
                    return (
                      <td key={cell.packageSize}>
                        {cell.total == null ? (
                          <span className="muted">Too far</span>
                        ) : (
                          <>
                            <strong>{money(cell.total)}</strong>
                            {changed ? (
                              <span className="price-was">{money(live.total)}</span>
                            ) : null}
                            <div className="cell-note">rider {money(cell.riderEarning)}</div>
                          </>
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
          <p className="muted" style={{ fontSize: 13, marginBottom: 0 }}>
            Fragile items add {money(Number(form.fragileFee) || 0)}. No waiting or night charges:
            the price is fixed when the customer books.
          </p>
        </div>

        <div className="panel">
          <h2>Change history</h2>
          {data.history.length === 0 ? (
            <p className="muted">No changes yet — the built-in prices are live.</p>
          ) : (
            <ul className="dense-list">
              {data.history.map((entry) => (
                <li key={entry.version}>
                  <div>
                    <strong>Version {entry.version}</strong>
                    <div className="cell-note">{entry.note ?? 'No note'}</div>
                  </div>
                  <span>
                    {entry.createdByName ?? 'Unknown'}
                    <br />
                    {formatDateTime(entry.createdAt)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="panel">
          <h2>All-time deliveries</h2>
          <dl className="definition-grid">
            <dt>Delivered</dt>
            <dd>{totals.allTime.count}</dd>
            <dt>Paid by customers</dt>
            <dd>{money(totals.allTime.gross)}</dd>
            <dt>Rider earnings</dt>
            <dd>{money(totals.allTime.riderEarnings)}</dd>
            <dt>Platform fees</dt>
            <dd>{money(totals.allTime.platformFees)}</dd>
          </dl>
          <p className="muted" style={{ fontSize: 13, marginBottom: 0 }}>
            Earnings and fees count deliveries booked since rider settlement began.
          </p>
        </div>

        <div className="panel">
          <h2>Promotion controls</h2>
          <p className="muted">
            Coupon limits, redemption windows, geofence targeting, and fraud throttling live here.
          </p>
        </div>
      </div>
    </section>
  );
}
