'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { signIn, useSession } from 'next-auth/react';
import { Plus, X } from 'lucide-react';
import { hasRole } from '@/lib/roles';

// The round "+" in the lower right corner of the blog.
//  - On /blog it writes a new post or article: coloured for teachers and
//    admins, greyed out for visitors and students.
//  - On a post or article it adds a comment: coloured for anyone signed in,
//    greyed out only for visitors.
// A greyed-out button stays tappable and says why (with a log-in button
// where logging in helps), instead of doing nothing.
export function BlogAddButton({ mode }: { mode: 'write' | 'comment' }) {
  const router = useRouter();
  const { data: session, status } = useSession();
  const [hint, setHint] = useState(false);
  const signedIn = status === 'authenticated';
  const enabled = mode === 'write' ? signedIn && hasRole(session?.roles, 'TEACHER', 'ADMIN') : signedIn;
  const label = mode === 'write' ? 'Write a post or article' : 'Add a comment';
  const message = mode === 'write'
    ? signedIn ? 'Only teachers write posts and articles. You can comment on any of them.' : 'Teachers write the posts and articles here. Log in if you teach with us.'
    : 'Log in to comment.';

  // Keep the end of the footer clear of the button.
  const buttonRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = document.documentElement;
    const update = () => {
      const box = buttonRef.current?.getBoundingClientRect();
      root.style.setProperty('--fixed-bottom-bar', box ? `${Math.ceil(window.innerHeight - box.top) + 8}px` : '0px');
    };
    update();
    window.addEventListener('resize', update);
    return () => { window.removeEventListener('resize', update); root.style.removeProperty('--fixed-bottom-bar'); };
  }, []);

  useEffect(() => {
    if (!hint) return;
    const timer = setTimeout(() => setHint(false), 6000);
    return () => clearTimeout(timer);
  }, [hint]);

  const act = () => {
    if (!enabled) { setHint((shown) => !shown); return; }
    if (mode === 'write') { router.push('/dashboard/blog'); return; }
    const comments = document.getElementById('comments');
    comments?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    window.history.replaceState(null, '', '#comments');
    setTimeout(() => (document.querySelector('[data-testid="comment-input"]') as HTMLTextAreaElement | null)?.focus({ preventScroll: true }), 400);
  };

  return (
    <div
      ref={buttonRef}
      className="fixed right-4 z-40 flex flex-col items-end gap-2 print:hidden sm:right-6"
      style={{ bottom: 'calc(1rem + env(safe-area-inset-bottom))' }}
    >
      {hint && !enabled && (
        <div role="status" className="flex max-w-[18rem] items-start gap-2 rounded-xl border border-gray-200 bg-white p-3 text-sm text-gray-700 shadow-lg" data-testid="blog-add-hint">
          <div className="space-y-2">
            <p>{message}</p>
            {!signedIn && (
              <button
                type="button"
                className="btn-primary text-sm"
                onClick={() => void signIn('keycloak', { callbackUrl: `${window.location.pathname}${mode === 'comment' ? '#comments' : ''}` })}
              >
                Log in
              </button>
            )}
          </div>
          <button type="button" onClick={() => setHint(false)} className="rounded-full p-0.5 text-gray-400 hover:text-gray-700" aria-label="Close"><X className="h-4 w-4" /></button>
        </div>
      )}
      <button
        type="button"
        onClick={act}
        aria-label={label}
        aria-disabled={!enabled}
        title={enabled ? label : message}
        data-testid="blog-add"
        data-enabled={enabled ? 'true' : 'false'}
        className={`flex h-14 w-14 items-center justify-center rounded-full shadow-lg transition-colors focus:outline-none focus-visible:ring-4 ${
          enabled
            ? 'bg-primary-600 text-white hover:bg-primary-700 focus-visible:ring-primary-200'
            : 'cursor-not-allowed bg-gray-300 text-white focus-visible:ring-gray-200'
        }`}
      >
        <Plus className="h-7 w-7" strokeWidth={2.5} />
      </button>
    </div>
  );
}
