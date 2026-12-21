// Delivery ETA = prep time + distance-based travel time.

export const CITY_CENTERS: Record<string, { lat: number; lng: number }> = {
  Bengaluru: { lat: 12.9716, lng: 77.5946 },
  Mumbai: { lat: 19.076, lng: 72.8777 },
  Delhi: { lat: 28.6139, lng: 77.209 },
  Hyderabad: { lat: 17.385, lng: 78.4867 },
  Chennai: { lat: 13.0827, lng: 80.2707 },
  Pune: { lat: 18.5204, lng: 73.8567 },
};
export const CITIES = Object.keys(CITY_CENTERS);

const CITY_ALIASES: Record<string, string> = { bangalore: 'Bengaluru', bombay: 'Mumbai', 'new delhi': 'Delhi', madras: 'Chennai' };

export function canonicalCity(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const s = raw.trim().toLowerCase();
  return (
    CITIES.find((c) => c.toLowerCase() === s) ??
    CITY_ALIASES[s] ??
    // "Pune city centre, Pune" or "Koramangala, Bangalore": a known city named inside an address.
    CITIES.find((c) => new RegExp(`\\b${c.toLowerCase()}\\b`).test(s)) ??
    Object.entries(CITY_ALIASES).find(([alias]) => new RegExp(`\\b${alias}\\b`).test(s))?.[1] ??
    null
  );
}

/** Straight-line distance in km. */
export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(lat2 - lat1);
  const dLng = rad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

export const ROAD_FACTOR = 1.3; // city roads are ~30% longer than the straight line
export const RIDER_KMPH = 25;
export const HANDOFF_MINUTES = 5; // pickup at the restaurant plus drop at the door

export function travelMinutes(straightKm: number): number {
  return Math.ceil(((straightKm * ROAD_FACTOR) / RIDER_KMPH) * 60) + HANDOFF_MINUTES;
}

/** Is "HH:MM-HH:MM" (IST, may cross midnight) open at this instant? */
export function withinOpenHours(openHours: string, now: Date): boolean {
  const m = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/.exec(openHours.trim());
  if (!m) return true;
  const ist = new Date(now.getTime() + 330 * 60_000);
  const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const open = +m[1] * 60 + +m[2];
  const close = +m[3] * 60 + +m[4];
  return open <= close ? mins >= open && mins < close : mins >= open || mins < close;
}
