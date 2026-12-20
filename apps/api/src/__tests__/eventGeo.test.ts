// The events map groups listings by city (2026-12-20): Ticketmaster writes
// "DE"/"Milano" with coordinates, Classictic "Germany"/"Rome" without.
import { countryCode, groupEventCities, placeCity } from '../lib/eventGeo';

describe('events map: cities', () => {
  it('reads country codes and names', () => {
    expect(countryCode('DE')).toBe('DE');
    expect(countryCode('Germany')).toBe('DE');
    expect(countryCode('France')).toBe('FR');
    expect(countryCode('Netherlands')).toBe('NL');
    expect(countryCode('Czech Republic')).toBe('CZ');
    expect(countryCode('USA')).toBe('US');
    expect(countryCode('Atlantis')).toBeNull();
  });

  it('places a city without coordinates by its name', () => {
    expect(placeCity({ city: 'Vienna', country: 'Austria', latitude: null, longitude: null })).toMatchObject({ name: 'Vienna', country: 'AT' });
    expect(placeCity({ city: 'Paris', country: 'France', latitude: null, longitude: null })).toMatchObject({ name: 'Paris', country: 'FR' });
    expect(placeCity({ city: 'Nowhere-at-all', country: 'France', latitude: null, longitude: null })).toBeNull();
  });

  it('joins both spellings and the suburbs into one city', () => {
    const { groups, unplaced } = groupEventCities([
      { city: 'Berlin', country: 'DE', count: 120, latitude: 52.52, longitude: 13.4 },
      { city: 'Berlin', country: 'Germany', count: 35, latitude: null, longitude: null },
      { city: 'Milano', country: 'IT', count: 35, latitude: 45.46, longitude: 9.19 },
      { city: 'Assago', country: 'IT', count: 6, latitude: 45.41, longitude: 9.13 },
      { city: 'Roma', country: 'IT', count: 9, latitude: 41.9, longitude: 12.49 },
      { city: 'Rome', country: 'Italy', count: 43, latitude: null, longitude: null },
      { city: 'Somewhere', country: 'Narnia', count: 2, latitude: null, longitude: null },
      // 0,0 is no position; the city in brackets places a suburb.
      { city: 'Milano', country: 'IT', count: 4, latitude: 0, longitude: 0 },
      { city: 'Paderno Dugnano (Milano)', country: 'IT', count: 1, latitude: 0, longitude: 0 },
    ]);
    expect(groups.map((g) => [g.name, g.country, g.count])).toEqual([
      ['Berlin', 'DE', 155],
      ['Rome', 'IT', 52],
      ['Milan', 'IT', 46],
    ]);
    expect(groups.find((g) => g.name === 'Milan')!.cities.sort()).toEqual(['Assago', 'Milano', 'Paderno Dugnano (Milano)']);
    expect(unplaced).toBe(2);
  });

  it('keeps a venue in its own large city though a larger one is within 30 km', () => {
    // North Cologne, 25 km from Duesseldorf.
    expect(placeCity({ city: 'Cologne', country: 'DE', latitude: 50.997, longitude: 6.94 })).toMatchObject({ name: 'Cologne' });
    // Local names.
    expect(placeCity({ city: 'Genova', country: 'IT', latitude: 0, longitude: 0 })).toMatchObject({ name: 'Genoa' });
    expect(placeCity({ city: 'Wien', country: 'AT', latitude: null, longitude: null })).toMatchObject({ name: 'Vienna' });
  });
});
