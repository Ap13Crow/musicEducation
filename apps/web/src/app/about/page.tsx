import Link from 'next/link';
import type { Metadata } from 'next';
import { BookOpen, CalendarDays, Disc3, GraduationCap, HeartHandshake, Library, Lock, Scale, Users } from 'lucide-react';

export const metadata: Metadata = {
  title: 'About',
  description:
    'MyMusic.Coach brings teachers, courses, events and a library of scores and recordings together - for every instrument, style and level.',
};

// What the platform is and how it treats students and teachers. Keep in step
// with the terms of use (/terms) when features or rules change.

const OFFERS = [
  {
    icon: Users,
    title: 'Find a teacher',
    text: 'Book private lessons online or in person, buy lesson packages or a subscription with the teacher you like.',
    href: '/teachers',
  },
  {
    icon: GraduationCap,
    title: 'Explore courses',
    text: 'Video lessons, slides and quizzes that save your progress. MyMusic.Coach Plus opens every paid course with one membership.',
    href: '/courses',
  },
  {
    icon: CalendarDays,
    title: 'Discover events',
    text: 'Concerts, workshops and masterclasses near you and online, with tickets and recordings.',
    href: '/events',
  },
  {
    icon: Library,
    title: 'Explore the Library',
    text: 'Historical scores, books and recordings from public libraries and open collections, with a player and restored listening versions.',
    href: '/library',
  },
  {
    icon: Disc3,
    title: 'Digitise your recordings',
    text: 'Send us your cassettes, records and CDs with a prepaid label. We transfer them in our studio and keep them privately in your Library.',
    href: '/library/digitise',
  },
  {
    icon: BookOpen,
    title: 'Learn together',
    text: 'Teachers write about practice, repertoire and technique on the blog. Ask questions and join the conversation in the comments.',
    href: '/blog',
  },
];

const PRINCIPLES = [
  {
    icon: HeartHandshake,
    title: 'Fair to teachers',
    text: 'Teachers keep 85% of what students pay them. Two thirds of every MyMusic.Coach Plus membership goes to the teachers whose courses members complete.',
  },
  {
    icon: Lock,
    title: 'Private by default',
    text: 'Your recordings and your contact details are yours. No advertising, no tracking cookies, and we never sell data.',
  },
  {
    icon: Scale,
    title: 'Open source',
    text: 'The whole platform is developed in the open under the Apache 2.0 licence - anyone can read the code and suggest improvements.',
  },
];

export default function AboutPage() {
  return (
    <main className="mx-auto box-content max-w-4xl px-6 py-16">
      <p className="text-sm font-semibold uppercase tracking-wide text-primary-700">About us</p>
      <h1 className="mt-2 text-4xl font-bold text-ink">Make music part of your life</h1>
      <p className="mt-4 text-lg text-gray-700">
        MyMusic.Coach is an international music platform for every instrument, style and level. Whether you pick up an instrument for the
        first time, come back to it after years or teach it for a living, you find the people, the courses, the music and the events that
        help you grow - all in one place.
      </p>

      <h2 className="mt-12 text-2xl font-semibold text-ink">What you can do here</h2>
      <ul className="mt-6 grid gap-4 sm:grid-cols-2">
        {OFFERS.map((offer) => (
          <li key={offer.title}>
            <Link href={offer.href} className="card flex h-full gap-3 p-5 transition hover:border-primary-300">
              <offer.icon className="mt-0.5 h-5 w-5 shrink-0 text-primary-600" />
              <span>
                <span className="block font-semibold text-ink">{offer.title}</span>
                <span className="mt-1 block text-sm text-gray-600">{offer.text}</span>
              </span>
            </Link>
          </li>
        ))}
      </ul>

      <div className="mt-12 grid gap-6 md:grid-cols-2">
        <section className="card p-6">
          <h2 className="text-xl font-semibold text-ink">For students</h2>
          <ul className="mt-3 list-disc space-y-2 pl-5 text-sm text-gray-700">
            <li>Learn at your own pace with courses, or with a teacher who knows your instrument and style.</li>
            <li>Not sure where to start? Our optional guidance takes about five minutes and suggests a path.</li>
            <li>Cancel a lesson on time and get your money or lesson credit back - always when the teacher cancels.</li>
            <li>Earn experience points as you learn and keep your scores and recordings in your own folders.</li>
          </ul>
        </section>
        <section className="card p-6">
          <h2 className="text-xl font-semibold text-ink">For teachers</h2>
          <ul className="mt-3 list-disc space-y-2 pl-5 text-sm text-gray-700">
            <li>Publish courses and events, set your prices, availability and lesson rules.</li>
            <li>Offer lesson packages and subscriptions, and get paid to your own Stripe account.</li>
            <li>Use the Library&rsquo;s public-domain scores and recordings in your teaching.</li>
            <li>
              Every teacher is reviewed before their profile goes live.{' '}
              <Link href="/become-teacher" className="font-medium text-primary-700 hover:underline">Apply to teach</Link>
            </li>
          </ul>
        </section>
      </div>

      <h2 className="mt-12 text-2xl font-semibold text-ink">The Library</h2>
      <p className="mt-3 text-gray-700">
        The Library gathers scores, books and recordings from the Bibliothèque nationale de France (Gallica), the Deutsche Nationalbibliothek,
        the Internet Archive&rsquo;s Great 78 Project, Musopen, OpenScore, Mutopia and Europeana. Historical recordings come with restored
        listening versions next to the untouched original, and teachers add their own recordings.
      </p>

      <h2 className="mt-12 text-2xl font-semibold text-ink">What we stand for</h2>
      <ul className="mt-6 grid gap-4 md:grid-cols-3">
        {PRINCIPLES.map((principle) => (
          <li key={principle.title} className="card p-5">
            <principle.icon className="h-5 w-5 text-primary-600" />
            <p className="mt-3 font-semibold text-ink">{principle.title}</p>
            <p className="mt-1 text-sm text-gray-600">{principle.text}</p>
          </li>
        ))}
      </ul>

      <section className="mt-12 rounded-xl border border-line bg-surface p-6">
        <h2 className="text-xl font-semibold text-ink">Questions?</h2>
        <p className="mt-2 text-sm text-gray-700">
          Write to us through the <Link href="/support" className="font-medium text-primary-700 hover:underline">Support page</Link> - we answer
          within one working day. The details of how we work are in our{' '}
          <Link href="/terms" className="font-medium text-primary-700 hover:underline">terms of use</Link> and our{' '}
          <Link href="/privacy" className="font-medium text-primary-700 hover:underline">privacy policy</Link>.
        </p>
      </section>
    </main>
  );
}
