'use client';

import Link from 'next/link';
import { PenLine } from 'lucide-react';
import { useSession } from 'next-auth/react';
import { hasRole } from '@/lib/roles';

// Teachers and admins write posts and articles; everyone else reads.
export function WriteButton() {
  const { data: session } = useSession();
  if (!hasRole(session?.roles, 'TEACHER', 'ADMIN')) return null;
  return (
    <Link href="/dashboard/blog" className="btn-primary inline-flex items-center gap-2" data-testid="blog-write">
      <PenLine className="h-4 w-4" /> Write a post
    </Link>
  );
}
