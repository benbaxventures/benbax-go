import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiRequest } from '../services/api';
import type {
  AddressPoint,
  DeliveryCategory,
  DeliveryPackageSize,
  DeliveryQuote,
  DeliverySummary,
} from '../shared';

export function useDeliveryQuote() {
  return useMutation({
    mutationFn: (input: {
      category: DeliveryCategory;
      pickup: AddressPoint;
      dropoff: AddressPoint;
      packageSize?: DeliveryPackageSize;
      fragile?: boolean;
    }) =>
      apiRequest<DeliveryQuote>('/deliveries/quote', {
        method: 'POST',
        body: JSON.stringify(input),
      }),
  });
}

export function useCreateDelivery() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (input: {
      category: DeliveryCategory;
      pickup: AddressPoint;
      dropoff: AddressPoint;
      paymentMethod: 'MTN_MOMO' | 'PAYSTACK_CARD' | 'WALLET' | 'CASH_ON_DELIVERY';
      scheduledFor?: string;
      notes?: string;
      packageSize?: DeliveryPackageSize;
      fragile?: boolean;
      /** The total the customer was shown; the API refuses the booking if it has moved. */
      expectedTotal?: number;
    }) =>
      apiRequest<DeliverySummary>('/deliveries', {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['deliveries'] }),
  });
}

export function useDeliveries() {
  return useQuery({
    queryKey: ['deliveries'],
    queryFn: () => apiRequest<DeliverySummary[]>('/deliveries'),
  });
}
