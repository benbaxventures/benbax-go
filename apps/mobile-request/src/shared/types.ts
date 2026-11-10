export type UserRole = 'CUSTOMER' | 'RIDER' | 'DRIVER' | 'ADMIN' | 'SUPPORT' | 'OPERATIONS';

export type DeliveryCategory =
  'FOOD' | 'PARCEL' | 'COURIER' | 'GROCERY' | 'PHARMACY' | 'TRANSPORT_READY';

export type DeliveryStatus =
  | 'DRAFT'
  | 'REQUESTED'
  | 'ASSIGNING'
  | 'ASSIGNED'
  | 'PICKING_UP'
  | 'IN_TRANSIT'
  | 'ARRIVED'
  | 'DELIVERED'
  | 'CANCELLED'
  | 'FAILED';

export type RiderStatus = 'PENDING_KYC' | 'ACTIVE' | 'SUSPENDED' | 'OFFLINE' | 'ON_DELIVERY';

export type DriverStatus = 'PENDING_KYC' | 'ACTIVE' | 'SUSPENDED' | 'OFFLINE' | 'ON_CAR_TRIP';

export type CarTripStatus =
  | 'REQUESTED'
  | 'ASSIGNING'
  | 'ASSIGNED'
  | 'DRIVER_ARRIVING'
  | 'ARRIVED'
  | 'IN_PROGRESS'
  | 'COMPLETED'
  | 'CANCELLED'
  | 'FAILED';

export type PaymentMethod = 'MTN_MOMO' | 'PAYSTACK_CARD' | 'WALLET' | 'CASH_ON_DELIVERY';

export type PaymentStatus = 'PENDING' | 'AUTHORIZED' | 'PAID' | 'FAILED' | 'REFUNDED';

export type Coordinates = {
  latitude: number;
  longitude: number;
};

export type AddressPoint = Coordinates & {
  label: string;
  formattedAddress?: string;
  landmark?: string;
  voiceNoteUrl?: string;
  whatsappLocationUrl?: string;
  contactName?: string;
  contactPhone?: string;
};

export type DeliveryPackageSize = 'SMALL' | 'MEDIUM' | 'LARGE';

/** The receipt lines of a delivery price. They add up to the total exactly. */
export type DeliveryPriceBreakdown = {
  /** Base fee plus distance, never below the minimum fare. */
  distanceFare: number;
  /** Extra for a medium or large package; 0 for small. */
  sizeFee: number;
  /** Extra for handle-with-care items; 0 otherwise. */
  fragileFee: number;
};

export type DeliverySizeOption = {
  packageSize: DeliveryPackageSize;
  label: string;
  hint: string;
  maxWeightKg: number;
  /** What this same job costs at this size. */
  total: number;
};

export type DeliveryQuote = {
  distanceKm: number;
  estimatedMinutes: number;
  baseFare: number;
  surgeMultiplier: number;
  serviceFee: number;
  total: number;
  currency: 'GHS';
  // Optional: absent from APIs released before package sizes, and from
  // deliveries booked before them.
  packageSize?: DeliveryPackageSize;
  fragile?: boolean;
  breakdown?: DeliveryPriceBreakdown;
  /** Every size priced for the same job, for the size picker. Quotes only. */
  sizeOptions?: DeliverySizeOption[];
  /** What ticking "fragile" adds, so it can be shown before it is ticked. Quotes only. */
  fragileSurcharge?: number;
  tariffVersion?: number;
};

export type DeliverySummary = {
  id: string;
  trackingCode: string;
  category: DeliveryCategory;
  status: DeliveryStatus;
  pickup: AddressPoint;
  dropoff: AddressPoint;
  quote: DeliveryQuote;
  scheduledFor?: string;
  rider?: {
    id: string;
    name: string;
    phone: string;
    rating: number;
    avatarUrl?: string;
    vehicleType?: string;
  };
  createdAt: string;
};

export type RiderAssignment = {
  id: string;
  deliveryId: string;
  riderId: string;
  status: 'OFFERED' | 'ACCEPTED' | 'REJECTED' | 'EXPIRED' | 'COMPLETED';
  expiresAt: string;
};

export type CarTripQuote = {
  distanceKm: number;
  estimatedMinutes: number;
  baseFare: number;
  perKmFare: number;
  perMinuteFare: number;
  surgeMultiplier: number;
  vehicleMultiplier: number;
  total: number;
  serviceFee: number;
  currency: 'GHS';
};

export type CarTripSummary = {
  id: string;
  tripCode: string;
  status: CarTripStatus;
  pickup: AddressPoint;
  dropoff: AddressPoint;
  requestedVehicleType?: string;
  distanceKm: number;
  etaMinutes: number;
  totalFare: number;
  driver?: {
    id: string;
    name: string;
    phone: string;
    rating: number;
    avatarUrl?: string;
    vehicleType?: string;
    plateNumber?: string;
  };
  createdAt: string;
};

export type ApiErrorShape = {
  code: string;
  message: string;
  details?: Record<string, unknown>;
};
