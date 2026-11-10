type Point = {
  latitude: number;
  longitude: number;
};

type CandidateRider = Point & {
  id: string;
  rating: number;
  activeDeliveries: number;
  lastLocationAgeSeconds: number;
};

export function haversineKm(a: Point, b: Point) {
  const toRad = (value: number) => (value * Math.PI) / 180;
  const radiusKm = 6371;
  const dLat = toRad(b.latitude - a.latitude);
  const dLon = toRad(b.longitude - a.longitude);
  const lat1 = toRad(a.latitude);
  const lat2 = toRad(b.latitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return radiusKm * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

export function estimateRide(pickup: Point, dropoff: Point, vehicleType = 'ECONOMY') {
  const distanceKm = Math.max(1, Number(haversineKm(pickup, dropoff).toFixed(2)));
  const estimatedMinutes = Math.ceil(distanceKm * 3.2 + 6);
  // Priced to undercut Bolt and Yango in Accra (Nov 2026 fare check).
  const baseFare = 4;
  const perKmFare = 1.45;
  const perMinuteFare = 0.1;
  const minimumFare = 9;
  const serviceFee = 0;
  const surgeMultiplier = 1;
  const vehicleMultiplier = vehicleType === 'COMFORT' ? 1.25 : vehicleType === 'SUV' ? 1.45 : 1;
  const total = Number(
    Math.max(
      minimumFare,
      (baseFare + distanceKm * perKmFare + estimatedMinutes * perMinuteFare + serviceFee) *
        surgeMultiplier *
        vehicleMultiplier
    ).toFixed(2)
  );

  return {
    distanceKm,
    estimatedMinutes,
    baseFare,
    perKmFare,
    perMinuteFare,
    surgeMultiplier,
    vehicleMultiplier,
    total,
  };
}

export function rankRiders(pickup: Point, candidates: CandidateRider[]) {
  return candidates
    .map((rider) => {
      const distanceKm = haversineKm(pickup, rider);
      const score =
        100 -
        distanceKm * 9 +
        rider.rating * 4 -
        rider.activeDeliveries * 12 -
        Math.min(rider.lastLocationAgeSeconds, 300) * 0.04;

      return {
        riderId: rider.id,
        distanceKm,
        score: Number(score.toFixed(2)),
      };
    })
    .sort((a, b) => b.score - a.score);
}
