import { useQuery } from '@tanstack/react-query';
import { MapPinned } from 'lucide-react';
import { EmptyState, ErrorState, LoadingState } from '../components/QueryState';
import { apiRequest } from '../services/api';

type Zone = {
  id: string;
  name: string;
  city: string;
  baseMultiplier: string | number;
  isActive: boolean;
};

/**
 * The service zones the API prices and dispatches against. Zones are read
 * here; drawing and editing them on a map is not built yet, so the page says
 * so instead of offering a button that does nothing.
 */
export function GeofencesPage() {
  const zones = useQuery({
    queryKey: ['geofences'],
    queryFn: () => apiRequest<Zone[]>('/geofences'),
  });

  return (
    <section className="page">
      <div className="page-heading">
        <div>
          <h1>Service zones</h1>
          <p>
            Areas Benbax serves and their price multipliers. Adding or redrawing a zone on the map
            is coming in a later release; ask the engineering team to change a zone for now.
          </p>
        </div>
      </div>

      <div className="table-panel">
        {zones.isLoading ? (
          <LoadingState label="Loading zones…" />
        ) : zones.isError ? (
          <ErrorState error={zones.error} onRetry={() => void zones.refetch()} />
        ) : !zones.data?.length ? (
          <EmptyState title="No zones set up" icon={<MapPinned size={20} aria-hidden="true" />}>
            Benbax currently serves requests anywhere, priced by distance alone.
          </EmptyState>
        ) : (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th scope="col">Zone</th>
                  <th scope="col">City</th>
                  <th scope="col">Price multiplier</th>
                </tr>
              </thead>
              <tbody>
                {zones.data.map((zone) => (
                  <tr key={zone.id}>
                    <td>
                      <strong>{zone.name}</strong>
                    </td>
                    <td>{zone.city}</td>
                    <td className="numeric">×{Number(zone.baseMultiplier).toFixed(2)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
}
