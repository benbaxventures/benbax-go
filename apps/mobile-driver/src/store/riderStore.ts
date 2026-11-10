import { create } from 'zustand';
import type { PackageSize } from '../services/deliveryPackage';
import type { OfferPoint } from './driverStore';

type DeliveryOffer = {
  id: string;
  deliveryId: string;
  score: number;
  expiresAt: string;
  /** Name of the customer who requested the delivery, when the API provides it. */
  customerName?: string;
  pickup?: OfferPoint;
  dropoff?: OfferPoint;
  /** What the rider takes home for this job, fixed at booking. */
  riderEarning?: number;
  /** What the customer pays (and, for cash jobs, what the rider collects). */
  customerTotal?: number;
  distanceKm?: number;
  packageSize?: PackageSize;
  fragile?: boolean;
  /** True when the rider collects the fare in cash at drop-off. */
  cashOnDelivery?: boolean;
};

type RiderState = {
  isOnline: boolean;
  currentOffer: DeliveryOffer | null;
  setOnline: (isOnline: boolean) => void;
  setCurrentOffer: (offer: DeliveryOffer | null) => void;
};

export const useRiderStore = create<RiderState>((set) => ({
  isOnline: false,
  currentOffer: null,
  setOnline: (isOnline) => set({ isOnline }),
  setCurrentOffer: (currentOffer) => set({ currentOffer }),
}));
