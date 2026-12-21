'use client';

import { useEffect, useState } from 'react';
import { gql, useApolloClient, useQuery, useMutation } from '@apollo/client';
import { useSession } from 'next-auth/react';
import Link from 'next/link';
import { Calendar, CalendarX, List, Map as MapIcon, MapPin, Search, SlidersHorizontal, Sparkles, X } from 'lucide-react';
import { PillarHeader } from '@/components/PillarHeader';
import { SEARCH_INFO_FIELDS, SearchNotice } from '@/components/SearchNotice';
import { EVENT_RECORDING_FIELDS, EventRecordingsPlayer } from '@/components/events/EventRecordings';
import { EventsMap, type EventCity } from '@/components/events/EventsMap';
import { INSTRUMENTS, MUSIC_STYLES } from '@/lib/musicVocabulary';

const SKILL_LEVELS = ['BEGINNER', 'ELEMENTARY', 'INTERMEDIATE', 'ADVANCED', 'PROFESSIONAL'];
const SKILL_LEVEL_LABELS: Record<string, string> = {
  BEGINNER: 'Beginner', ELEMENTARY: 'Elementary', INTERMEDIATE: 'Intermediate', ADVANCED: 'Advanced', PROFESSIONAL: 'Professional',
};

const GET_EVENTS = gql`
  query GetEvents($filter: EventFilterInput, $extFilter: ExternalEventFilterInput) {
    events(filter: $filter, page: 1, limit: 20) {
      nodes {
        id slug title description type format
        city country startsAt endsAt price currency thumbnailUrl
        instruments musicStyles skillLevels
        ${EVENT_RECORDING_FIELDS}
      }
      pageInfo { totalCount }
      ${SEARCH_INFO_FIELDS}
    }
    externalEvents(filter: $extFilter, page: 1, limit: 12) {
      nodes {
        id provider title url imageUrl startsAt venueName city country
        minPrice maxPrice currency classifications attribution
        instruments musicStyles skillLevels recommendationScore attendanceXp
      }
      pageInfo { hasNextPage totalCount }
      ${SEARCH_INFO_FIELDS}
    }
  }
`;

// Further pages of the external list ("Load more"), appended below.
const EXTERNAL_PAGE_SIZE = 12;
const GET_MORE_EXTERNAL = gql`
  query GetMoreExternalEvents($extFilter: ExternalEventFilterInput, $page: Int!) {
    externalEvents(filter: $extFilter, page: $page, limit: ${EXTERNAL_PAGE_SIZE}) {
      nodes {
        id provider title url imageUrl startsAt venueName city country
        minPrice maxPrice currency classifications attribution
        instruments musicStyles skillLevels recommendationScore attendanceXp
      }
      pageInfo { hasNextPage totalCount }
    }
  }
`;

const GET_EVENT_CITIES = gql`
  query GetEventCities($filter: EventFilterInput, $extFilter: ExternalEventFilterInput) {
    eventCities(filter: $filter, extFilter: $extFilter) {
      cities { key name country latitude longitude count cities }
      unplaced
    }
  }
`;

const GET_RECOMMENDED = gql`
  query GetRecommendedExternalEvents {
    recommendedExternalEvents(limit: 4) {
      id provider title url imageUrl startsAt venueName city country
      minPrice maxPrice currency classifications attribution
      instruments musicStyles skillLevels recommendationScore attendanceXp
    }
  }
`;

// Fired when a signed-in student actually clicks through to an external
// event - upserts an ExternalEventEngagement row so it shows up as
// "recently visited" on their profile (see /profile's recently-viewed
// section). Fire-and-forget: never blocks or delays the outbound
// navigation, and a failure (e.g. a guest without a live session) is
// silently ignored rather than surfaced as a broken link.
const RECORD_EXTERNAL_EVENT_VIEW = gql`
  mutation RecordExternalEventView($id: ID!) {
    recordExternalEventView(id: $id) {
      id
      lastViewedAt
    }
  }
`;

const fallbackEvents = [
  {
    id: 'e1',
    title: 'Masterclass: Chopin Nocturnes',
    city: 'Zurich',
    startsAt: '2026-06-12T18:00:00Z',
    type: 'MASTERCLASS',
  },
  {
    id: 'e2',
    title: 'Young Artists Chamber Night',
    city: 'Basel',
    startsAt: '2026-06-19T19:30:00Z',
    type: 'CONCERT',
  },
  {
    id: 'e3',
    title: 'Ear Training Intensive Weekend',
    city: 'Geneva',
    startsAt: '2026-07-02T09:00:00Z',
    type: 'WORKSHOP',
  },
];

const TYPE_LABELS: Record<string, string> = {
  MASTERCLASS: 'Masterclass',
  CONCERT: 'Performance',
  WORKSHOP: 'Workshop',
  COMPETITION: 'Competition',
  OPEN_MIC: 'Open Mic',
  LECTURE: 'Lecture',
  OTHER: 'Event',
};

function formatDate(iso: string) {
  return new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
}

const ticketsUrl = process.env.NEXT_PUBLIC_TICKETS_URL ?? 'https://tickets.mymusic.coach';

const PROVIDER_LABELS: Record<string, string> = {
  TICKETMASTER: 'Ticketmaster',
  CLASSICTIC: 'Classictic',
};

function formatPriceRange(minPrice: number | null, maxPrice: number | null, currency: string | null) {
  if (minPrice == null && maxPrice == null) return null;
  const cur = currency ?? '';
  const amount =
    minPrice != null && maxPrice != null && minPrice !== maxPrice ? `${minPrice}–${maxPrice}` : `${minPrice ?? maxPrice}`;
  return cur ? `${cur} ${amount}` : amount;
}

function ExternalEventCard({ ext, onView }: { ext: any; onView?: (id: string) => void }) {
  return (
    <a
      href={ext.url}
      target="_blank"
      rel="sponsored noopener noreferrer"
      onClick={() => onView?.(ext.id)}
      className="card flex flex-col overflow-hidden p-0 transition hover:-translate-y-0.5 hover:border-primary-300"
    >
      {/* Every card gets the same picture area: the API crops each picture
          to this 40:21 shape (lib/eventImages.ts), and an event without one
          gets a plain panel instead of a shorter card. */}
      {ext.imageUrl ? (
        <img src={`/api/events/external/${encodeURIComponent(ext.id)}/image`} alt="" loading="lazy" className="aspect-[40/21] w-full bg-gray-100 object-cover" />
      ) : (
        <div aria-hidden="true" className="flex aspect-[40/21] w-full items-center justify-center bg-primary-50 text-primary-300">
          <Calendar className="h-10 w-10" />
        </div>
      )}
      <div className="flex flex-1 flex-col p-4">
        <span className="mb-1 inline-block w-fit rounded-full bg-gray-100 px-2 py-0.5 text-xs font-medium text-gray-600">
          via {PROVIDER_LABELS[ext.provider] ?? ext.provider}
        </span>
        <div className="mb-2 flex flex-wrap gap-1.5">
          {typeof ext.recommendationScore === 'number' && (
            <span className="rounded-full bg-amber-50 px-2 py-0.5 text-xs font-semibold text-amber-700">
              {ext.recommendationScore}/10 match
            </span>
          )}
          {typeof ext.attendanceXp === 'number' && (
            <span className="rounded-full bg-primary-50 px-2 py-0.5 text-xs font-semibold text-primary-700">
              +{ext.attendanceXp} XP after evaluation
            </span>
          )}
        </div>
        <h3 className="font-semibold leading-snug">{ext.title}</h3>
        <p className="mt-1 text-sm text-gray-600">
          {[ext.city ?? ext.venueName, formatDate(ext.startsAt)].filter(Boolean).join(' · ')}
        </p>
        {(ext.instruments?.length > 0 || ext.musicStyles?.length > 0) && (
          <div className="mt-2 flex flex-wrap gap-1">
            {[...(ext.instruments ?? []), ...(ext.musicStyles ?? [])].slice(0, 3).map((tag: string) => (
              <span key={tag} className="rounded-full bg-primary-50 px-2 py-0.5 text-xs text-primary-700">{tag}</span>
            ))}
          </div>
        )}
        {formatPriceRange(ext.minPrice, ext.maxPrice, ext.currency) && (
          <p className="mt-1 text-sm font-medium text-gray-800">{formatPriceRange(ext.minPrice, ext.maxPrice, ext.currency)}</p>
        )}
        <p className="mt-auto pt-3 text-xs text-gray-400">{ext.attribution}</p>
      </div>
    </a>
  );
}

export default function EventsPage() {
  const liveApiEnabled = process.env.NEXT_PUBLIC_ENABLE_LIVE_API === 'true';
  const { data: session } = useSession();

  const [search, setSearch] = useState('');
  const [instrument, setInstrument] = useState('');
  const [musicStyle, setMusicStyle] = useState('');
  const [skillLevel, setSkillLevel] = useState('');
  const [fromDate, setFromDate] = useState('');
  const [showFilters, setShowFilters] = useState(false);
  const [view, setView] = useState<'list' | 'map'>('list');
  // Cities picked on the map, like filters: several at once, each removable;
  // both lists narrow to their listings' names.
  const [pickedCities, setPickedCities] = useState<EventCity[]>([]);
  const toggleCity = (picked: EventCity) =>
    setPickedCities((current) => (current.some((entry) => entry.key === picked.key) ? current.filter((entry) => entry.key !== picked.key) : [...current, picked]));
  const removeCity = (key: string) => setPickedCities((current) => current.filter((entry) => entry.key !== key));
  const cityNames = pickedCities.map((entry) => entry.name);
  const citiesText = cityNames.length > 1 ? `${cityNames.slice(0, -1).join(', ')} and ${cityNames[cityNames.length - 1]}` : cityNames[0] ?? '';
  // Computed once per page load, not on every render: `new Date()` differs
  // by milliseconds each call, which Apollo would otherwise see as changed
  // query variables on every render and refetch accordingly.
  const [now] = useState(() => new Date().toISOString());

  const hasActiveFilters = Boolean(search || instrument || musicStyle || skillLevel || fromDate || pickedCities.length);
  const minDate = fromDate ? new Date(fromDate).toISOString() : now;
  const baseFilter = {
    search: search || undefined,
    instrument: instrument || undefined,
    musicStyle: musicStyle || undefined,
    skillLevel: skillLevel || undefined,
    minDate,
  };
  // The map counts every city under the other filters; the lists also
  // narrow to the cities picked.
  const mapFilter = baseFilter;
  const sharedFilter = pickedCities.length ? { ...baseFilter, cities: [...new Set(pickedCities.flatMap((entry) => entry.cities))] } : baseFilter;

  const { data, loading, error } = useQuery(GET_EVENTS, {
    variables: { filter: sharedFilter, extFilter: sharedFilter },
    skip: !liveApiEnabled,
  });
  // "Load more": later pages of the external list, kept apart from the first
  // page and reset whenever the filters change.
  const client = useApolloClient();
  const filterKey = JSON.stringify(sharedFilter);
  const [more, setMore] = useState<{ key: string; nodes: any[]; page: number; hasNextPage: boolean | null }>({ key: filterKey, nodes: [], page: 1, hasNextPage: null });
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState('');
  useEffect(() => {
    setMore({ key: filterKey, nodes: [], page: 1, hasNextPage: null });
    setMoreError('');
  }, [filterKey]);
  async function loadMore() {
    setLoadingMore(true);
    setMoreError('');
    try {
      const page = more.page + 1;
      const result = await client.query({ query: GET_MORE_EXTERNAL, variables: { extFilter: sharedFilter, page } });
      const next = result.data.externalEvents;
      setMore((current) => (current.key !== filterKey ? current : { key: filterKey, nodes: [...current.nodes, ...next.nodes], page, hasNextPage: next.pageInfo.hasNextPage }));
    } catch {
      setMoreError('More events could not be loaded - please try again.');
    } finally {
      setLoadingMore(false);
    }
  }
  const { data: citiesData, loading: citiesLoading } = useQuery(GET_EVENT_CITIES, {
    variables: { filter: mapFilter, extFilter: mapFilter },
    skip: !liveApiEnabled || view !== 'map',
  });
  const { data: recommendedData } = useQuery(GET_RECOMMENDED, { skip: !liveApiEnabled || !session });
  const [recordExternalEventView] = useMutation(RECORD_EXTERNAL_EVENT_VIEW);
  // Signed-out visitors can still browse and click through to external
  // events (no engagement/"recently visited" tracking for them, since
  // there's no profile to attach it to) - recordExternalEventView requires
  // auth, so only wire the click handler when there's a live session.
  const handleExternalEventView =
    liveApiEnabled && session
      ? (id: string) => {
          recordExternalEventView({ variables: { id } }).catch(() => {});
        }
      : undefined;

  // Fallback demo data is only for when the live API genuinely can't be
  // reached (disabled in this environment, or the query errored) - a
  // successful query that legitimately found zero published events must
  // render an honest empty state below, not three fake events with a real
  // "Buy Ticket" button.
  const usingFallback = !liveApiEnabled || Boolean(error);
  const events: any[] = usingFallback ? fallbackEvents : data?.events?.nodes ?? [];
  const firstExternal: any[] = data?.externalEvents?.nodes ?? [];
  const extraExternal = more.key === filterKey ? more.nodes : [];
  const externalEvents: any[] = [...firstExternal, ...extraExternal.filter((node) => !firstExternal.some((first) => first.id === node.id))];
  const hasMoreExternal = more.key === filterKey && more.hasNextPage !== null ? more.hasNextPage : Boolean(data?.externalEvents?.pageInfo?.hasNextPage);
  // Bookable events found, both lists (the API counts upcoming ones only).
  const totalFound = usingFallback ? null : (data?.events?.pageInfo?.totalCount ?? 0) + (data?.externalEvents?.pageInfo?.totalCount ?? 0);
  const recommended: any[] = recommendedData?.recommendedExternalEvents ?? [];
  // Both lists searched the same text: "only similar words" when neither
  // has an exact match, and one "did you mean" for the page.
  const nativeSearch = data?.events?.search;
  const externalSearch = data?.externalEvents?.search;
  const exactHits = (info: any, count: number) => Boolean(info && !info.fuzzy && count > 0);
  const searchInfo = nativeSearch || externalSearch
    ? {
        fuzzy: Boolean(nativeSearch?.fuzzy || externalSearch?.fuzzy)
          && !exactHits(nativeSearch, events.length) && !exactHits(externalSearch, externalEvents.length),
        // The external list has far more words to suggest from.
        suggestion: events.length + externalEvents.length >= 3 && !nativeSearch?.fuzzy && !externalSearch?.fuzzy
          ? null
          : externalSearch?.suggestion ?? nativeSearch?.suggestion ?? null,
      }
    : null;

  function clearFilters() {
    setSearch(''); setInstrument(''); setMusicStyle(''); setSkillLevel(''); setFromDate(''); setPickedCities([]);
  }

  return (
    <main className="px-6 py-16">
      <section className="mx-auto max-w-6xl">
        <div className="mb-10">
          <PillarHeader pillar="events" title="Concerts, Workshops and Masterclasses">
            Discover concerts, masterclasses, festivals and workshops near you and around the world.
          </PillarHeader>
        </div>

        {!liveApiEnabled && (
          <p className="mb-4 rounded-lg border border-sky-200 bg-sky-50 px-4 py-3 text-sm text-sky-800">
            Live API is disabled in this environment. Showing sample event data.
          </p>
        )}
        {error && liveApiEnabled && (
          <p className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
            Live API is currently unavailable. Showing sample event data.
          </p>
        )}

        {/* Recommended for you */}
        {recommended.length > 0 && (
          <div className="mb-12">
            <div className="mb-2 flex items-center gap-2">
              <Sparkles className="h-5 w-5 text-primary-600" />
              <h2 className="text-2xl font-bold">Recommended for you</h2>
            </div>
            <p className="mb-6 max-w-3xl text-sm text-gray-600">
              Matched to your instruments and music styles.
            </p>
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              {recommended.map((ext) => <ExternalEventCard key={ext.id} ext={ext} onView={handleExternalEventView} />)}
            </div>
          </div>
        )}

        {/* Search + filters */}
        {!usingFallback && (
          <div className="mb-8">
            <div className="flex gap-3">
              <div className="relative flex-1">
                <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
                <input
                  type="text"
                  placeholder="Search events..."
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  className="input w-full pl-10"
                />
              </div>
              {/* A bare <input type="date"> shows no hint of its purpose
                  until it's clicked open in some browsers (no visible
                  placeholder text for date inputs) - a permanent "From"
                  label removes the guesswork instead of relying on that. */}
              <div className="flex w-48 shrink-0 items-center gap-2 rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm shadow-sm focus-within:border-primary-500 focus-within:ring-1 focus-within:ring-primary-500">
                <Calendar className="h-4 w-4 shrink-0 text-gray-400" />
                <span className="shrink-0 text-gray-500">From</span>
                <input
                  type="date"
                  value={fromDate}
                  onChange={(e) => setFromDate(e.target.value)}
                  className="w-full min-w-0 border-0 bg-transparent p-0 text-sm text-gray-900 focus:outline-none focus:ring-0"
                  aria-label="From date"
                />
              </div>
              <button
                onClick={() => setShowFilters(!showFilters)}
                className={`flex items-center gap-2 rounded-lg border px-4 py-2 text-sm font-medium transition-colors ${
                  showFilters ? 'border-primary-500 bg-primary-50 text-primary-700' : 'border-gray-200 text-gray-600 hover:bg-gray-50'
                }`}
              >
                <SlidersHorizontal className="h-4 w-4" /> Filters
                {hasActiveFilters && (
                  <span className="flex h-5 w-5 items-center justify-center rounded-full bg-primary-600 text-xs text-white">
                    {[instrument, musicStyle, skillLevel, fromDate].filter(Boolean).length}
                  </span>
                )}
              </button>
            </div>
            <SearchNotice info={searchInfo} onSuggestion={setSearch} className="mt-3" />

            {showFilters && (
              <div className="mt-4 space-y-4 rounded-lg border border-gray-200 bg-white p-4">
                <div>
                  <label className="mb-2 block text-xs font-semibold uppercase text-gray-500">Instrument</label>
                  <div className="flex flex-wrap gap-2">
                    <button onClick={() => setInstrument('')} className={`rounded-full border px-3 py-1 text-sm transition-colors ${!instrument ? 'border-primary-500 bg-primary-50 text-primary-700 font-medium' : 'border-gray-200 text-gray-600 hover:border-primary-300'}`}>All</button>
                    {INSTRUMENTS.map((inst) => (
                      <button key={inst} onClick={() => setInstrument(instrument === inst ? '' : inst)} className={`rounded-full border px-3 py-1 text-sm transition-colors ${instrument === inst ? 'border-primary-500 bg-primary-50 text-primary-700 font-medium' : 'border-gray-200 text-gray-600 hover:border-primary-300'}`}>{inst}</button>
                    ))}
                  </div>
                </div>
                <div>
                  <label className="mb-2 block text-xs font-semibold uppercase text-gray-500">Category of music</label>
                  <div className="flex flex-wrap gap-2">
                    <button onClick={() => setMusicStyle('')} className={`rounded-full border px-3 py-1 text-sm transition-colors ${!musicStyle ? 'border-primary-500 bg-primary-50 text-primary-700 font-medium' : 'border-gray-200 text-gray-600 hover:border-primary-300'}`}>All</button>
                    {MUSIC_STYLES.map((style) => (
                      <button key={style} onClick={() => setMusicStyle(musicStyle === style ? '' : style)} className={`rounded-full border px-3 py-1 text-sm transition-colors ${musicStyle === style ? 'border-primary-500 bg-primary-50 text-primary-700 font-medium' : 'border-gray-200 text-gray-600 hover:border-primary-300'}`}>{style}</button>
                    ))}
                  </div>
                </div>
                <div>
                  <label className="mb-2 block text-xs font-semibold uppercase text-gray-500">Level</label>
                  <div className="flex flex-wrap gap-2">
                    <button onClick={() => setSkillLevel('')} className={`rounded-full border px-3 py-1 text-sm transition-colors ${!skillLevel ? 'border-primary-500 bg-primary-50 text-primary-700 font-medium' : 'border-gray-200 text-gray-600 hover:border-primary-300'}`}>All</button>
                    {SKILL_LEVELS.map((level) => (
                      <button key={level} onClick={() => setSkillLevel(skillLevel === level ? '' : level)} className={`rounded-full border px-3 py-1 text-sm transition-colors ${skillLevel === level ? 'border-primary-500 bg-primary-50 text-primary-700 font-medium' : 'border-gray-200 text-gray-600 hover:border-primary-300'}`}>{SKILL_LEVEL_LABELS[level]}</button>
                    ))}
                  </div>
                </div>
                {hasActiveFilters && (
                  <button onClick={clearFilters} className="flex items-center gap-1 text-sm text-primary-600 hover:text-primary-800">
                    <X className="h-4 w-4" /> Clear all filters
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {/* Native events on MyMusic.Coach - skip this heading/empty-state
            entirely once loading settles with zero native events but real
            external events to show below (this dev environment has 1000+
            Ticketmaster listings and zero teacher-published native events
            yet): the external section becomes the primary "Upcoming
            Events" list instead of the page looking empty/broken behind a
            "check back soon" wall. */}
        {/* The line stays while a new count loads (picking a city on the map
            reloads it): if it disappeared, the map below jumped up and back,
            which Safari showed as a white flash. */}
        {!usingFallback && (loading || totalFound !== null) && (
          <p className="mb-6 min-h-[1.25rem] text-sm text-gray-600" role="status" data-testid="events-found">
            {loading || totalFound === null
              ? `Counting events${citiesText ? ` in ${citiesText}` : ''}…`
              : <>
            {totalFound === 0
              ? (hasActiveFilters ? 'No events found' : 'No upcoming events')
              : `${totalFound.toLocaleString('en')} ${totalFound === 1 ? 'event' : 'events'} ${hasActiveFilters ? 'found' : 'coming up'}`}
            {search && totalFound > 0 ? ` for “${search}”` : ''}
            {citiesText ? ` in ${citiesText}` : ''}
            {view === 'list' && totalFound > events.length + externalEvents.length ? ` · showing ${(events.length + externalEvents.length).toLocaleString('en')}` : ''}
              </>}
          </p>
        )}

        {!usingFallback && (
          <div className="mb-6 flex flex-wrap items-center gap-3">
            <div className="inline-flex rounded-lg border border-gray-300 bg-white p-0.5" role="group" aria-label="Show events as">
              <button type="button" onClick={() => setView('list')} aria-pressed={view === 'list'} className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm ${view === 'list' ? 'bg-primary-600 text-white' : 'text-gray-700 hover:bg-gray-50'}`}>
                <List className="h-4 w-4" /> List
              </button>
              <button type="button" onClick={() => setView('map')} aria-pressed={view === 'map'} className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm ${view === 'map' ? 'bg-primary-600 text-white' : 'text-gray-700 hover:bg-gray-50'}`} data-testid="events-view-map">
                <MapIcon className="h-4 w-4" /> Map
              </button>
            </div>
            {pickedCities.map((entry) => (
              <span key={entry.key} className="inline-flex items-center gap-1 rounded-full bg-primary-50 px-3 py-1 text-sm text-primary-800" data-testid="events-city">
                <MapPin className="h-3.5 w-3.5" /> {entry.name}
                <button type="button" onClick={() => removeCity(entry.key)} aria-label={`Remove the city filter ${entry.name}`} className="ml-1 rounded-full hover:text-primary-950"><X className="h-3.5 w-3.5" /></button>
              </span>
            ))}
            {pickedCities.length > 1 && (
              <button type="button" onClick={() => setPickedCities([])} className="text-sm text-gray-600 underline hover:text-gray-900" data-testid="events-cities-clear">All cities</button>
            )}
            {view === 'map' && pickedCities.length > 0 && (
              <button type="button" onClick={() => setView('list')} className="btn-primary px-3 py-1.5 text-sm" data-testid="events-show-list">
                Show {totalFound > 0 ? `${totalFound.toLocaleString('en')} ` : ''}{totalFound === 1 ? 'event' : 'events'}
              </button>
            )}
          </div>
        )}

        {view === 'map' && !usingFallback && (
          citiesLoading && !citiesData ? (
            <div className="h-72 animate-pulse rounded-xl bg-gray-100" />
          ) : (
            <EventsMap
              cities={citiesData?.eventCities?.cities ?? []}
              unplaced={citiesData?.eventCities?.unplaced ?? 0}
              selected={pickedCities.map((entry) => entry.key)}
              onSelect={toggleCity}
            />
          )
        )}

        {view === 'list' && (<>

        {(loading || events.length > 0 || externalEvents.length === 0) && (
          <>
            <h2 className="mb-4 text-2xl font-bold">Upcoming Events</h2>
            {loading ? (
              <div className="space-y-4">
                {[1, 2, 3].map((i) => (
                  <div key={i} className="card p-6 animate-pulse">
                    <div className="h-5 w-2/3 rounded bg-gray-200 mb-2" />
                    <div className="h-4 w-1/3 rounded bg-gray-200" />
                  </div>
                ))}
              </div>
            ) : events.length > 0 ? (
              <div className="space-y-4">
                {events.map((eventItem) => (
                  <article key={eventItem.id} className="card card-linked p-6 sm:flex sm:items-start sm:justify-between sm:gap-6" data-testid="event-card">
                    <div className="min-w-0 flex-1">
                      <h2 className="text-xl font-semibold">{eventItem.title}</h2>
                      <p className="mt-1 text-sm text-gray-600">
                        {eventItem.city} · {formatDate(eventItem.startsAt)}
                      </p>
                      <p className="mt-2 inline-block rounded-full bg-primary-50 px-2 py-1 text-xs font-medium text-primary-700">
                        {TYPE_LABELS[eventItem.type] ?? eventItem.type}
                      </p>
                      {eventItem.recordings?.length > 0 && <div className="card-above"><EventRecordingsPlayer recordings={eventItem.recordings} /></div>}
                    </div>
                    <a
                      href={`${ticketsUrl}/mymusic-coach/`}
                      target="_blank"
                      rel="noopener"
                      className="btn-primary stretched-link mt-4 sm:mt-0"
                      aria-label={`Buy tickets for ${eventItem.title}`}
                    >
                      Buy Ticket
                    </a>
                  </article>
                ))}
              </div>
            ) : (
              <div className="py-16 text-center">
                <CalendarX className="mx-auto mb-4 h-12 w-12 text-gray-300" />
                <p className="text-gray-500">
                  {hasActiveFilters ? 'No events match your filters.' : 'No upcoming events published yet — check back soon.'}
                </p>
                {hasActiveFilters && (
                  <button onClick={clearFilters} className="mt-2 text-sm text-primary-600 hover:text-primary-800">Clear filters</button>
                )}
              </div>
            )}
          </>
        )}

        {externalEvents.length > 0 && (
          <div className={events.length > 0 ? 'mt-16' : ''}>
            <h2 className="mb-2 text-2xl font-bold">
              {events.length > 0 ? 'More events via external listings' : 'Upcoming Events'}
            </h2>
            <p className="mb-6 max-w-3xl text-sm text-gray-600">
              Discovered from external listings — purchase happens on the provider&rsquo;s own site.
            </p>
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
              {externalEvents.map((ext) => <ExternalEventCard key={ext.id} ext={ext} onView={handleExternalEventView} />)}
            </div>
            {hasMoreExternal && (
              <div className="mt-8 flex flex-col items-center gap-2">
                <button type="button" onClick={loadMore} disabled={loadingMore} className="btn-secondary" data-testid="events-load-more">
                  {loadingMore ? 'Loading…' : 'Load more events'}
                </button>
                {moreError && <p className="text-sm text-red-700" role="alert">{moreError}</p>}
              </div>
            )}
          </div>
        )}

        </>)}

        <div className="mt-12">
          <Link href="/courses" className="btn-secondary">
            Improve Before Your Next Event
          </Link>
        </div>
      </section>
    </main>
  );
}
