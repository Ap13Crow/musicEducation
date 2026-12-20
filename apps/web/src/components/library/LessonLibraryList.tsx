'use client';

import { useState } from 'react';
import Link from 'next/link';
import { ChevronDown, Folder, Headphones, Library, Lock } from 'lucide-react';
import { AudioPlayer, type AudioTrack } from './AudioPlayer';

// The Library pieces a teacher attached to a lesson, as students see them in
// the lesson player. Each opens in the Library (where reading and listening
// to the end earns library XP); a folder lists its current items.
// The teacher's private recordings (teacher-recordings step 4) are not in
// the Library: they play right here, through signed links, for enrolled
// students only.

type File = { label: string; url: string; contentType: string; durationSeconds: number | null; restored: AudioTrack['restored'] };
type Item = { id: string; title: string; creator: string | null; category: string; visibility?: string; files?: File[] };
type Reference = {
  id: string;
  note: string | null;
  lessonOnly?: boolean;
  item: Item | null;
  folder: { id: string; name: string; items: Item[] } | null;
};

const ITEM_FIELDS = 'id title creator category visibility files { label url contentType durationSeconds restored { mild medium strong profile } }';
export const LESSON_LIBRARY_LIST_FIELDS = `libraryReferences { id note order lessonOnly item { ${ITEM_FIELDS} } folder { id name items { ${ITEM_FIELDS} } } }`;

const KIND: Record<string, string> = { SHEET_MUSIC: 'Score', AUDIO_RECORDING: 'Recording', BOOK: 'Book', OTHER: 'Item' };

const isPrivate = (item: Item) => Boolean(item.visibility && item.visibility !== 'PUBLIC');

function PrivateRecording({ item }: { item: Item }) {
  const [open, setOpen] = useState(false);
  const audio = (item.files ?? []).filter((file) => file.contentType.startsWith('audio/'));
  const tracks: AudioTrack[] = audio.map((file) => ({
    title: audio.length > 1 ? `${item.title} – ${file.label}` : item.title,
    url: file.url,
    durationSeconds: file.durationSeconds,
    restored: file.restored,
  }));
  return (
    <div data-testid="lesson-private-recording">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        disabled={tracks.length === 0}
        className="flex min-h-[2.75rem] w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-gray-50 disabled:opacity-60"
      >
        <span className="mt-0.5 inline-flex shrink-0 items-center gap-1 rounded bg-primary-50 px-1.5 py-0.5 text-[0.6875rem] font-medium text-primary-700"><Headphones className="h-3 w-3" /> Listen</span>
        <span className="min-w-0 flex-1">
          <span className="line-clamp-2 text-sm font-medium text-gray-900">{item.title}</span>
          <span className="flex items-center gap-1 text-xs text-gray-500"><Lock className="h-3 w-3" /> Your teacher&rsquo;s recording, for this course only{item.creator && item.creator !== 'Private recording' ? ` · ${item.creator}` : ''}</span>
        </span>
        <ChevronDown className={`mt-1 h-4 w-4 shrink-0 text-gray-400 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && tracks.length > 0 && <div className="mt-1 px-2"><AudioPlayer tracks={tracks} /></div>}
    </div>
  );
}

function ItemLink({ item }: { item: Item }) {
  if (isPrivate(item)) return <PrivateRecording item={item} />;
  return (
    <Link href={`/library/${item.id}`} className="group flex min-h-[2.75rem] items-start gap-2 rounded-lg px-2 py-1.5 hover:bg-gray-50">
      <span className="mt-0.5 shrink-0 rounded bg-primary-50 px-1.5 py-0.5 text-[0.6875rem] font-medium text-primary-700">{KIND[item.category] ?? 'Item'}</span>
      <span className="min-w-0">
        <span className="line-clamp-2 text-sm font-medium text-gray-900 group-hover:text-primary-700">{item.title}</span>
        {item.creator && <span className="block text-xs text-gray-500">{item.creator}</span>}
      </span>
    </Link>
  );
}

function FolderReference({ reference }: { reference: Reference }) {
  const [open, setOpen] = useState(false);
  const folder = reference.folder!;
  return (
    <div>
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="flex min-h-[2.75rem] w-full items-center gap-2 rounded-lg px-2 text-left hover:bg-gray-50"
      >
        <Folder className="h-4 w-4 shrink-0 text-primary-600" />
        <span className="flex-1 text-sm font-medium">{folder.name}</span>
        <span className="text-xs text-gray-500">{folder.items.length} items</span>
        <ChevronDown className={`h-4 w-4 text-gray-400 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <div className="ml-4 border-l border-gray-100 pl-2">
          {folder.items.length === 0 ? <p className="px-2 py-1 text-xs text-gray-500">This folder is empty.</p> : folder.items.map((item) => <ItemLink key={item.id} item={item} />)}
        </div>
      )}
    </div>
  );
}

export function LessonLibraryList({ references }: { references: Reference[] }) {
  if (!references?.length) return null;
  return (
    <section className="mt-6 rounded-xl border border-gray-200 p-4" aria-labelledby="lesson-library">
      <h3 id="lesson-library" className="mb-1 flex items-center gap-2 font-semibold">
        <Library className="h-4 w-4 text-primary-600" /> From the Library
      </h3>
      {references.some((reference) => reference.item && !isPrivate(reference.item)) || references.some((reference) => reference.folder) ? (
        <p className="mb-2 text-xs text-gray-500">Read or listen to the end to earn library XP.</p>
      ) : null}
      <ul className="space-y-1">
        {references.map((reference) => (
          <li key={reference.id}>
            {reference.folder ? (
              <FolderReference reference={reference} />
            ) : reference.item ? (
              <ItemLink item={reference.item} />
            ) : (
              <p className="px-2 py-1 text-sm text-gray-500">{reference.lessonOnly ? 'This recording is no longer available.' : 'This piece is no longer in the Library.'}</p>
            )}
            {reference.note && <p className="ml-2 mt-0.5 border-l-2 border-amber-300 pl-2 text-xs text-gray-700">{reference.note}</p>}
          </li>
        ))}
      </ul>
    </section>
  );
}
