# Delivery pricing

How Benbax prices deliveries, why the numbers are what they are, and where the
code lives. Ride fares are priced separately (`estimateRide` in
`apps/api/src/modules/dispatch/dispatch.engine.ts`) and are not affected by
anything here.

Last reviewed: 10 November 2026.

## Summary

- A delivery now costs **GHS 10 for a small parcel on a short hop**, about
  **GHS 17.50 across town (10 km)** and **GHS 33.75 for a long run (25 km)** —
  65–78% less than the old formula, and below Bolt Send, Glovo and Yango
  Delivery across their published ranges.
- Price depends on **distance**, **package size** (small / medium / large) and
  an optional **fragile** fee. Nothing else: no service fee, no surge, no
  waiting or night charges.
- The price is **fixed at booking**. The quote, the stored fare, the rider's
  offer and the drop-off settlement all come from one pure function, and the
  rider's share is stored with the booking.
- Riders keep 90% (the platform commission, `PLATFORM_COMMISSION_RATE`, is
  10%). No delivery pays a rider less than GHS 9.
- Admins can change delivery prices from **Admin → Pricing**, preview the
  effect first, and every change is versioned with who made it.

## 1.7 Competitor price study

Published intra-city prices in Accra, from the Accra Street Journal courier
comparison of 1 November 2026. None of the apps publishes a per-km rate card;
these are per-trip ranges.

| Service                       | Intra-city price                                 | Speed             | Notes                                                         |
| ----------------------------- | ------------------------------------------------ | ----------------- | ------------------------------------------------------------- |
| Bolt Send                     | GHS 20–40                                        | Same day          | Point-to-point sends. Average Accra trip ~10.6 km.            |
| Glovo (package delivery)      | GHS 18–35                                        | Same day          | Price varies with distance, shown in-app only.                |
| Yango Delivery                | GHS 15–35                                        | Same / next day   |                                                               |
| Independent riders            | GHS 15–30                                        | Same day          | Informal, no app or tracking.                                 |
| Jumia Delivery                | GHS 25                                           | 1–2 days          | Small parcel, Accra zone incl. Tema and Kasoa, pickup points. |
| Inter-city (Accra ↔ Kumasi)   | GHS 60–120                                       | Next day / 2 days | Bus-parcel style services.                                    |
| Yango Express Cargo (vehicle) | GHS 85 minimum incl. 2.5 km, then up to GHS 7/km | On demand         | For large items that do not fit a bike.                       |

**By distance band** (Benbax bands: same area ≤ 5 km, cross-town 5–15 km,
long distance 15–40 km): the competitors' floors (GHS 15–20) are what a short
same-area job costs; their midpoints (GHS 25–30) match a typical cross-town job
(Bolt's average trip is 10.6 km); their ceilings (GHS 35–40) are long runs.

**Package sizes:** no competitor publishes size or weight tiers for bike
delivery. Large items go to cargo services priced from GHS 85.

**Extra charges:** the only one published is a **30–50% surcharge for
hard-to-reach or unnumbered areas**. In-app, Bolt and Yango also apply waiting
fees after a free window. None publishes a fragile-handling or night charge.

**Caveat:** these are published ranges, not prices checked in each app for the
same route. Before relying on the exact margins below, spot-check a handful of
real routes in the Bolt, Yango and Glovo apps.

## 1.8 What existed before

The whole delivery price was one function, `estimateDelivery`, in
`dispatch.engine.ts`:

```
total = (18 + 3.50 × km + 0.35 × minutes + 2.50 service fee) × category
category: food × 1.12, pharmacy × 1.18, everything else × 1
```

That made a 3 km job GHS 38.70, 10 km GHS 74.05 and 25 km GHS 150.35 — two to
four times the competition.

Where the price was used, and what had to change with it:

| Place                                                    | Before                                               | Now                                                            |
| -------------------------------------------------------- | ---------------------------------------------------- | -------------------------------------------------------------- |
| Booking (`POST /deliveries/quote`, `POST /deliveries`)   | One total                                            | Total, receipt lines, every size priced, fragile fee           |
| Payment (`Payment.amount`, Paystack init + verification) | `totalFare` at booking                               | Unchanged: still the stored `totalFare`                        |
| Customer tracking screen                                 | No price shown                                       | Price, package, payment; a receipt once delivered              |
| Customer orders list                                     | Total                                                | Total, size, fragile                                           |
| Rider offer card                                         | No money shown                                       | What the rider earns, cash to collect, size, distance, fragile |
| Rider active delivery                                    | Customer total                                       | Customer total and the rider's own earning                     |
| Rider earnings screen                                    | Driver-only endpoint (riders got an error)           | `GET /riders/me/earnings` for riders                           |
| Rider payouts                                            | **None — riders were never credited for deliveries** | Settlement on drop-off (below)                                 |
| Admin pricing page                                       | Hard-coded, stale numbers                            | Live, editable tariff with preview and totals                  |
| Admin deliveries table                                   | Total                                                | Total, size, fragile, rider share                              |

Changing prices could not break anything already booked, because nothing
recomputes a stored fare — but the old code also never paid riders for
deliveries, so the earnings side had to be built rather than updated.

## 1.9 The new formula

```
distance fare = max(minimum fare, base fee + km × per-km rate)
                (the per-km rate drops past the long-distance threshold)
size fee      = distance fare × (size multiplier − 1) + size extra fee
total         = distance fare + size fee + fragile fee
```

Distance is the straight line between pickup and drop-off, never less than
1 km. Each part is rounded to the pesewa, so the receipt lines always add up
to the total exactly.

| Setting               | Value                |
| --------------------- | -------------------- |
| Base fee              | GHS 5.00             |
| Per km (first 15 km)  | GHS 1.25             |
| Per km (beyond 15 km) | GHS 1.00             |
| Minimum fare          | GHS 10.00            |
| Fragile fee           | GHS 3.00 flat        |
| Maximum distance      | 100 km straight line |

| Size                                         | Up to | Multiplier | Extra fee |
| -------------------------------------------- | ----- | ---------- | --------- |
| Small — documents, food, a phone             | 5 kg  | × 1.0      | GHS 0     |
| Medium — a shoebox to a carton of drinks     | 15 kg | × 1.2      | GHS 2     |
| Large — bulky or heavy, strapped to the bike | 30 kg | × 1.5      | GHS 5     |

### What it charges

| Trip                 | Small         | Medium    | Large     | Old price  | Competitors                 |
| -------------------- | ------------- | --------- | --------- | ---------- | --------------------------- |
| Same area, 3 km      | **GHS 10.00** | GHS 14.00 | GHS 20.00 | GHS 38.70  | GHS 15–20 at their cheapest |
| Cross-town, 10 km    | **GHS 17.50** | GHS 23.00 | GHS 31.25 | GHS 74.05  | ~GHS 25–30 typical          |
| Long distance, 25 km | **GHS 33.75** | GHS 42.50 | GHS 55.63 | GHS 150.35 | up to GHS 35–40             |

Fragile adds GHS 3.00 to any of these.

- A small or medium parcel on a short hop is cheaper than the cheapest job on
  any competitor app.
- A small parcel across town is 30–40% under the competitors' typical price.
- A small parcel on a long run stays under every competitor's ceiling. The
  long-distance rate exists for this: at a flat GHS 1.25/km a 25 km job would
  be GHS 36.25, above Yango's and Glovo's published maximum.
- Large items compare with cargo services (GHS 85+), not bike couriers.

### Extra charges — decided

- **Fragile: charged**, GHS 3 flat. It costs the rider care and time, it is
  chosen by the customer at booking, and it is in the price they see.
- **Waiting time: not charged.** It is only known at pickup or drop-off, so it
  would make the final price differ from the booked one — exactly what this
  work set out to stop. Not charging it is also a selling point against Bolt
  and Yango, which do.
- **Night delivery: not charged.** No competitor publishes one, and a
  time-of-day charge can flip between quote and booking.
- **Hard-to-reach areas: not charged.** Competitors add 30–50%; Benbax's
  landmark and voice-note addressing is meant to solve that problem instead.
- **Food / pharmacy premiums: removed.** The old 12% and 18% premiums made
  those categories the most expensive for no reason a customer can see.

### Riders still earn enough

Riders keep 90% of the price, fixed at booking:

| Trip                   | Customer pays | Rider earns |
| ---------------------- | ------------- | ----------- |
| 3 km, small            | GHS 10.00     | GHS 9.00    |
| 10 km, small           | GHS 17.50     | GHS 15.75   |
| 10 km, medium, fragile | GHS 26.00     | GHS 23.40   |
| 25 km, small           | GHS 33.75     | GHS 30.37   |

Guarantees enforced by tests: a rider never takes home less than GHS 9 for a
job, and on jobs of 5 km and more never less than GHS 0.90 per km. Assumption
to confirm with riders: a motorbike's running cost (fuel plus upkeep) of
roughly GHS 0.50 per km, which leaves a margin on every distance.

Inter-city delivery (Accra ↔ Kumasi, ~200 km) is outside the 100 km limit on
purpose: a rider riding there and back cannot match bus-parcel prices
(GHS 60–120) without losing money.

## 1.10 How it is enforced

- **One function.** `priceDelivery()` in
  `apps/api/src/modules/deliveries/delivery-pricing.ts`. Pure: no clock, no
  database.
- **Booking price is final.** `POST /deliveries` re-prices with the same
  function and stores the total, the receipt lines (`metadata.pricing`), the
  rider's share (`riderEarning`) and the commission (`platformFee`). The app
  sends the total it showed (`expectedTotal`); if the price has moved since,
  booking is refused with `409 PRICE_CHANGED` and the new price, so nobody is
  charged a price they did not see. Settlement uses the stored values, so a
  tariff or commission change after booking never changes what a delivery pays.
- **Never zero, negative or too high.** Coordinates must be on Earth; distance
  must be a real number; jobs beyond the maximum distance are refused
  (`DELIVERY_TOO_FAR`); and a final guard refuses any total that is not between
  the minimum fare and GHS 500 (`MAX_DELIVERY_FARE`) rather than charge it.
- **Settlement** (`settleDelivery()` in `payments/settlement.ts`) runs on
  drop-off. Cash: the rider holds the fare, so the commission is debited from
  their wallet. Card / MoMo: the rider's share is credited once Paystack has
  confirmed the payment — if they drop off first, the payment webhook settles
  it when the money arrives. It happens exactly once (a conditional
  `settledAt` claim), however many times it is triggered. Deliveries completed
  before this release were marked settled by the migration, so no money moves
  for historic jobs.
- **Admin changes** are validated (bigger sizes may not cost less; the dearest
  possible job must stay under the GHS 500 ceiling), saved as a new version
  with the author and an optional note, refused if someone else saved in the
  meantime, and live within 15 seconds on every API instance. Only admins can
  save; operations and support staff can view.

## Shipping

1. Deploy the API. The migration `20261110000000_delivery_pricing` is additive
   and runs on start (`prisma migrate deploy`).
2. Publish the customer and partner app updates (EAS update). Apps released
   before this keep working: they book small parcels at the new price and show
   the totals they always did.
3. Spot-check a few real routes against the Bolt, Yango and Glovo apps.

## Tests

`apps/api/tests/delivery-pricing.test.ts` covers the formula for every size,
distance band and the fragile fee, the zero/negative/too-high guards, the
earnings split, the competitor comparisons above and tariff validation.
`apps/api/tests/delivery-flow.test.ts` runs whole deliveries through the API —
booking, rider accepts, pickup, drop-off, payment, settlement — for cash and
card, plus the price lock, admin price control, and a check that ride fares
are untouched by delivery prices.
