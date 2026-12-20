'use client';

import { useEffect, useMemo, useState } from 'react';
import { MAP_VIEW, OUTLINES_URL, onMap, projectToMap } from './europeMap.generated';

// The events map (user decision 2026-12-20): a statistical map as an entry
// point to search, not navigation. Europe's outlines are a vector graphic
// from our own site (Natural Earth, public domain - no tiles, no map
// service), loaded when the map is opened; each city is a bubble sized by its number of bookable events.
// Picking a city filters the list. Cities outside the map are chips below.

export type EventCity = { key: string; name: string; country: string; latitude: number; longitude: number; count: number; cities: string[] };

const LABELS = 14; // the largest cities are named on the map

export function EventsMap({ cities, unplaced, selected, onSelect }: { cities: EventCity[]; unplaced: number; selected: string | null; onSelect(city: EventCity): void }) {
  const [hover, setHover] = useState<string | null>(null);
  const [outlines, setOutlines] = useState<Array<{ iso: string; name: string; d: string }>>([]);
  useEffect(() => {
    let live = true;
    fetch(OUTLINES_URL)
      .then((response) => (response.ok ? response.json() : []))
      .then((paths) => live && setOutlines(paths))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, []);
  const { inside, outside, max } = useMemo(() => {
    const inside = cities.filter((city) => onMap(city.longitude, city.latitude));
    return { inside, outside: cities.filter((city) => !onMap(city.longitude, city.latitude)), max: Math.max(1, ...cities.map((city) => city.count)) };
  }, [cities]);
  // Area proportional to the count; small cities stay clickable.
  const radius = (count: number) => Math.max(4, 26 * Math.sqrt(count / max));
  const labelled = new Set(inside.slice(0, LABELS).map((city) => city.key));
  // Small bubbles on top of large ones.
  const drawOrder = [...inside].sort((a, b) => b.count - a.count);

  return (
    <div data-testid="events-map">
      <div className="overflow-hidden rounded-xl border border-gray-200 bg-sky-50/60">
        <svg viewBox={`0 0 ${MAP_VIEW.width} ${MAP_VIEW.height}`} className="h-auto w-full" role="group" aria-label="Map of events by city">
          <g aria-hidden="true">
            {outlines.map((country) => (
              <path key={`${country.iso}-${country.name}`} d={country.d} className="fill-white stroke-gray-300" strokeWidth={0.8} strokeLinejoin="round" />
            ))}
          </g>
          {drawOrder.map((city) => {
            const [x, y] = projectToMap(city.longitude, city.latitude);
            const r = radius(city.count);
            const active = selected === city.key || hover === city.key;
            const label = `${city.name}: ${city.count} ${city.count === 1 ? 'event' : 'events'}`;
            return (
              <g
                key={city.key}
                role="button"
                tabIndex={0}
                aria-label={label}
                aria-pressed={selected === city.key}
                className="cursor-pointer outline-none"
                onClick={() => onSelect(city)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    onSelect(city);
                  }
                }}
                onMouseEnter={() => setHover(city.key)}
                onMouseLeave={() => setHover(null)}
                onFocus={() => setHover(city.key)}
                onBlur={() => setHover(null)}
                data-testid="events-map-city"
              >
                <title>{label}</title>
                <circle cx={x} cy={y} r={r} className={active ? 'fill-primary-600/80 stroke-primary-800' : 'fill-primary-500/45 stroke-primary-700'} strokeWidth={1} />
                {(labelled.has(city.key) || active) && (
                  <text x={x} y={y - r - 3} textAnchor="middle" className="pointer-events-none fill-gray-800 text-[11px] font-medium" style={{ paintOrder: 'stroke', stroke: 'white', strokeWidth: 3 }}>
                    {city.name} {city.count}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      </div>
      {(outside.length > 0 || unplaced > 0) && (
        <div className="mt-3 flex flex-wrap items-center gap-2 text-sm text-gray-600">
          {outside.length > 0 && <span>Outside Europe:</span>}
          {outside.map((city) => (
            <button key={city.key} type="button" onClick={() => onSelect(city)} className={`rounded-full border px-3 py-1 ${selected === city.key ? 'border-primary-600 bg-primary-50 text-primary-800' : 'border-gray-300 bg-white hover:border-primary-400'}`}>
              {city.name} {city.count}
            </button>
          ))}
          {unplaced > 0 && <span className="text-gray-500">{unplaced} more {unplaced === 1 ? 'event' : 'events'} in places not on the map - see the list.</span>}
        </div>
      )}
      <p className="mt-2 text-xs text-gray-500">Pick a city to see its events. Bubble size shows the number of events.</p>
    </div>
  );
}
