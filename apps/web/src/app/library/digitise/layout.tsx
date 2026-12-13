import type { Metadata } from 'next';
import type { ReactNode } from 'react';

export const metadata: Metadata = {
  title: 'Digitise your cassettes, CDs and records',
  description:
    'Send us your cassettes, CDs and vinyl with a prepaid label - we digitise them with care in our studio and keep the recordings privately in your Library.',
};

export default function DigitiseLayout({ children }: { children: ReactNode }) {
  return children;
}
