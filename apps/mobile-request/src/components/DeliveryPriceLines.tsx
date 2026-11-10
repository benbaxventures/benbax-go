import { Text, View } from 'react-native';
import type { DeliveryPackageSize, DeliveryPriceBreakdown } from '../shared';
import { theme } from '../theme/tokens';

const SIZE_LABELS: Record<DeliveryPackageSize, string> = {
  SMALL: 'Small',
  MEDIUM: 'Medium',
  LARGE: 'Large',
};

type Props = {
  breakdown: DeliveryPriceBreakdown;
  distanceKm?: number;
  packageSize?: DeliveryPackageSize;
  /** When given, a bold total line closes the list (used on the receipt). */
  total?: number;
};

/**
 * The lines a delivery price is made of. They come from the API and add up to
 * the total exactly, so what the customer reads here is what they pay.
 */
export function DeliveryPriceLines({ breakdown, distanceKm, packageSize, total }: Props) {
  const lines: Array<[string, number]> = [
    [
      distanceKm != null ? `Distance · ${distanceKm.toFixed(1)} km` : 'Distance',
      breakdown.distanceFare,
    ],
  ];
  if (breakdown.sizeFee > 0) {
    lines.push([`${SIZE_LABELS[packageSize ?? 'SMALL']} package`, breakdown.sizeFee]);
  }
  if (breakdown.fragileFee > 0) lines.push(['Fragile handling', breakdown.fragileFee]);

  return (
    <View style={{ gap: 6 }}>
      {lines.map(([label, amount]) => (
        <View key={label} style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
          <Text style={{ color: theme.colors.muted, fontSize: 13 }}>{label}</Text>
          <Text style={{ color: theme.colors.ink, fontSize: 13, fontWeight: '700' }}>
            GHS {amount.toFixed(2)}
          </Text>
        </View>
      ))}
      {total != null ? (
        <View
          style={{
            flexDirection: 'row',
            justifyContent: 'space-between',
            borderTopWidth: 1,
            borderTopColor: theme.colors.border,
            paddingTop: 6,
          }}
        >
          <Text style={{ color: theme.colors.ink, fontSize: 14, fontWeight: '800' }}>Total</Text>
          <Text style={{ color: theme.colors.ink, fontSize: 14, fontWeight: '900' }}>
            GHS {total.toFixed(2)}
          </Text>
        </View>
      ) : null}
    </View>
  );
}
