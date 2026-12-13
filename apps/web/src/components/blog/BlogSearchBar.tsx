'use client';

import { useEffect, useRef, useState } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { Search, SlidersHorizontal, X } from 'lucide-react';

// The same search field, Filters button and filter panel as Teachers, Events
// and Library. The page itself renders on the server from the address, so
// every search and filter is a shareable link and readable without script.

const KINDS = [{ id: 'ARTICLE', label: 'Articles' }, { id: 'POST', label: 'Posts' }];

const chip = (active: boolean) =>
  `rounded-full border px-3 py-1 text-sm transition-colors ${active ? 'border-primary-500 bg-primary-50 text-primary-700 font-medium' : 'border-gray-200 text-gray-600 hover:border-primary-300'}`;

export function BlogSearchBar({ categories }: { categories: { id: string; label: string }[] }) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const [query, setQuery] = useState(params.get('q') ?? '');
  const category = params.get('category') ?? '';
  const kind = params.get('kind') ?? '';
  const tag = params.get('tag') ?? '';
  const activeFilters = [category, kind, tag].filter(Boolean).length;
  const [showFilters, setShowFilters] = useState(activeFilters > 0);

  const go = (change: Record<string, string>) => {
    const next = new URLSearchParams(params.toString());
    for (const [key, value] of Object.entries(change)) {
      if (value) next.set(key, value); else next.delete(key);
    }
    next.delete('page');
    const search = next.toString();
    router.replace(search ? `${pathname}?${search}` : pathname, { scroll: false });
  };

  // Results follow the typing, like the other searches (debounced).
  const first = useRef(true);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    const timer = setTimeout(() => { if (query.trim() !== (params.get('q') ?? '')) go({ q: query.trim() }); }, 300);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query]);

  return (
    <div className="mb-8">
      <form className="flex gap-3" role="search" action={pathname} onSubmit={(event) => { event.preventDefault(); go({ q: query.trim() }); }}>
        <div className="relative flex-1">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
          <input
            type="search"
            name="q"
            placeholder="Search posts by topic, piece, instrument or teacher..."
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className="input w-full pl-10"
            aria-label="Search the blog"
          />
        </div>
        <button
          type="button"
          onClick={() => setShowFilters(!showFilters)}
          aria-expanded={showFilters}
          className={`flex items-center gap-2 rounded-lg border px-4 py-2 text-sm font-medium transition-colors ${
            showFilters ? 'border-primary-500 bg-primary-50 text-primary-700' : 'border-gray-200 text-gray-600 hover:bg-gray-50'
          }`}
        >
          <SlidersHorizontal className="h-4 w-4" /> Filters
          {activeFilters > 0 && (
            <span className="flex h-5 w-5 items-center justify-center rounded-full bg-primary-600 text-xs text-white" data-testid="blog-filter-count">{activeFilters}</span>
          )}
        </button>
      </form>

      {showFilters && (
        <div className="mt-4 space-y-4 rounded-lg border border-gray-200 bg-white p-4" data-testid="blog-filters">
          <div>
            <p className="mb-2 block text-xs font-semibold uppercase text-gray-500">Topic</p>
            <div className="flex flex-wrap gap-2">
              <button type="button" onClick={() => go({ category: '' })} className={chip(!category)} aria-pressed={!category}>All</button>
              {categories.map((item) => (
                <button key={item.id} type="button" onClick={() => go({ category: category === item.id ? '' : item.id })} className={chip(category === item.id)} aria-pressed={category === item.id}>{item.label}</button>
              ))}
            </div>
          </div>
          <div>
            <p className="mb-2 block text-xs font-semibold uppercase text-gray-500">Type</p>
            <div className="flex flex-wrap gap-2">
              <button type="button" onClick={() => go({ kind: '' })} className={chip(!kind)} aria-pressed={!kind}>All</button>
              {KINDS.map((item) => (
                <button key={item.id} type="button" onClick={() => go({ kind: kind === item.id ? '' : item.id })} className={chip(kind === item.id)} aria-pressed={kind === item.id}>{item.label}</button>
              ))}
            </div>
          </div>
          {tag && (
            <div>
              <p className="mb-2 block text-xs font-semibold uppercase text-gray-500">Tag</p>
              <button type="button" onClick={() => go({ tag: '' })} className={`${chip(true)} inline-flex items-center gap-1`}>#{tag} <X className="h-3.5 w-3.5" aria-label="Remove tag" /></button>
            </div>
          )}
          {(activeFilters > 0 || query) && (
            <button type="button" onClick={() => { setQuery(''); go({ q: '', category: '', kind: '', tag: '' }); }} className="flex items-center gap-1 text-sm text-primary-600 hover:text-primary-800">
              <X className="h-4 w-4" /> Clear all filters
            </button>
          )}
        </div>
      )}
    </div>
  );
}
