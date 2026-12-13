import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { getPillar, type PillarKey } from '@/lib/pillars';

/** Page header for a main page: chip, title, intro text. */
export function PageHeader({ chip, title, children }: { chip: { label: string; icon: LucideIcon; className: string }; title: string; children?: ReactNode }) {
  const Icon = chip.icon;
  return (
    <>
      <p className={`mb-3 inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold ${chip.className}`}>
        <Icon className="h-3.5 w-3.5" />
        {chip.label}
      </p>
      <h1 className="mb-3 text-3xl font-bold text-ink sm:text-4xl">{title}</h1>
      {children && <p className="max-w-3xl text-muted">{children}</p>}
    </>
  );
}

/** Page header for a pillar's main page: pillar chip, title, intro text. */
export function PillarHeader({ pillar, title, children }: { pillar: PillarKey; title: string; children?: ReactNode }) {
  const p = getPillar(pillar);
  return <PageHeader chip={{ label: p.label, icon: p.icon, className: p.iconClass }} title={title}>{children}</PageHeader>;
}
