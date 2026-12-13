'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { gql, useQuery } from '@apollo/client';
import { ArrowLeft, ExternalLink, FileText, Globe2, Lock, Pencil, Trash2 } from 'lucide-react';
import { DeleteRecordingDialog, OWN_RECORDING_FIELDS, ReleaseDialog, ReleaseStatus } from '@/components/library/RecordingActions';
import { ScoreViewer } from '@/components/library/ScoreViewer';
import { AudioPlayer } from '@/components/library/AudioPlayer';
import { GallicaViewer } from '@/components/library/GallicaViewer';
import { GallicaEmbed } from '@/components/library/GallicaEmbed';
import { PdfViewer } from '@/components/library/PdfViewer';
import { CopyLinkButton, QrCodeButton, ShareBar, useIsAdmin } from '@/components/library/ShareBar';
import { AddToFolderButton, FavoriteButton } from '@/components/library/ItemCollectionActions';
import { AddToLessonButton } from '@/components/library/AddToLessonButton';
import { useItemStates } from '@/components/library/LibraryCollections';
import { useLibraryEngagement, type EngagementMode } from '@/components/library/useLibraryEngagement';
import { EngagementChip } from '@/components/library/EngagementChip';
import { SOURCE_LABELS } from '../sources';
import { SAME_WORK_FIELDS, SameWork } from '@/components/library/SameWork';

const GET_LIBRARY_ITEM = gql`
  query GetLibraryItem($id: ID!) {
    libraryItem(id: $id) {
      id shortId shareUrl visibility isMine fromOrder { number statusLabel } source ark category title creator date documentType permalink catalogueUrl
      scoreUrl pagesUrl embedUrl audioUrl license attribution description thumbnailUrl instruments musicStyles skillLevels
      files { label url contentType durationSeconds shareUrl restored { mild medium strong profile } }
      uploadedBy { id name } canUseInTeaching canEditRecording
      ${OWN_RECORDING_FIELDS}
      ${SAME_WORK_FIELDS}
    }
  }
`;

export default function LibraryItemView() {
  const isAdmin = useIsAdmin();
  const params = useParams();
  const id = params.id as string;
  const router = useRouter();
  const { data, loading, error, refetch } = useQuery(GET_LIBRARY_ITEM, { variables: { id } });
  const item = data?.libraryItem;
  const [publishing, setPublishing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  useItemStates(item ? [item.id] : []);
  const source = item ? SOURCE_LABELS[item.source] ?? SOURCE_LABELS.BNF : null;
  // Private (e.g. the visitor's own digitised records): only they and admins
  // see it, so nothing here offers a link or QR code to share it.
  const isPrivate = Boolean(item && item.visibility !== 'PUBLIC');
  const files: any[] = item?.files ?? [];
  // 1-based position in item.files - the <n> of the file's /l/<shortId>/<n> link.
  // The same score in two paper sizes (Mutopia's A4 + US Letter) is one
  // PDF to the reader - printers scale it - so only the A4 copy is offered.
  const allPdfs = files
    .map((file, index) => ({ ...file, number: index + 1 }))
    .filter((file) => file.contentType === 'application/pdf');
  const pdfFiles = allPdfs
    .filter((file) => !(/,\s*Letter\)/i.test(file.label) && allPdfs.some((other) => other.label === file.label.replace(/Letter\)/i, 'A4)'))))
    .map((file) => ({ ...file, label: file.label.replace(/,\s*(A4|Letter)\)/i, ')') }));
  // Per-file links only when the files differ (score + parts); one file is
  // already covered by the item's own link and QR code above.
  const perFileSharing = pdfFiles.length > 1;
  const audioTracks = [
    ...(item?.audioUrl ? [{ title: item.title, url: item.audioUrl }] : []),
    ...files
      .filter((file) => file.contentType.startsWith('audio/'))
      .map((file) => ({ title: file.label, url: file.url, durationSeconds: file.durationSeconds, restored: file.restored })),
  ];

  // One viewer per page earns the item's XP: the player for recordings,
  // otherwise the score / Gallica pages / first PDF. Gallica's own embed
  // can't report progress, so it earns none.
  // A Gallica item we hold no copy of yet loads from Gallica in the browser
  // only when the visitor asks: Gallica answers unrequested loads with
  // "Too many requests" these days.
  const [tryGallica, setTryGallica] = useState(false);
  const notCopied = Boolean(item && item.source === 'BNF' && !item.pagesUrl);
  const showGallica = Boolean(item && (item.pagesUrl || (notCopied && tryGallica && item.ark)));
  const gallicaInViewer = showGallica;
  const isRecording = audioTracks.length > 0 || (item?.category === 'AUDIO_RECORDING' && gallicaInViewer);
  const trackable = isRecording || Boolean(item?.scoreUrl) || gallicaInViewer || pdfFiles.length > 0;
  const mode: EngagementMode | null = !item || !trackable ? null : isRecording ? 'LISTEN' : 'READ';
  const engagement = useLibraryEngagement(item?.id ?? null, mode);
  const report = engagement.report;
  const readReport = mode === 'READ' ? report : undefined;

  return (
    <main className="px-4 py-8 sm:px-6 sm:py-12">
      <div className="mx-auto max-w-5xl space-y-6">
        <Link href="/library" className="inline-flex items-center gap-1 text-sm text-gray-600 hover:text-gray-900">
          <ArrowLeft className="h-4 w-4" /> Library
        </Link>

        {loading && !item && <p className="text-sm text-gray-500">Loading…</p>}
        {error && <p className="text-sm text-red-700">This item couldn&rsquo;t be loaded. Please try again shortly.</p>}
        {!loading && !error && !item && <p className="text-sm text-gray-600">This library item doesn&rsquo;t exist or was removed.</p>}

        {item && source && (
          <>
            <header>
              {isPrivate && (
                <p className="mb-3 inline-flex items-center gap-1.5 rounded-full bg-gray-100 px-3 py-1 text-xs font-medium text-gray-700" data-testid="private-badge">
                  <Lock className="h-3.5 w-3.5" />
                  {item.visibility === 'RELEASE_PENDING'
                    ? 'Private - public release requested'
                    : item.isMine ? 'Private - only you can see this recording' : 'Private recording of a member'}
                </p>
              )}
              {item.fromOrder && (
                <p className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm" data-testid="item-from-order">
                  <Link href={`/library/digitise/orders/${encodeURIComponent(item.fromOrder.number)}`} className="text-primary-700 hover:underline">
                    Digitised in order {item.fromOrder.number} · {item.fromOrder.statusLabel}
                  </Link>
                  {item.isMine && (
                    <Link
                      href={`/support/new?order=${encodeURIComponent(item.fromOrder.number)}&type=QUALITY&item=${encodeURIComponent(item.id)}`}
                      className="text-gray-600 hover:text-primary-700 hover:underline"
                    >
                      Report a problem with this recording
                    </Link>
                  )}
                </p>
              )}
              <h1 className="text-2xl font-bold leading-tight sm:text-3xl">{item.title}</h1>
              <p className="mt-2 text-gray-600">
                {[item.creator, item.date, item.documentType].filter(Boolean).join(' · ')}
              </p>
              {item.uploadedBy && <p className="mt-1 text-sm text-gray-500">Uploaded by {item.uploadedBy.name}</p>}
              {(item.instruments.length > 0 || item.musicStyles.length > 0 || item.skillLevels.length > 0) && (
                <div className="mt-3 flex flex-wrap gap-1.5 text-xs">
                  {item.instruments.map((value: string) => (
                    <Link key={`i-${value}`} href={`/library?ins=${encodeURIComponent(value)}`} className="rounded-full bg-primary-50 px-2.5 py-1 font-medium text-primary-700 hover:bg-primary-100">
                      {value}
                    </Link>
                  ))}
                  {item.musicStyles.map((value: string) => (
                    <Link key={`s-${value}`} href={`/library?sty=${encodeURIComponent(value)}`} className="rounded-full bg-amber-50 px-2.5 py-1 font-medium text-amber-800 hover:bg-amber-100">
                      {value}
                    </Link>
                  ))}
                  {item.skillLevels.map((value: string) => (
                    <span key={`l-${value}`} className="rounded-full bg-gray-100 px-2.5 py-1 font-medium text-gray-700">
                      {value.charAt(0) + value.slice(1).toLowerCase()}
                    </span>
                  ))}
                </div>
              )}
              <div className="mt-4 flex flex-wrap items-center gap-2">
                <FavoriteButton itemId={item.id} />
                <AddToFolderButton itemId={item.id} />
                {item.canUseInTeaching && <AddToLessonButton itemId={item.id} itemTitle={item.title} />}
                {item.canEditRecording && (
                  <Link
                    href={`/dashboard/teacher/recordings?edit=${item.id}`}
                    className="inline-flex min-h-[2.75rem] items-center gap-1.5 rounded-full border border-gray-200 bg-white px-3 text-sm text-gray-600 shadow-sm hover:text-primary-700"
                  >
                    <Pencil className="h-4 w-4" /> Edit recording
                  </Link>
                )}
                {item.canRequestRelease && (
                  <button
                    type="button"
                    onClick={() => setPublishing(true)}
                    className="inline-flex min-h-[2.75rem] items-center gap-1.5 rounded-full border border-gray-200 bg-white px-3 text-sm text-gray-600 shadow-sm hover:text-primary-700"
                  >
                    <Globe2 className="h-4 w-4" /> Publish in the Library
                  </button>
                )}
                {item.canDeleteRecording && (
                  <button
                    type="button"
                    onClick={() => setDeleting(true)}
                    className="inline-flex min-h-[2.75rem] items-center gap-1.5 rounded-full border border-gray-200 bg-white px-3 text-sm text-red-700 shadow-sm hover:bg-red-50"
                  >
                    <Trash2 className="h-4 w-4" /> {isPrivate ? 'Delete' : 'Remove from my account'}
                  </button>
                )}
                {!isPrivate && <ShareBar itemId={item.id} shareUrl={item.shareUrl} title={item.title} />}
              </div>
              <div className="mt-2"><ReleaseStatus item={item} onChanged={() => void refetch()} /></div>
              {publishing && <ReleaseDialog item={item} isAdmin={isAdmin} onClose={() => setPublishing(false)} onDone={() => void refetch()} />}
              {deleting && (
                <DeleteRecordingDialog
                  item={item}
                  onClose={() => setDeleting(false)}
                  // Back to the owner's list, where Deleted recordings shows it.
                  onDone={() => router.push(item.fromOrder || !item.canEditRecording ? '/library?view=mine' : '/dashboard/teacher/recordings')}
                />
              )}
              {item.description && (
                <details className="mt-3 max-w-3xl text-sm text-gray-700">
                  <summary className="cursor-pointer select-none font-medium text-gray-800">About this work</summary>
                  <p className="mt-2 whitespace-pre-line leading-relaxed">{item.description}</p>
                </details>
              )}
              {mode && (
                <div className="mt-3">
                  <EngagementChip mode={mode} enabled={engagement.enabled} state={engagement.state} />
                </div>
              )}
            </header>

            <SameWork item={item} isAdmin={isAdmin} />

            {audioTracks.length > 0 && <AudioPlayer tracks={audioTracks} attribution={item.attribution} onProgress={report} />}

            {item.scoreUrl && <ScoreViewer url={item.scoreUrl} title={item.title} onProgress={readReport} />}
            {notCopied && !tryGallica && (
              <section className="card flex flex-col gap-4 p-4 sm:flex-row sm:items-center" data-testid="gallica-not-copied">
                {item.thumbnailUrl && (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={item.thumbnailUrl} alt="" className="h-40 w-auto self-start rounded border border-gray-100 object-contain sm:h-32" />
                )}
                <div className="space-y-3 text-sm text-gray-700">
                  <p>
                    We don&rsquo;t hold our own copy of this Gallica document yet - Gallica is currently limiting how often
                    it may be downloaded. Until then it opens on gallica.bnf.fr.
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <a href={item.permalink} target="_blank" rel="noopener noreferrer" className="btn-primary inline-flex items-center gap-1.5">
                      Open on Gallica <ExternalLink className="h-4 w-4" />
                    </a>
                    <button
                      type="button"
                      onClick={() => setTryGallica(true)}
                      className="inline-flex items-center rounded-lg border border-gray-300 px-3 py-2 text-sm font-medium hover:bg-gray-50"
                    >
                      Try loading it here
                    </button>
                  </div>
                </div>
              </section>
            )}
            {showGallica && (
              <GallicaViewer
                pagesUrl={item.pagesUrl}
                ark={item.ark}
                title={item.title}
                audio={item.category === 'AUDIO_RECORDING'}
                onProgress={item.scoreUrl ? undefined : report}
              />
            )}
            {!item.pagesUrl && item.source !== 'BNF' && item.embedUrl && (
              <GallicaEmbed url={item.embedUrl} title={item.title} audio={item.category === 'AUDIO_RECORDING'} />
            )}

            {/* No engraved MusicXML: show the first PDF score inline. */}
            {!item.scoreUrl && pdfFiles.length > 0 && (
              <PdfViewer url={pdfFiles[0].url} title={item.title} onProgress={gallicaInViewer ? undefined : readReport} />
            )}

            {pdfFiles.length > 0 && (
              <section className="card p-4" data-testid="library-files">
                <h2 className="mb-2 text-sm font-semibold text-gray-800">
                  {pdfFiles.length === 1 ? 'Download' : item.category === 'SHEET_MUSIC' ? 'Scores and parts' : 'Files'}
                </h2>
                <ul className="flex flex-wrap gap-2">
                  {pdfFiles.map((file: any) => (
                    <li key={file.url} className="flex items-center gap-1">
                      <a
                        href={file.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex min-h-[2.75rem] items-center gap-1.5 rounded-lg border border-gray-200 px-3 py-2 text-sm text-gray-700 hover:border-primary-300 hover:text-primary-700"
                      >
                        <FileText className="h-4 w-4" /> {file.label}
                      </a>
                      {perFileSharing && !isPrivate && <CopyLinkButton url={file.shareUrl} label="Link" />}
                      {perFileSharing && !isPrivate && isAdmin && (
                        <QrCodeButton qrBase={`/api/library/items/${item.id}/qr`} fileNumber={file.number} shareUrl={file.shareUrl} title={`${item.title} – ${file.label}`} compact />
                      )}
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {!notCopied && !item.scoreUrl && !item.pagesUrl && !item.embedUrl && audioTracks.length === 0 && pdfFiles.length === 0 && (
              <p className="rounded-lg border border-gray-200 bg-gray-50 px-4 py-3 text-sm text-gray-600">
                {item.source === 'DNB'
                  ? 'We are copying this title from the Deutsche Nationalbibliothek - it will open here in a few minutes. Until then, open it at the source below.'
                  : <>This item can&rsquo;t be shown here yet - open it at the source below.</>}
              </p>
            )}

            <footer className="flex flex-wrap items-center gap-x-6 gap-y-2 border-t border-gray-100 pt-4 text-sm">
              {item.source !== 'UPLOAD' && (
                <a href={item.permalink} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 font-medium text-primary-600 hover:text-primary-800">
                  {source.viewLabel} <ExternalLink className="h-3.5 w-3.5" />
                </a>
              )}
              {item.catalogueUrl && (
                <a href={item.catalogueUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-gray-600 hover:text-gray-900">
                  Catalogue record <ExternalLink className="h-3.5 w-3.5" />
                </a>
              )}
              <span className="text-xs text-gray-400">
                {item.attribution ?? source.credit}
                {item.license ? ` · ${item.license}` : ''}
              </span>
            </footer>
          </>
        )}
      </div>
    </main>
  );
}
