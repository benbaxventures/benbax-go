import { create } from 'zustand';
import type { AddressPoint, DeliveryCategory, DeliveryPackageSize, DeliveryQuote } from '../shared';

type DeliveryDraft = {
  category: DeliveryCategory;
  /** Drives the price: bigger packages cost more. */
  packageSize: DeliveryPackageSize;
  /** Handle-with-care, for a small flat fee. */
  fragile: boolean;
  pickup?: AddressPoint;
  dropoff?: AddressPoint;
  quote?: DeliveryQuote;
  notes?: string;
};

type DeliveryState = {
  draft: DeliveryDraft;
  setCategory: (category: DeliveryCategory) => void;
  setPackageSize: (packageSize: DeliveryPackageSize) => void;
  setFragile: (fragile: boolean) => void;
  setPickup: (pickup: AddressPoint) => void;
  setDropoff: (dropoff: AddressPoint) => void;
  setQuote: (quote: DeliveryQuote) => void;
  reset: () => void;
};

const initialDraft: DeliveryDraft = {
  category: 'PARCEL',
  packageSize: 'SMALL',
  fragile: false,
};

export const useDeliveryStore = create<DeliveryState>((set) => ({
  draft: initialDraft,
  setCategory: (category) => set((state) => ({ draft: { ...state.draft, category } })),
  setPackageSize: (packageSize) => set((state) => ({ draft: { ...state.draft, packageSize } })),
  setFragile: (fragile) => set((state) => ({ draft: { ...state.draft, fragile } })),
  setPickup: (pickup) => set((state) => ({ draft: { ...state.draft, pickup } })),
  setDropoff: (dropoff) => set((state) => ({ draft: { ...state.draft, dropoff } })),
  setQuote: (quote) => set((state) => ({ draft: { ...state.draft, quote } })),
  reset: () => set({ draft: initialDraft }),
}));
