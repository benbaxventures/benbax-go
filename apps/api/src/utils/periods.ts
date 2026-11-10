/**
 * Calendar boundaries for earnings and revenue summaries, in the server's
 * local time. Ghana is GMT+0 all year, so on the Render host this is Accra time.
 */

export function startOfDay(now: Date) {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

/** Weeks start on Monday. */
export function startOfWeek(now: Date) {
  const day = now.getDay(); // 0 = Sunday
  const diff = (day + 6) % 7; // days since Monday
  const monday = startOfDay(now);
  monday.setDate(monday.getDate() - diff);
  return monday;
}

export function startOfMonth(now: Date) {
  return new Date(now.getFullYear(), now.getMonth(), 1);
}
