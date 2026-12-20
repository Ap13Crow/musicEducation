// Events by city for the events map (user decision 2026-12-20: a statistical
// map, self-served, as an entry point to search - not navigation).
//
// The listings disagree on names: Ticketmaster writes "DE" and "Milano" with
// coordinates, Classictic "Germany" and "Rome" without. Each city is placed
// by its own coordinates, else by name in Natural Earth's populated places
// (eventPlaces.generated.ts), then joined to the largest place within 30 km
// - so Assago and Segrate count for Milan, "Roma" and "Rome" are one city.
// Each venue is placed on its own (rows by city and position): some
// listings carry 0,0, which is treated as no position, and suburbs written
// "Paderno Dugnano (Milano)" fall back to the city in brackets.
import { COUNTRY_CODES, PLACES } from './eventPlaces.generated.js';

export const SNAP_KM = 30;
const SNAP_MIN_POPULATION = 150_000;

export type CityRow = { city: string | null; country: string | null; count: number; latitude: number | null; longitude: number | null };
export type CityGroup = { key: string; name: string; country: string; latitude: number; longitude: number; count: number; cities: string[] };

const fold = (value: string) =>
  value
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\s*\(.*\)\s*$/, '')
    .trim()
    .toLowerCase();

let byName: Map<string, (typeof PLACES)[number]> | null = null;
let large: Array<(typeof PLACES)[number]> | null = null;
function index() {
  if (!byName) {
    byName = new Map();
    for (const place of PLACES) {
      for (const name of place[1]) {
        const key = `${fold(name)}|${place[2]}`;
        const known = byName.get(key);
        if (!known || place[5] > known[5]) byName.set(key, place);
      }
    }
    large = PLACES.filter((place) => place[5] >= SNAP_MIN_POPULATION);
  }
  return { byName: byName!, large: large! };
}

export function countryCode(country: string | null | undefined): string | null {
  const value = (country ?? '').trim();
  if (!value) return null;
  if (/^[A-Za-z]{2}$/.test(value)) return value.toUpperCase();
  return COUNTRY_CODES[value.toLowerCase()] ?? null;
}

export function distanceKm(lat1: number, lon1: number, lat2: number, lon2: number) {
  const rad = Math.PI / 180;
  const a = Math.sin(((lat2 - lat1) * rad) / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(((lon2 - lon1) * rad) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(a)));
}

const validPosition = (latitude: number | null, longitude: number | null) =>
  latitude != null && longitude != null && Number.isFinite(latitude) && Number.isFinite(longitude)
  && Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180 && !(Math.abs(latitude) < 0.01 && Math.abs(longitude) < 0.01);

// Local names the listings use that Natural Earth knows only in English.
const LOCAL_NAMES: Record<string, string> = {
  milano: 'milan', roma: 'rome', firenze: 'florence', napoli: 'naples', torino: 'turin', venezia: 'venice', genova: 'genoa',
  padova: 'padua', koln: 'cologne', munchen: 'munich', nurnberg: 'nuremberg', wien: 'vienna', praha: 'prague', krakow: 'krakow',
  warszawa: 'warsaw', lisboa: 'lisbon', sevilla: 'seville', bruxelles: 'brussels', brussel: 'brussels', geneve: 'geneva', zurich: 'zurich',
};

function lookup(name: string, iso: string) {
  const { byName } = index();
  const key = fold(name);
  return byName.get(`${key}|${iso}`) ?? (LOCAL_NAMES[key] ? byName.get(`${LOCAL_NAMES[key]}|${iso}`) : undefined) ?? null;
}

/**
 * Where a listing's city is, and which city it counts for on the map: its
 * own city when that is a large place near the venue (a venue in north
 * Cologne stays in Cologne, though Duesseldorf is within 30 km), otherwise
 * the nearest large place within 30 km (Assago -> Milan), otherwise itself.
 */
export function placeCity(row: Pick<CityRow, 'city' | 'country' | 'latitude' | 'longitude'>) {
  const iso = countryCode(row.country);
  if (!row.city || !iso) return null;
  const { large } = index();
  const inBrackets = row.city.match(/\(([^)]+)\)\s*$/)?.[1];
  const ownName = lookup(row.city, iso);
  const named = ownName ?? (inBrackets ? lookup(inBrackets, iso) : null);
  const positioned = validPosition(row.latitude, row.longitude);
  const latitude = positioned ? row.latitude! : named?.[3];
  const longitude = positioned ? row.longitude! : named?.[4];
  if (latitude == null || longitude == null) return null;
  let at: (typeof PLACES)[number] | null = null;
  if (ownName && ownName[5] >= SNAP_MIN_POPULATION && distanceKm(latitude, longitude, ownName[3], ownName[4]) <= SNAP_KM) {
    at = ownName;
  } else {
    let nearest = SNAP_KM;
    for (const place of large) {
      if (place[2] !== iso || Math.abs(place[3] - latitude) > 0.5) continue;
      const distance = distanceKm(latitude, longitude, place[3], place[4]);
      if (distance <= nearest) {
        nearest = distance;
        at = place;
      }
    }
    at = at ?? named;
  }
  return at
    ? { key: `${iso}:${fold(at[0])}`, name: at[0], country: iso, latitude: at[3], longitude: at[4] }
    : { key: `${iso}:${fold(row.city)}`, name: row.city.replace(/\s*\(.*\)\s*$/, '').trim(), country: iso, latitude, longitude };
}

/**
 * Cities with their number of events, largest first. `cities` are the raw
 * names of the listings joined into each one - the list filters by them.
 * Listings that cannot be placed come back in `unplaced`.
 */
export function groupEventCities(rows: CityRow[]): { groups: CityGroup[]; unplaced: number } {
  const groups = new Map<string, CityGroup>();
  let unplaced = 0;
  for (const row of rows) {
    const place = placeCity(row);
    if (!place) {
      unplaced += row.count;
      continue;
    }
    const group = groups.get(place.key) ?? { ...place, count: 0, cities: [] };
    group.count += row.count;
    if (row.city && !group.cities.includes(row.city)) group.cities.push(row.city);
    groups.set(place.key, group);
  }
  return { groups: [...groups.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)), unplaced };
}
