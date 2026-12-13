'use client';

import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { gql, useQuery } from '@apollo/client';
import { CassetteTape, Disc3, Folder, Library as LibraryIcon, Lock, PanelLeft, Package, Settings2, Star } from 'lucide-react';
import { childFolders, folderPath, useLibraryCollections } from '@/components/library/LibraryCollections';
import { FolderBreadcrumb } from '@/components/library/ItemCollectionActions';
import { FolderDialog, LibrarySidebar, type LibraryView } from '@/components/library/LibrarySidebar';
import { CARD_FIELDS, ItemGrid, LoadingGrid } from '@/components/library/LibraryCards';
import { LibrarySearchView } from '@/components/library/LibrarySearchView';
import { LibraryRecommendations } from '@/components/library/LibraryRecommendations';
import { PillarHeader } from '@/components/PillarHeader';
import { useSession } from 'next-auth/react';
import { hasRole } from '@/lib/roles';
import { DigitiseConfigurator } from '@/components/digitise/DigitiseConfigurator';
import { DigitisationOrdersList } from '@/components/digitise/DigitisationOrdersList';
import { DeletedRecordings } from '@/components/library/RecordingActions';

const PAGE_SIZE = 24;

const DIGITISATION_OPEN = gql`
  query DigitisationOpen { digitisationOffer { priceVersionId enabled } }
`;

// The tabs under the Library header. Switching only changes the URL query
// (client-side), so the visitor stays on the page and back/forward work.
// "My recordings" keeps its old address ?view=mine (used in e-mails).
type LibraryTab = 'catalogue' | 'mine' | 'digitise' | 'orders';

function tabFromParams(params: URLSearchParams): LibraryTab {
  const tab = params.get('tab');
  if (tab === 'digitise' || tab === 'orders') return tab;
  if (params.get('view') === 'mine' || tab === 'mine') return 'mine';
  return 'catalogue';
}

function tabHref(pathname: string, tab: LibraryTab) {
  if (tab === 'mine') return `${pathname}?view=mine`;
  if (tab === 'catalogue') return pathname;
  return `${pathname}?tab=${tab}`;
}

function LibraryTabs({ active, signedIn, onSelect }: { active: LibraryTab; signedIn: boolean; onSelect(tab: LibraryTab): void }) {
  const { data: session } = useSession();
  const isAdmin = hasRole((session as any)?.roles, 'ADMIN');
  const { data } = useQuery(DIGITISATION_OPEN);
  const enabled = Boolean(data?.digitisationOffer?.enabled);
  // Admins see the Digitise tab before the service opens, marked "preview".
  const digitiseVisible = enabled || isAdmin;
  const tabs = [
    { id: 'catalogue' as const, label: 'Catalogue', icon: LibraryIcon, show: true },
    { id: 'mine' as const, label: 'My recordings', icon: Disc3, show: signedIn },
    { id: 'digitise' as const, label: 'Digitise your records', icon: CassetteTape, show: digitiseVisible, preview: !enabled },
    { id: 'orders' as const, label: 'My orders', icon: Package, show: signedIn && digitiseVisible },
  ].filter((tab) => tab.show || tab.id === active);

  if (tabs.length < 2) return <div className="pb-10" />;
  return (
    <nav role="tablist" aria-label="Library sections" className="-mb-px mt-8 flex gap-1 overflow-x-auto" data-testid="library-tabs">
      {tabs.map((tab) => {
        const selected = tab.id === active;
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={selected}
            onClick={() => onSelect(tab.id)}
            data-testid={`library-tab-${tab.id}`}
            className={`inline-flex min-h-[2.75rem] shrink-0 items-center gap-2 whitespace-nowrap border-b-2 px-4 text-sm font-medium transition-colors ${
              selected ? 'border-primary-600 text-primary-700' : 'border-transparent text-gray-600 hover:border-gray-300 hover:text-gray-900'
            }`}
          >
            <tab.icon className="h-4 w-4" /> {tab.label}
            {'preview' in tab && tab.preview && (
              <span className="rounded-full bg-amber-100 px-1.5 py-0.5 text-[0.65rem] font-semibold uppercase tracking-wide text-amber-800">preview</span>
            )}
          </button>
        );
      })}
    </nav>
  );
}

const GET_FAVORITES = gql`
  query MyLibraryFavorites($page: Int, $limit: Int) {
    myLibraryFavorites(page: $page, limit: $limit) {
      nodes { ${CARD_FIELDS} }
      pageInfo { hasNextPage hasPreviousPage totalCount }
    }
  }
`;

const GET_FOLDER_ITEMS = gql`
  query MyLibraryFolderItems($folderId: ID!, $page: Int, $limit: Int) {
    myLibraryFolderItems(folderId: $folderId, page: $page, limit: $limit) {
      nodes { ${CARD_FIELDS} }
      pageInfo { hasNextPage hasPreviousPage totalCount }
    }
  }
`;

const GET_MY_RECORDINGS = gql`
  query MyPrivateLibraryItems($page: Int, $limit: Int, $orderNumber: String) {
    myPrivateLibraryItems(page: $page, limit: $limit, orderNumber: $orderNumber) {
      nodes { ${CARD_FIELDS} }
      pageInfo { hasNextPage hasPreviousPage totalCount }
    }
  }
`;

// The signed-in user's own private recordings: their uploads and the
// cassettes, CDs and records we digitised for them (each linked to its
// order). Nobody else sees these. ?order=MMC-D-… shows one order's.
function MyRecordingsView() {
  const [page, setPage] = useState(1);
  const orderNumber = useSearchParams().get('order') || null;
  const { data, loading, refetch } = useQuery(GET_MY_RECORDINGS, { variables: { page, limit: PAGE_SIZE, orderNumber }, fetchPolicy: 'cache-and-network' });
  const items: any[] = data?.myPrivateLibraryItems?.nodes ?? [];
  return (
    <>
      <h2 className="mb-1 flex items-center gap-2 text-2xl font-bold"><Disc3 className="h-6 w-6 text-primary-600" /> My recordings</h2>
      <p className="mb-4 flex items-center gap-1.5 text-sm text-gray-600">
        <Lock className="h-4 w-4" /> Private - only you can see and play these recordings.
      </p>
      {orderNumber && (
        <p className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg bg-primary-50 px-4 py-3 text-sm text-primary-900" data-testid="recordings-order-filter">
          <span>Recordings of order <strong>{orderNumber}</strong></span>
          <Link href={`/library/digitise/orders/${encodeURIComponent(orderNumber)}`} className="text-primary-700 underline">View order</Link>
          <Link href="/library?view=mine" className="text-primary-700 underline">Show all my recordings</Link>
        </p>
      )}
      {loading && !data ? (
        <LoadingGrid />
      ) : items.length > 0 ? (
        <ItemGrid items={items} pageInfo={data?.myPrivateLibraryItems?.pageInfo} page={page} setPage={setPage} />
      ) : (
        <p className="py-12 text-center text-gray-500">
          No private recordings yet. Cassettes, CDs and records we digitise for you will appear here.
        </p>
      )}
      <p className="mt-6 text-xs text-gray-500">
        Open a recording to publish it in the Library or to delete it. Deleted recordings can be restored for 30 days.
      </p>
      <div className="mt-6"><DeletedRecordings onRestored={() => void refetch()} /></div>
    </>
  );
}

function FavoritesView() {
  const { favoritesVersion } = useLibraryCollections();
  const [page, setPage] = useState(1);
  const { data, loading, refetch } = useQuery(GET_FAVORITES, { variables: { page, limit: PAGE_SIZE }, fetchPolicy: 'cache-and-network' });
  const items: any[] = data?.myLibraryFavorites?.nodes ?? [];
  // A star toggled anywhere on the page refreshes this list.
  const firstVersion = useRef(favoritesVersion);
  useEffect(() => {
    if (favoritesVersion !== firstVersion.current) void refetch();
  }, [favoritesVersion, refetch]);
  return (
    <>
      <h2 className="mb-4 flex items-center gap-2 text-2xl font-bold"><Star className="h-6 w-6 text-amber-500" /> Favorites</h2>
      {loading && !data ? (
        <LoadingGrid />
      ) : items.length > 0 ? (
        <ItemGrid items={items} pageInfo={data?.myLibraryFavorites?.pageInfo} page={page} setPage={setPage} />
      ) : (
        <p className="py-12 text-center text-gray-500">No favorites yet - tap the star on any score or recording.</p>
      )}
    </>
  );
}

function FolderView({ folderId, onSelect }: { folderId: string; onSelect(view: LibraryView): void }) {
  const { folders } = useLibraryCollections();
  const [page, setPage] = useState(1);
  const folder = folders.find((candidate) => candidate.id === folderId);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const { data, loading, error } = useQuery(GET_FOLDER_ITEMS, {
    variables: { folderId, page, limit: PAGE_SIZE },
    fetchPolicy: 'cache-and-network',
  });
  const items: any[] = data?.myLibraryFolderItems?.nodes ?? [];
  const subfolders = childFolders(folders, folderId);
  const select = (id: string | null) => onSelect(id ? { kind: 'folder', id } : { kind: 'all' });

  if (error) return <p className="py-12 text-center text-gray-500">This folder no longer exists.</p>;
  return (
    <>
      <FolderBreadcrumb path={folderPath(folders, folderId)} onSelect={select} />
      <div className="mb-4 mt-1 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-2xl font-bold">{folder?.name ?? 'Folder'}</h2>
        {folder && (
          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            className="inline-flex min-h-[2.75rem] items-center gap-1.5 rounded-lg border border-gray-200 px-3 text-sm text-gray-700 hover:border-primary-300 hover:text-primary-700"
          >
            <Settings2 className="h-4 w-4" /> Folder settings{folder.isPublic ? ' · public' : ''}
          </button>
        )}
      </div>
      {settingsOpen && folder && <FolderDialog folder={folder} onClose={() => setSettingsOpen(false)} onOpenFolder={select} />}
      {subfolders.length > 0 && (
        <div className="mb-6 flex flex-wrap gap-2">
          {subfolders.map((child) => (
            <button
              key={child.id}
              type="button"
              onClick={() => select(child.id)}
              className="inline-flex min-h-[2.75rem] items-center gap-2 rounded-lg border border-gray-200 px-3 text-sm text-gray-700 hover:border-primary-300"
            >
              <Folder className="h-4 w-4" /> {child.name}
              <span className="text-xs text-gray-400">{child.itemCount}</span>
            </button>
          ))}
        </div>
      )}
      {loading && !data ? (
        <LoadingGrid />
      ) : items.length > 0 ? (
        <ItemGrid items={items} pageInfo={data?.myLibraryFolderItems?.pageInfo} page={page} setPage={setPage} />
      ) : (
        <p className="py-12 text-center text-gray-500">
          This folder is empty. Use the folder button on any card - or drag a card onto the folder in the sidebar.
        </p>
      )}
    </>
  );
}

function viewFromParams(params: URLSearchParams): LibraryView {
  const folder = params.get('folder');
  if (folder) return { kind: 'folder', id: folder };
  if (params.get('view') === 'favorites') return { kind: 'favorites' };
  return { kind: 'all' };
}

function LibraryPageContent() {
  const liveApiEnabled = process.env.NEXT_PUBLIC_ENABLE_LIVE_API === 'true';
  const { signedIn } = useLibraryCollections();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const view = signedIn ? viewFromParams(searchParams) : { kind: 'all' as const };
  const tab = tabFromParams(searchParams);
  const selectTab = useCallback(
    (next: LibraryTab) => router.push(tabHref(pathname, next), { scroll: false }),
    [pathname, router],
  );
  const [sidebarOpen, setSidebarOpen] = useState(false);

  // The view lives in the URL so back/forward and reloads keep it.
  const selectView = useCallback(
    (next: LibraryView) => {
      const params = new URLSearchParams();
      if (next.kind === 'favorites') params.set('view', 'favorites');
      if (next.kind === 'folder') params.set('folder', next.id);
      const query = params.toString();
      router.push(query ? `${pathname}?${query}` : pathname);
      setSidebarOpen(false);
    },
    [pathname, router],
  );

  // Signed in, the folder sidebar needs the extra width.
  const width = signedIn ? 'max-w-7xl' : 'max-w-6xl';

  return (
    <main className="min-h-screen bg-gray-50">
      {/* Same white header band over a grey page as Courses, Teachers and Events. */}
      <div className="border-b border-gray-200 bg-white px-6 pt-10">
        <div className={`mx-auto ${width}`}>
          <PillarHeader pillar="library" title="Sheet Music, Recordings and Books">
            Browse historical scores, recordings and music literature from the Bibliothèque nationale de France, the
            Deutsche Nationalbibliothek and openly licensed collections.
            {signedIn ? ' Star what you like and keep it in your own folders.' : ' Sign in to keep favorites and folders.'}
          </PillarHeader>
          <LibraryTabs active={tab} signedIn={signedIn} onSelect={selectTab} />
        </div>
      </div>

      <section className={`mx-auto box-content ${width} px-6 py-10`}>
        {!liveApiEnabled && (
          <p className="mb-4 rounded-lg border border-sky-200 bg-sky-50 px-4 py-3 text-sm text-sky-800">
            Live API is disabled in this environment, so the library catalogue can&rsquo;t be loaded.
          </p>
        )}

        {tab === 'digitise' ? (
          <DigitiseConfigurator embedded />
        ) : tab === 'orders' ? (
          <>
            <h2 className="mb-4 flex items-center gap-2 text-2xl font-bold"><Package className="h-6 w-6 text-primary-600" /> My digitisation orders</h2>
            <DigitisationOrdersList />
          </>
        ) : tab === 'mine' && signedIn ? (
          <MyRecordingsView />
        ) : (
        <div className={signedIn ? 'lg:grid lg:grid-cols-[16rem_minmax(0,1fr)] lg:gap-8' : ''}>
          {signedIn && (
            <aside className="mb-6 lg:mb-0">
              <button
                type="button"
                onClick={() => setSidebarOpen((value) => !value)}
                aria-expanded={sidebarOpen}
                className="mb-3 inline-flex min-h-[2.75rem] items-center gap-2 rounded-lg border border-gray-200 bg-white px-3 text-sm text-gray-700 lg:hidden"
              >
                <PanelLeft className="h-4 w-4" /> Favorites &amp; folders
              </button>
              <div className={`${sidebarOpen ? 'block' : 'hidden'} rounded-xl border border-gray-200 bg-white p-2 lg:sticky lg:top-20 lg:block lg:max-h-[calc(100vh-6rem)] lg:overflow-y-auto`}>
                <LibrarySidebar view={view} onSelect={selectView} />
              </div>
            </aside>
          )}
          <div className="min-w-0">
            {view.kind === 'favorites' ? (
              <FavoritesView />
            ) : view.kind === 'folder' ? (
              <FolderView key={view.id} folderId={view.id} onSelect={selectView} />
            ) : (
              <>
                {/* Only on the plain catalogue - not over a search. */}
                {signedIn && liveApiEnabled && !searchParams.get('q') && !searchParams.get('page') && <LibraryRecommendations />}
                <LibrarySearchView liveApiEnabled={liveApiEnabled} />
              </>
            )}
          </div>
        </div>
        )}
      </section>
    </main>
  );
}

export default function LibraryPage() {
  // useSearchParams needs a Suspense boundary for the static build.
  return (
    <Suspense fallback={null}>
      <LibraryPageContent />
    </Suspense>
  );
}
