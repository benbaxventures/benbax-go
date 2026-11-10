import { ActivityIndicator, Text, View } from 'react-native';
import { Screen } from '../components/Screen';
import { StatusPill } from '../components/StatusPill';
import { useDeliveries } from '../hooks/useDeliveries';
import { displayPlaceLabel } from '../services/placeName';
import { theme } from '../theme/tokens';

export function OrdersScreen() {
  const { data, isLoading } = useDeliveries();

  return (
    <Screen>
      <Text style={{ fontSize: 26, fontWeight: '900', color: theme.colors.ink }}>Orders</Text>
      {isLoading ? <ActivityIndicator color={theme.colors.primary} /> : null}
      {!isLoading && !data?.length ? (
        <View style={{ backgroundColor: theme.colors.surface, borderRadius: 8, padding: 18 }}>
          <Text style={{ color: theme.colors.ink, fontWeight: '800' }}>No deliveries yet</Text>
          <Text style={{ color: theme.colors.muted, marginTop: 4 }}>
            Your active and past deliveries will appear here.
          </Text>
        </View>
      ) : null}
      {data?.map((delivery) => (
        <View
          key={delivery.id}
          style={{ backgroundColor: theme.colors.surface, borderRadius: 8, padding: 14, gap: 8 }}
        >
          <StatusPill label={delivery.status} />
          <Text style={{ color: theme.colors.ink, fontWeight: '900' }}>
            {displayPlaceLabel(delivery.pickup?.label, delivery.pickup?.formattedAddress, 'Pickup')}{' '}
            to{' '}
            {displayPlaceLabel(
              delivery.dropoff?.label,
              delivery.dropoff?.formattedAddress,
              'Destination'
            )}
          </Text>
          <Text style={{ color: theme.colors.muted }}>
            {[
              `GHS ${delivery.quote?.total != null ? delivery.quote.total.toFixed(2) : '--'}`,
              delivery.category,
              delivery.quote?.packageSize
                ? `${delivery.quote.packageSize.toLowerCase()} package`
                : null,
              delivery.quote?.fragile ? 'fragile' : null,
            ]
              .filter(Boolean)
              .join(' · ')}
          </Text>
        </View>
      ))}
    </Screen>
  );
}
