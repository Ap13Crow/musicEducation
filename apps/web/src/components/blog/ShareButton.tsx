'use client';

import { useEffect, useRef, useState } from 'react';
import { Check, Copy, Facebook, Linkedin, Mail, MessageCircle, Share2 } from 'lucide-react';

// Share a post: the phone's own share sheet (TikTok, Instagram, WhatsApp and
// every other app installed), or on a computer Facebook, X, LinkedIn,
// WhatsApp, e-mail and "copy link". The shared link carries Open Graph and
// Twitter card data, so it shows as a preview card.
export function ShareButton({ url, title }: { url: string; title: string }) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => { if (!box.current?.contains(event.target as Node)) setOpen(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', escape); };
  }, [open]);

  async function share() {
    const nav = navigator as Navigator & { share?: (data: ShareData) => Promise<void> };
    if (nav.share && window.matchMedia('(pointer: coarse)').matches) {
      try {
        await nav.share({ title, url });
        return;
      } catch {
        // Cancelled - nothing to do.
        return;
      }
    }
    setOpen((value) => !value);
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      window.prompt('Copy this link', url);
    }
  }

  const encoded = encodeURIComponent(url);
  const text = encodeURIComponent(title);
  const targets = [
    { label: 'Facebook', icon: Facebook, href: `https://www.facebook.com/sharer/sharer.php?u=${encoded}` },
    { label: 'X', icon: Share2, href: `https://x.com/intent/post?url=${encoded}&text=${text}` },
    { label: 'LinkedIn', icon: Linkedin, href: `https://www.linkedin.com/sharing/share-offsite/?url=${encoded}` },
    { label: 'WhatsApp', icon: MessageCircle, href: `https://wa.me/?text=${text}%20${encoded}` },
    { label: 'E-mail', icon: Mail, href: `mailto:?subject=${text}&body=${encoded}` },
  ];

  return (
    <div className="relative" ref={box}>
      <button type="button" onClick={share} className="btn-secondary inline-flex items-center gap-2" aria-expanded={open} data-testid="blog-share">
        <Share2 className="h-4 w-4" /> Share
      </button>
      {open && (
        <div className="absolute right-0 z-20 mt-2 w-56 rounded-xl border border-gray-200 bg-white p-1.5 shadow-lg" role="menu">
          {targets.map((target) => (
            <a key={target.label} href={target.href} target="_blank" rel="noopener noreferrer" role="menuitem" className="flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm text-gray-700 hover:bg-gray-50">
              <target.icon className="h-4 w-4 text-gray-500" /> {target.label}
            </a>
          ))}
          <button type="button" onClick={copy} role="menuitem" className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-sm text-gray-700 hover:bg-gray-50">
            {copied ? <Check className="h-4 w-4 text-emerald-600" /> : <Copy className="h-4 w-4 text-gray-500" />} {copied ? 'Link copied' : 'Copy link'}
          </button>
        </div>
      )}
    </div>
  );
}
