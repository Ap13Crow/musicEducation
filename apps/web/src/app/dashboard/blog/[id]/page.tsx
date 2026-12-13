'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { useParams } from 'next/navigation';
import { gql, useMutation, useQuery } from '@apollo/client';
import {
  ArrowLeft, Bold, Heading2, Heading3, ImagePlus, Italic, Link2, List, ListOrdered, Loader2, Quote, Upload, X,
} from 'lucide-react';
import RoleGate from '@/components/auth/RoleGate';
import { BlogMarkdown } from '@/components/blog/BlogMarkdown';
import { BLOG_POST_FIELDS, BLOG_STATUS_LABELS, publishMessage } from '@/lib/blog';
import { uploadFileToStorage } from '@/lib/upload';

// The post and article editor (docs/plans/blog.md): Markdown with a toolbar
// and a live preview, images uploaded to our own store, cover image with a
// required description. Saving keeps every version; publishing runs the
// content filter (live at once, held for an admin, or refused with reasons).

const CONTEXT = gql`query BlogEditorContext { blogCategories { id label } }`;
const LOAD = gql`query MyBlogPost($id: ID!) { myBlogPost(id: $id) { ${BLOG_POST_FIELDS} } }`;
const SAVE = gql`mutation SaveBlogPost($id: ID, $input: BlogPostInput!) { saveBlogPost(id: $id, input: $input) { outcome messages post { ${BLOG_POST_FIELDS} } } }`;
const PUBLISH = gql`mutation PublishBlogPostFromEditor($id: ID!) { publishBlogPost(id: $id) { outcome messages post { ${BLOG_POST_FIELDS} } } }`;
const UPLOAD = gql`
  mutation RequestBlogImageUpload($filename: String!, $contentType: String!) {
    requestUploadUrl(purpose: BLOG_IMAGE, filename: $filename, contentType: $contentType) { uploadUrl fileUrl }
  }
`;

const LANGUAGES = [
  { id: 'en', label: 'English' },
  { id: 'de', label: 'Deutsch' },
  { id: 'fr', label: 'Français' },
  { id: 'it', label: 'Italiano' },
  { id: 'es', label: 'Español' },
];
const IMAGE_TYPES = 'image/png,image/jpeg,image/webp,image/gif';
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

type Form = {
  kind: 'POST' | 'ARTICLE'; title: string; summary: string; body: string; coverImageUrl: string; coverImageAlt: string;
  category: string; tags: string; language: string;
};
const EMPTY: Form = { kind: 'ARTICLE', title: '', summary: '', body: '', coverImageUrl: '', coverImageAlt: '', category: 'PRACTICE', tags: '', language: 'en' };

function Editor() {
  const params = useParams<{ id: string }>();
  // The post this editor opened with; after the first save of a new post the
  // address bar shows its id, but the editor (and its messages) stays.
  const [initialId] = useState(params.id);
  const isNew = initialId === 'new';
  const [postId, setPostId] = useState<string | null>(isNew ? null : initialId);
  const { data: context } = useQuery(CONTEXT);
  const { data: loaded, loading } = useQuery(LOAD, { variables: { id: initialId }, skip: isNew });
  const [save, { loading: saving }] = useMutation(SAVE);
  const [publish, { loading: publishing }] = useMutation(PUBLISH);
  const [requestUpload] = useMutation(UPLOAD);
  const [form, setForm] = useState<Form>(EMPTY);
  const [status, setStatus] = useState<string>('DRAFT');
  const [slug, setSlug] = useState<string | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [tab, setTab] = useState<'write' | 'preview'>('write');
  const [uploading, setUploading] = useState(false);
  const body = useRef<HTMLTextAreaElement>(null);
  const bodyImage = useRef<HTMLInputElement>(null);
  const coverImage = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const post = loaded?.myBlogPost;
    if (!post) return;
    setForm({
      kind: post.kind, title: post.title, summary: post.summary ?? '', body: post.body, coverImageUrl: post.coverImageUrl ?? '',
      coverImageAlt: post.coverImageAlt ?? '', category: post.category, tags: post.tags.join(', '), language: post.language,
    });
    setStatus(post.status);
    setSlug(post.slug);
  }, [loaded]);

  const set = <K extends keyof Form>(key: K, value: Form[K]) => setForm((current) => ({ ...current, [key]: value }));

  // Wraps the selection (or inserts a placeholder) in the textarea.
  function format(before: string, after = '', placeholder = 'text', linePrefix = false) {
    const area = body.current;
    if (!area) return;
    const { selectionStart: start, selectionEnd: end, value } = area;
    const selected = value.slice(start, end) || placeholder;
    let insert: string;
    if (linePrefix) {
      const lineStart = value.lastIndexOf('\n', start - 1) + 1;
      const next = `${value.slice(0, lineStart)}${before}${value.slice(lineStart)}`;
      set('body', next);
      requestAnimationFrame(() => { area.focus(); area.setSelectionRange(start + before.length, end + before.length); });
      return;
    } else {
      insert = `${before}${selected}${after}`;
    }
    const next = `${value.slice(0, start)}${insert}${value.slice(end)}`;
    set('body', next);
    requestAnimationFrame(() => { area.focus(); area.setSelectionRange(start + before.length, start + before.length + selected.length); });
  }

  async function uploadImage(file: File): Promise<string | null> {
    if (!IMAGE_TYPES.split(',').includes(file.type)) { setMessage({ ok: false, text: 'Use a PNG, JPEG, WebP or GIF image.' }); return null; }
    if (file.size > MAX_IMAGE_BYTES) { setMessage({ ok: false, text: 'Images can be up to 10 MB.' }); return null; }
    setUploading(true);
    try {
      return await uploadFileToStorage(async (filename, contentType) => (await requestUpload({ variables: { filename, contentType } })).data.requestUploadUrl, file);
    } catch (error: any) {
      setMessage({ ok: false, text: error?.graphQLErrors?.[0]?.message ?? error?.message ?? 'The image could not be uploaded.' });
      return null;
    } finally {
      setUploading(false);
    }
  }

  async function insertImage(file: File) {
    const url = await uploadImage(file);
    if (!url) return;
    const alt = window.prompt('Describe the image in a few words (for people who cannot see it):', '') ?? '';
    format(`![${alt.replace(/[[\]]/g, '')}](${url})\n`, '', '', false);
  }

  function input() {
    return {
      kind: form.kind,
      title: form.title.trim() || null,
      summary: form.summary.trim() || null,
      body: form.body,
      coverImageUrl: form.coverImageUrl || null,
      coverImageAlt: form.coverImageAlt.trim() || null,
      category: form.category,
      tags: form.tags.split(',').map((tag) => tag.trim()).filter(Boolean),
      language: form.language,
    };
  }

  async function onSave(andPublish: boolean) {
    setMessage(null);
    try {
      const { data } = await save({ variables: { id: postId, input: input() } });
      const result = data.saveBlogPost;
      const post = result.post;
      setStatus(post.status);
      setSlug(post.slug);
      if (!postId) {
        setPostId(post.id);
        window.history.replaceState(null, '', `/dashboard/blog/${post.id}`);
      }
      if (andPublish && result.outcome === 'SAVED') {
        const published = (await publish({ variables: { id: post.id } })).data.publishBlogPost;
        setStatus(published.post.status);
        setMessage(publishMessage(published));
        return;
      }
      setMessage(publishMessage(result));
    } catch (error: any) {
      setMessage({ ok: false, text: error?.graphQLErrors?.[0]?.message ?? error?.message ?? 'Your post could not be saved.' });
    }
  }

  if (!isNew && loading && !loaded) return <p className="px-6 py-16 text-center text-sm text-gray-500">Loading…</p>;
  if (!isNew && !loading && !loaded?.myBlogPost) return <p className="px-6 py-16 text-center text-sm text-gray-500">This post does not exist or is not yours.</p>;

  const live = status === 'PUBLISHED' || status === 'HELD';
  const busy = saving || publishing || uploading;
  const tool = 'inline-flex h-9 w-9 items-center justify-center rounded-md text-gray-600 hover:bg-gray-100 hover:text-ink';

  return (
    <main className="mx-auto box-content max-w-6xl px-4 py-8 sm:px-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Link href="/dashboard/blog" className="inline-flex items-center gap-1 text-sm text-gray-600 hover:text-gray-900"><ArrowLeft className="h-4 w-4" /> My posts</Link>
        <p className="text-sm text-muted">
          {BLOG_STATUS_LABELS[status] ?? status}
          {status === 'PUBLISHED' && slug && <> · <Link href={`/blog/${slug}`} target="_blank" className="text-primary-700 underline">view on the blog</Link></>}
        </p>
      </div>

      <div className="mt-4 flex gap-2" role="radiogroup" aria-label="Kind">
        {(['ARTICLE', 'POST'] as const).map((kind) => (
          <button
            key={kind}
            type="button"
            role="radio"
            aria-checked={form.kind === kind}
            onClick={() => set('kind', kind)}
            className={`rounded-full border px-4 py-1.5 text-sm ${form.kind === kind ? 'border-primary-600 bg-primary-600 text-white' : 'border-gray-200 bg-white text-gray-700'}`}
          >
            {kind === 'ARTICLE' ? 'Article - long, with a title' : 'Post - short, like a social post'}
          </button>
        ))}
      </div>

      <div className="mt-6 grid gap-6 lg:grid-cols-[minmax(0,1fr)_18rem]">
        <div className="space-y-4">
          <input
            value={form.title}
            onChange={(event) => set('title', event.target.value)}
            maxLength={140}
            placeholder={form.kind === 'ARTICLE' ? 'Title' : 'Title (optional - otherwise the first words)'}
            aria-label="Title"
            className="w-full border-0 border-b border-gray-200 bg-transparent px-0 py-2 font-serif text-3xl font-bold text-ink placeholder:text-gray-300 focus:border-primary-500 focus:ring-0"
          />
          {form.kind === 'ARTICLE' && (
            <textarea
              value={form.summary}
              onChange={(event) => set('summary', event.target.value)}
              maxLength={300}
              rows={2}
              placeholder="Summary - one or two sentences, shown in lists and link previews"
              aria-label="Summary"
              className="input w-full"
            />
          )}

          <div className="card overflow-hidden p-0">
            <div className="flex flex-wrap items-center gap-1 border-b border-gray-100 px-2 py-1.5">
              <button type="button" className={tool} onClick={() => format('**', '**')} aria-label="Bold" title="Bold"><Bold className="h-4 w-4" /></button>
              <button type="button" className={tool} onClick={() => format('*', '*')} aria-label="Italic" title="Italic"><Italic className="h-4 w-4" /></button>
              <button type="button" className={tool} onClick={() => format('## ', '', '', true)} aria-label="Heading" title="Heading"><Heading2 className="h-4 w-4" /></button>
              <button type="button" className={tool} onClick={() => format('### ', '', '', true)} aria-label="Subheading" title="Subheading"><Heading3 className="h-4 w-4" /></button>
              <button type="button" className={tool} onClick={() => format('- ', '', '', true)} aria-label="Bullet list" title="Bullet list"><List className="h-4 w-4" /></button>
              <button type="button" className={tool} onClick={() => format('1. ', '', '', true)} aria-label="Numbered list" title="Numbered list"><ListOrdered className="h-4 w-4" /></button>
              <button type="button" className={tool} onClick={() => format('> ', '', '', true)} aria-label="Quote" title="Quote"><Quote className="h-4 w-4" /></button>
              <button
                type="button"
                className={tool}
                onClick={() => { const url = window.prompt('Link (https://… or /courses/…):', 'https://'); if (url) format('[', `](${url.trim()})`, 'link text'); }}
                aria-label="Link"
                title="Link"
              >
                <Link2 className="h-4 w-4" />
              </button>
              <button type="button" className={tool} onClick={() => bodyImage.current?.click()} aria-label="Image" title="Image" disabled={uploading}>
                {uploading ? <Loader2 className="h-4 w-4 animate-spin" /> : <ImagePlus className="h-4 w-4" />}
              </button>
              <input ref={bodyImage} type="file" accept={IMAGE_TYPES} className="hidden" onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ''; if (file) void insertImage(file); }} />
              <div className="ml-auto flex rounded-lg bg-gray-100 p-0.5 text-sm lg:hidden">
                {(['write', 'preview'] as const).map((value) => (
                  <button key={value} type="button" onClick={() => setTab(value)} className={`rounded-md px-3 py-1 ${tab === value ? 'bg-white shadow-sm' : 'text-gray-600'}`}>
                    {value === 'write' ? 'Write' : 'Preview'}
                  </button>
                ))}
              </div>
            </div>
            <div className="grid lg:grid-cols-2">
              <textarea
                ref={body}
                value={form.body}
                onChange={(event) => set('body', event.target.value)}
                rows={22}
                maxLength={form.kind === 'ARTICLE' ? 60000 : 5000}
                placeholder={'Write here. **bold**, *italic*, ## heading, - list, [link](https://…)'}
                aria-label="Text"
                data-testid="blog-body"
                className={`min-h-[24rem] w-full resize-y border-0 p-4 font-mono text-sm focus:ring-0 lg:block lg:border-r lg:border-gray-100 ${tab === 'write' ? 'block' : 'hidden'}`}
              />
              <div className={`min-h-[24rem] overflow-auto p-5 lg:block ${tab === 'preview' ? 'block' : 'hidden'}`} data-testid="blog-preview">
                {form.body.trim() ? <BlogMarkdown body={form.body} /> : <p className="text-sm text-gray-400">The preview appears here.</p>}
              </div>
            </div>
            <p className="border-t border-gray-100 px-4 py-2 text-xs text-muted">
              {form.body.length.toLocaleString('en')} / {(form.kind === 'ARTICLE' ? 60000 : 5000).toLocaleString('en')} characters.
              Links to other websites (except YouTube, Spotify, IMSLP, Wikipedia and similar) are checked by an admin first.
            </p>
          </div>
        </div>

        <aside className="space-y-4">
          <div className="card space-y-3 p-4">
            <label className="block text-sm">
              <span className="font-medium text-gray-700">Category</span>
              <select value={form.category} onChange={(event) => set('category', event.target.value)} className="input mt-1 w-full">
                {(context?.blogCategories ?? []).map((category: any) => <option key={category.id} value={category.id}>{category.label}</option>)}
              </select>
            </label>
            <label className="block text-sm">
              <span className="font-medium text-gray-700">Tags</span>
              <input value={form.tags} onChange={(event) => set('tags', event.target.value)} placeholder="piano, practice, jazz" className="input mt-1 w-full" />
              <span className="mt-1 block text-xs text-muted">Up to 8, separated by commas.</span>
            </label>
            <label className="block text-sm">
              <span className="font-medium text-gray-700">Language</span>
              <select value={form.language} onChange={(event) => set('language', event.target.value)} className="input mt-1 w-full">
                {LANGUAGES.map((language) => <option key={language.id} value={language.id}>{language.label}</option>)}
              </select>
            </label>
          </div>

          <div className="card space-y-3 p-4">
            <p className="text-sm font-medium text-gray-700">Cover image</p>
            {form.coverImageUrl ? (
              <div className="relative">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={form.coverImageUrl} alt="" className="aspect-[16/9] w-full rounded-lg object-cover" />
                <button type="button" onClick={() => { set('coverImageUrl', ''); set('coverImageAlt', ''); }} className="absolute right-2 top-2 rounded-full bg-white/90 p-1 text-gray-700 shadow" aria-label="Remove cover image">
                  <X className="h-4 w-4" />
                </button>
              </div>
            ) : (
              <button type="button" onClick={() => coverImage.current?.click()} disabled={uploading} className="flex aspect-[16/9] w-full flex-col items-center justify-center gap-1 rounded-lg border border-dashed border-gray-300 text-sm text-gray-500 hover:border-primary-300 hover:text-primary-700">
                {uploading ? <Loader2 className="h-5 w-5 animate-spin" /> : <Upload className="h-5 w-5" />} Add a cover image
              </button>
            )}
            <input ref={coverImage} type="file" accept={IMAGE_TYPES} className="hidden" onChange={async (event) => { const file = event.target.files?.[0]; event.target.value = ''; if (file) { const url = await uploadImage(file); if (url) set('coverImageUrl', url); } }} />
            {form.coverImageUrl && (
              <input value={form.coverImageAlt} onChange={(event) => set('coverImageAlt', event.target.value)} maxLength={200} placeholder="Describe the image (required)" aria-label="Cover image description" className="input w-full text-sm" />
            )}
            <p className="text-xs text-muted">Without a cover, link previews show the title on our brand colours.</p>
          </div>

          {message && (
            <p className={`rounded-lg px-3 py-2 text-sm ${message.ok ? 'bg-emerald-50 text-emerald-800' : 'bg-amber-50 text-amber-900'}`} role="status" data-testid="blog-editor-message">{message.text}</p>
          )}

          <div className="flex flex-col gap-2">
            {live ? (
              <button type="button" onClick={() => onSave(false)} disabled={busy} className="btn-primary" data-testid="blog-update">{saving ? 'Saving…' : 'Update the live post'}</button>
            ) : (
              <>
                <button type="button" onClick={() => onSave(true)} disabled={busy} className="btn-primary" data-testid="blog-publish">{busy ? 'Working…' : 'Publish'}</button>
                <button type="button" onClick={() => onSave(false)} disabled={busy} className="btn-secondary" data-testid="blog-save">{saving ? 'Saving…' : 'Save draft'}</button>
              </>
            )}
            <p className="text-xs text-muted">
              Publishing checks the text automatically: it goes live at once, or an admin checks it first if something needs a look.
              By publishing you confirm you have the rights to the text and images (see the <Link href="/terms" className="underline">terms of use</Link>).
            </p>
          </div>
        </aside>
      </div>
    </main>
  );
}

export default function BlogEditorPage() {
  return (
    <RoleGate allow={['TEACHER', 'ADMIN']} callbackUrl="/dashboard/blog">
      <Editor />
    </RoleGate>
  );
}
