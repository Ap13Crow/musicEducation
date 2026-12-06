import type { Metadata } from 'next';
import type { ReactNode } from 'react';

export const metadata: Metadata = {
  title: 'Digitise your cassettes, CDs and records',
  description:
    'We collect your cassettes, CDs and vinyl at home, digitise them with care in our studio and keep the recordings privately in your Library.',
};

export default function DigitiseLayout({ children }: { children: ReactNode }) {
  return children;
}
