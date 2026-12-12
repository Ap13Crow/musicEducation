import { NextRequest, NextResponse } from 'next/server';

// Same-origin proxy for apps/api's /digitisation/* file routes: published
// policy PDFs, Swiss Post label PDFs and the ZIP of an order's recordings.
// The label and ZIP routes check their own signed ?t= link; the body is
// streamed through (a ZIP can be several GB).
const GRAPHQL_UPSTREAM =
  process.env.GRAPHQL_SERVER_URL ?? process.env.INTERNAL_GRAPHQL_URL ?? 'http://api:4000/graphql';
const API_ORIGIN = GRAPHQL_UPSTREAM.replace(/\/graphql\/?$/, '');
const PASSTHROUGH_HEADERS = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control', 'content-disposition'];

export async function GET(req: NextRequest, { params: paramsPromise }: { params: Promise<{ path: string[] }> }) {
  const params = await paramsPromise;
  try {
    const path = params.path.map(encodeURIComponent).join('/');
    const range = req.headers.get('range');
    const upstream = await fetch(`${API_ORIGIN}/digitisation/${path}${req.nextUrl.search}`, {
      cache: 'no-store',
      headers: range ? { range } : undefined,
    });
    const headers = new Headers();
    for (const name of PASSTHROUGH_HEADERS) {
      const value = upstream.headers.get(name);
      if (value) headers.set(name, value);
    }
    return new NextResponse(upstream.body, { status: upstream.status, headers });
  } catch (_err) {
    return new NextResponse('This file is temporarily unavailable.', { status: 503 });
  }
}
