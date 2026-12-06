import type { ReactNode } from 'react';

// Small building blocks shared by the Admin > Digitisation sections.

export function Section({ title, intro, children, actions }: { title: string; intro?: ReactNode; children: ReactNode; actions?: ReactNode }) {
  return (
    <section className="rounded-xl border border-gray-200 bg-white p-5">
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">{title}</h2>
          {intro && <p className="mt-1 text-sm text-gray-600">{intro}</p>}
        </div>
        {actions}
      </div>
      {children}
    </section>
  );
}

export function Field({ label, children, hint, className = '' }: { label: string; children: ReactNode; hint?: string; className?: string }) {
  return (
    <label className={`block text-sm ${className}`}>
      <span className="font-medium text-gray-700">{label}</span>
      <div className="mt-1">{children}</div>
      {hint && <span className="mt-1 block text-xs text-gray-500">{hint}</span>}
    </label>
  );
}

export function Message({ message }: { message: { ok: boolean; text: string } | null }) {
  if (!message) return null;
  return <p className={`text-sm ${message.ok ? 'text-green-700' : 'text-red-700'}`} role="status">{message.text}</p>;
}

export const errorText = (error: any, fallback: string) => error?.graphQLErrors?.[0]?.message ?? error?.message ?? fallback;

export function when(value: string | null | undefined): string {
  return value ? new Date(value).toLocaleString() : '-';
}
