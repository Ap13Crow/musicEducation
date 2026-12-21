'use client';

import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { Maximize2, Minus, Plus } from 'lucide-react';
import { MAP_VIEW, OUTLINES_URL, onMap, projectToMap } from './europeMap.generated';

// The events map (user decision 2026-12-20): a statistical map as an entry
// point to search, not navigation. Europe's outlines are a vector graphic
// from our own site (Natural Earth, public domain - no tiles, no map
// service), loaded when the map is opened; each city is a bubble sized by
// its number of bookable events. Picking cities filters the list, several
// at once (picking again removes one). Cities
// outside the map are chips below.
//
// Zoom (for small cities, above all on phones): the + and - buttons, a
// pinch, a double tap or double click, or Ctrl/trackpad pinch on a desktop;
// drag to move a zoomed map. A plain scroll wheel or swipe still scrolls
// the page. Labels, bubbles and touch targets keep their size on screen.

export type EventCity = { key: string; name: string; country: string; latitude: number; longitude: number; count: number; cities: string[] };

// The largest cities in view are named; fewer on a narrow screen.
const LABELS = 14;
const LABELS_NARROW = 6;
const MAX_ZOOM = 8;
const DOUBLE_TAP_MS = 300;
const DRAG_PX = 6;

type Outline = { iso: string; name: string; d: string };
type View = { x: number; y: number; w: number };

const FULL: View = { x: 0, y: 0, w: MAP_VIEW.width };
const ASPECT = MAP_VIEW.height / MAP_VIEW.width;

// Zoom by `factor` around the map point (cx, cy), kept inside the map.
function zoomView(view: View, factor: number, cx: number, cy: number): View {
  const w = Math.min(MAP_VIEW.width, Math.max(MAP_VIEW.width / MAX_ZOOM, view.w / factor));
  const k = w / view.w;
  return clampView({ x: cx - (cx - view.x) * k, y: cy - (cy - view.y) * k, w });
}
function clampView(view: View): View {
  const h = view.w * ASPECT;
  return { w: view.w, x: Math.min(Math.max(0, view.x), MAP_VIEW.width - view.w), y: Math.min(Math.max(0, view.y), MAP_VIEW.height - h) };
}

// The country outlines never change after loading: kept out of the hover
// re-renders, so hovering a city does not repaint them (Safari flashed the
// map white when a hovered city's label was added next to them).
const Outlines = memo(function Outlines({ outlines, unit }: { outlines: Outline[]; unit: number }) {
  return (
    <g aria-hidden="true">
      {outlines.map((country) => (
        <path key={`${country.iso}-${country.name}`} d={country.d} className="fill-white stroke-gray-300" strokeWidth={0.8 * unit} strokeLinejoin="round" />
      ))}
    </g>
  );
});

export function EventsMap({ cities, unplaced, selected, onSelect }: { cities: EventCity[]; unplaced: number; selected: string[]; onSelect(city: EventCity): void }) {
  const [hover, setHover] = useState<string | null>(null);
  const isSelected = (key: string) => selected.includes(key);
  const [outlines, setOutlines] = useState<Outline[]>([]);
  const [view, setView] = useState<View>(FULL);
  const box = useRef<HTMLDivElement>(null);
  const svg = useRef<SVGSVGElement>(null);
  // Map units per screen pixel at the full view; `unit` below adds the zoom,
  // so labels and touch targets keep their size on screen.
  const [baseUnit, setBaseUnit] = useState(1);
  useEffect(() => {
    const element = box.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => {
      const width = entry.contentRect.width;
      if (width > 0) setBaseUnit(MAP_VIEW.width / width);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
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

  const zoom = view.w / MAP_VIEW.width;
  const unit = baseUnit * zoom;
  const zoomed = zoom < 0.999;

  // ── Gestures ──────────────────────────────────────────────────────────────
  const toMap = (clientX: number, clientY: number, current: View): [number, number] => {
    const rect = svg.current!.getBoundingClientRect();
    return [current.x + ((clientX - rect.left) / rect.width) * current.w, current.y + ((clientY - rect.top) / rect.height) * current.w * ASPECT];
  };
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const gesture = useRef<{ start: View; points: Array<{ x: number; y: number }>; moved: boolean } | null>(null);
  const lastTap = useRef<{ time: number; x: number; y: number } | null>(null);
  const suppressClick = useRef(false);

  const beginGesture = () => {
    gesture.current = { start: view, points: [...pointers.current.values()], moved: false };
  };
  const onPointerDown = (event: React.PointerEvent<SVGSVGElement>) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    suppressClick.current = false;
    beginGesture();
  };
  const onPointerMove = (event: React.PointerEvent<SVGSVGElement>) => {
    if (!pointers.current.has(event.pointerId) || !gesture.current) return;
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    const { start, points } = gesture.current;
    const now = [...pointers.current.values()];
    if (now.length >= 2 && points.length >= 2) {
      // Pinch: zoom around the first midpoint, follow the fingers.
      const distance = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y) || 1;
      const factor = distance(now[0], now[1]) / distance(points[0], points[1]);
      const [cx, cy] = toMap((points[0].x + points[1].x) / 2, (points[0].y + points[1].y) / 2, start);
      const next = zoomView(start, factor, cx, cy);
      const rect = svg.current!.getBoundingClientRect();
      const dx = ((now[0].x + now[1].x - points[0].x - points[1].x) / 2 / rect.width) * next.w;
      const dy = ((now[0].y + now[1].y - points[0].y - points[1].y) / 2 / rect.height) * next.w * ASPECT;
      gesture.current.moved = true;
      setView(clampView({ ...next, x: next.x - dx, y: next.y - dy }));
      return;
    }
    if (now.length !== 1 || points.length !== 1) return;
    const dxPx = now[0].x - points[0].x;
    const dyPx = now[0].y - points[0].y;
    if (!gesture.current.moved && Math.hypot(dxPx, dyPx) < DRAG_PX) return;
    if (!zoomed) return; // at full view a swipe scrolls the page
    gesture.current.moved = true;
    const rect = svg.current!.getBoundingClientRect();
    setView(clampView({ ...start, x: start.x - (dxPx / rect.width) * start.w, y: start.y - (dyPx / rect.height) * start.w * ASPECT }));
  };
  const onPointerUp = (event: React.PointerEvent<SVGSVGElement>) => {
    if (!pointers.current.has(event.pointerId)) return;
    pointers.current.delete(event.pointerId);
    const moved = gesture.current?.moved ?? false;
    if (moved) suppressClick.current = true;
    if (pointers.current.size > 0) {
      beginGesture(); // one finger left after a pinch: carry on from here
      if (gesture.current) gesture.current.moved = true;
      return;
    }
    gesture.current = null;
    // Double tap (touch) zooms in at the finger; on the largest zoom, back out.
    if (event.pointerType === 'touch' && !moved) {
      const tap = { time: event.timeStamp, x: event.clientX, y: event.clientY };
      const previous = lastTap.current;
      if (previous && tap.time - previous.time < DOUBLE_TAP_MS && Math.hypot(tap.x - previous.x, tap.y - previous.y) < 30) {
        lastTap.current = null;
        suppressClick.current = true;
        const [cx, cy] = toMap(tap.x, tap.y, view);
        setView(zoom <= 1 / MAX_ZOOM + 0.001 ? FULL : zoomView(view, 2, cx, cy));
      } else lastTap.current = tap;
    }
  };
  // Ctrl + wheel and trackpad pinch zoom; a plain wheel scrolls the page.
  useEffect(() => {
    const element = svg.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey) return;
      event.preventDefault();
      setView((current) => {
        const rect = element.getBoundingClientRect();
        const cx = current.x + ((event.clientX - rect.left) / rect.width) * current.w;
        const cy = current.y + ((event.clientY - rect.top) / rect.height) * current.w * ASPECT;
        return zoomView(current, Math.exp(-event.deltaY / 200), cx, cy);
      });
    };
    element.addEventListener('wheel', onWheel, { passive: false });
    return () => element.removeEventListener('wheel', onWheel);
  }, []);
  const zoomButton = (factor: number) => setView((current) => zoomView(current, factor, current.x + current.w / 2, current.y + (current.w * ASPECT) / 2));
  const pick = (city: EventCity) => {
    if (suppressClick.current) return;
    onSelect(city);
  };

  // ── Cities ────────────────────────────────────────────────────────────────
  const { inside, outside, max } = useMemo(() => {
    const inside = cities.filter((city) => onMap(city.longitude, city.latitude));
    return { inside, outside: cities.filter((city) => !onMap(city.longitude, city.latitude)), max: Math.max(1, ...cities.map((city) => city.count)) };
  }, [cities]);
  // Area proportional to the count, scaled with the zoom so neighbours
  // separate; small cities stay clickable.
  const radius = (count: number) => Math.max(4 * unit, 26 * Math.sqrt(count / max) * Math.sqrt(zoom));
  const placed = inside.map((city) => ({ city, xy: projectToMap(city.longitude, city.latitude) }));
  const inView = placed.filter(({ xy: [x, y] }) => x >= view.x && x <= view.x + view.w && y >= view.y && y <= view.y + view.w * ASPECT);
  const narrow = baseUnit > 1.2;
  const labelled = new Set(inView.slice(0, (narrow ? LABELS_NARROW : LABELS) * (zoomed ? 2 : 1)).map(({ city }) => city.key));
  // Small bubbles on top of large ones.
  const drawOrder = [...placed].sort((a, b) => b.city.count - a.city.count);
  const fontSize = 11 * unit;

  const buttonClass = 'flex h-9 w-9 items-center justify-center rounded-lg border border-gray-300 bg-white text-gray-700 shadow-sm hover:bg-gray-50 disabled:opacity-40';
  return (
    <div data-testid="events-map" className="mx-auto w-full max-w-2xl">
      {/* "only light": Safari 27.3's Adaptive Dark Mode recolours light pages
          when it paints them, and dropped that on the map once a city was
          picked (dark map turned white). "only" is the standard opt-out, so
          the map keeps one set of colours; plain "light" does not opt out. */}
      {/* No tap highlight or long-press callout: iPhone Safari grey-flashed
          the whole map (it carries the touch handlers) on every tap. */}
      <div ref={box} className="relative overflow-hidden rounded-xl border border-gray-200 bg-sky-50/60 [color-scheme:only_light] [-webkit-tap-highlight-color:transparent] [-webkit-touch-callout:none]">
        <svg
          ref={svg}
          viewBox={`${view.x} ${view.y} ${view.w} ${view.w * ASPECT}`}
          className="block h-auto max-h-[70vh] w-full select-none"
          style={{ touchAction: zoomed ? 'none' : 'pan-y' }}
          role="group"
          aria-label="Map of events by city"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onDoubleClick={(event) => {
            if ((event.nativeEvent as PointerEvent).pointerType === 'touch') return;
            const [cx, cy] = toMap(event.clientX, event.clientY, view);
            setView(zoomView(view, event.shiftKey ? 0.5 : 2, cx, cy));
          }}
        >
          <Outlines outlines={outlines} unit={unit} />
          {drawOrder.map(({ city, xy: [x, y] }) => {
            const r = radius(city.count);
            const active = isSelected(city.key) || hover === city.key;
            const label = `${city.name}: ${city.count} ${city.count === 1 ? 'event' : 'events'}`;
            return (
              <g
                key={city.key}
                role="button"
                tabIndex={0}
                aria-label={label}
                aria-pressed={isSelected(city.key)}
                className="cursor-pointer outline-none"
                onClick={() => pick(city)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    onSelect(city);
                  }
                }}
                onMouseEnter={() => setHover(city.key)}
                onMouseLeave={() => setHover((current) => (current === city.key ? null : current))}
                onFocus={() => setHover(city.key)}
                onBlur={() => setHover((current) => (current === city.key ? null : current))}
                data-testid="events-map-city"
              >
                {/* An invisible larger target for fingers on small bubbles. */}
                <circle cx={x} cy={y} r={Math.max(r, 11 * unit)} fill="transparent" />
                <circle cx={x} cy={y} r={r} className={active ? 'fill-primary-600/80 stroke-primary-800' : 'fill-primary-500/45 stroke-primary-700'} strokeWidth={unit} />
              </g>
            );
          })}
          {/* Names in one layer on top: always present, never inserted on
              hover, and not covered by other bubbles. */}
          <g aria-hidden="true" className="pointer-events-none">
            {drawOrder.map(({ city, xy: [x, y] }) => {
              const shown = labelled.has(city.key) || isSelected(city.key) || hover === city.key;
              return (
                <text
                  key={city.key}
                  x={x}
                  y={y - radius(city.count) - 3 * unit}
                  textAnchor="middle"
                  visibility={shown ? 'visible' : 'hidden'}
                  className="fill-gray-800 font-medium"
                  style={{ fontSize, paintOrder: 'stroke', stroke: 'white', strokeWidth: 3 * unit }}
                  data-testid="events-map-label"
                >
                  {city.name} {city.count}
                </text>
              );
            })}
          </g>
        </svg>
        <div className="absolute right-2 top-2 flex flex-col gap-1">
          <button type="button" onClick={() => zoomButton(2)} disabled={zoom <= 1 / MAX_ZOOM + 0.001} className={buttonClass} aria-label="Zoom in" data-testid="events-map-zoom-in">
            <Plus className="h-4 w-4" />
          </button>
          <button type="button" onClick={() => zoomButton(0.5)} disabled={!zoomed} className={buttonClass} aria-label="Zoom out" data-testid="events-map-zoom-out">
            <Minus className="h-4 w-4" />
          </button>
          {zoomed && (
            <button type="button" onClick={() => setView(FULL)} className={buttonClass} aria-label="Show all of Europe" data-testid="events-map-reset">
              <Maximize2 className="h-4 w-4" />
            </button>
          )}
        </div>
      </div>
      {(outside.length > 0 || unplaced > 0) && (
        <div className="mt-3 flex flex-wrap items-center gap-2 text-sm text-gray-600">
          {outside.length > 0 && <span>Outside Europe:</span>}
          {outside.map((city) => (
            <button key={city.key} type="button" onClick={() => onSelect(city)} className={`rounded-full border px-3 py-1 ${isSelected(city.key) ? 'border-primary-600 bg-primary-50 text-primary-800' : 'border-gray-300 bg-white hover:border-primary-400'}`}>
              {city.name} {city.count}
            </button>
          ))}
          {unplaced > 0 && <span className="text-gray-500">{unplaced} more {unplaced === 1 ? 'event' : 'events'} in places not on the map - see the list.</span>}
        </div>
      )}
      <p className="mt-2 text-center text-xs text-gray-500">
        Pick one or more cities; pick again to remove one. Bubble size shows the number of events. Zoom with + and -, a pinch or a double tap; drag to move.
      </p>
    </div>
  );
}
