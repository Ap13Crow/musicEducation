import Link from 'next/link';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';

// Blog posts and articles (docs/plans/blog.md): Markdown with tables, task
// lists and images, rendered to React elements. Raw HTML is never rendered
// and the output is sanitised, so nothing in a post can run as code. Works
// on the server (blog pages) and in the browser (the editor's preview).

const schema = {
  ...defaultSchema,
  // Only web, mail and site-relative links; images only from https or our
  // own files.
  protocols: { ...defaultSchema.protocols, href: ['https', 'mailto'], src: ['https'] },
};

const components: Components = {
  h1: ({ children }) => <h2 className="mt-10 font-serif text-3xl font-bold text-ink">{children}</h2>,
  h2: ({ children }) => <h2 className="mt-10 font-serif text-2xl font-bold text-ink">{children}</h2>,
  h3: ({ children }) => <h3 className="mt-8 text-xl font-semibold text-ink">{children}</h3>,
  h4: ({ children }) => <h4 className="mt-6 text-lg font-semibold text-ink">{children}</h4>,
  p: ({ children }) => <p className="mt-4 leading-relaxed">{children}</p>,
  ul: ({ children, className }) => <ul className={`mt-4 space-y-1.5 pl-6 ${className?.includes('contains-task-list') ? 'list-none pl-1' : 'list-disc'}`}>{children}</ul>,
  ol: ({ children }) => <ol className="mt-4 list-decimal space-y-1.5 pl-6">{children}</ol>,
  li: ({ children }) => <li className="leading-relaxed">{children}</li>,
  blockquote: ({ children }) => <blockquote className="mt-6 border-l-4 border-primary-200 pl-4 italic text-gray-700">{children}</blockquote>,
  hr: () => <hr className="my-8 border-gray-200" />,
  strong: ({ children }) => <strong className="font-semibold text-ink">{children}</strong>,
  code: ({ children }) => <code className="rounded bg-gray-100 px-1.5 py-0.5 font-mono text-[0.9em]">{children}</code>,
  pre: ({ children }) => <pre className="mt-4 overflow-x-auto rounded-lg bg-gray-900 p-4 text-sm text-gray-100 [&_code]:bg-transparent [&_code]:p-0 [&_code]:text-gray-100">{children}</pre>,
  table: ({ children }) => (
    <div className="mt-6 overflow-x-auto">
      <table className="w-full border-collapse text-sm">{children}</table>
    </div>
  ),
  th: ({ children }) => <th className="border-b-2 border-gray-200 px-3 py-2 text-left font-semibold text-ink">{children}</th>,
  td: ({ children }) => <td className="border-b border-gray-100 px-3 py-2 align-top">{children}</td>,
  a: ({ href, children }) => {
    const url = href ?? '';
    if (url.startsWith('/') && !url.startsWith('//')) {
      return <Link href={url} className="text-primary-700 underline underline-offset-2 hover:text-primary-800">{children}</Link>;
    }
    return (
      <a href={url} target="_blank" rel="noopener noreferrer nofollow ugc" className="text-primary-700 underline underline-offset-2 hover:text-primary-800">
        {children}
      </a>
    );
  },
  img: ({ src, alt }) => (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={typeof src === 'string' ? src : ''} alt={alt ?? ''} loading="lazy" className="mt-6 h-auto max-w-full rounded-xl" />
  ),
};

// Site-relative images (/api/files/...) pass the sanitiser's https-only src
// rule by being made absolute first.
function absoluteImages(markdown: string): string {
  const origin = (process.env.NEXT_PUBLIC_APP_URL ?? 'https://mymusic.coach').replace(/\/$/, '');
  return markdown.replace(/(!\[[^\]]*\]\(\s*<?)(\/(?!\/))/g, `$1${origin}/`);
}

export function BlogMarkdown({ body, className = '' }: { body: string; className?: string }) {
  return (
    <div className={`text-[1.0625rem] text-gray-800 [&>*:first-child]:mt-0 ${className}`}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[[rehypeSanitize, schema]]}
        components={components}
        skipHtml
        urlTransform={(url) => {
          // Site-relative links stay as they are; everything else must be
          // https or mailto (the sanitiser drops the rest).
          if (url.startsWith('/') && !url.startsWith('//')) return url;
          return /^(https:|mailto:)/i.test(url) ? url : '';
        }}
      >
        {absoluteImages(body)}
      </ReactMarkdown>
    </div>
  );
}
