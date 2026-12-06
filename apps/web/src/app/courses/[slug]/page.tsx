'use client';

import { useState } from 'react';
import { gql, useQuery, useMutation } from '@apollo/client';
import { useParams } from 'next/navigation';
import { useSession, signIn } from 'next-auth/react';
import Link from 'next/link';
import { languageName } from '@/lib/courseLanguage';
import { PlusUpsellDialog } from '@/components/membership/PlusUpsellDialog';
import { BookOpen, Clock, Star, Users, Play, Lock, ArrowLeft, CheckCircle } from 'lucide-react';

const ENROLL_IN_COURSE = gql`
  mutation EnrollInCourse($courseId: ID!) {
    enrollInCourse(courseId: $courseId) { id courseId progress }
  }
`;

const CREATE_CHECKOUT_SESSION = gql`
  mutation CreateCheckoutSession($type: String!, $refId: ID!) {
    createCheckoutSession(type: $type, refId: $refId) { checkoutUrl }
  }
`;

const GET_COURSE = gql`
  query GetCourse($slug: String) {
    course(slug: $slug) {
      id slug title description shortSummary thumbnailUrl
      price currency level status language
      translations { slug language title }
      instruments musicStyles isFreeTier
      avgRating totalReviews totalEnrollments totalDurationMin
      myAccess { enrolled hasAccess reason freeReason }
      canManage
      teacher {
        id headline
        user { displayName avatarUrl }
        avgRating totalReviews yearsExperience instruments
      }
      sections {
        id title order
        lessons { id title description durationMin order isFreePreview xpReward }
      }
      reviews(page: 1, limit: 5) {
        nodes { id rating comment createdAt author { displayName avatarUrl } }
        pageInfo { totalCount }
      }
    }
    membershipOffer { available monthlyPrice yearlyPrice currency }
  }
`;

// Why this viewer starts without paying (lib/courseAccess.ts on the API).
const FREE_REASON_TEXT: Record<string, string> = {
  FREE: 'Free course',
  MEMBERSHIP: 'Included in your mymusic.coach Plus membership',
  TEACHER_SUBSCRIPTION: "Included in your subscription with this course's teacher",
  TEACHER_STUDENT: 'Free for students of this teacher',
  INVITATION: 'Your teacher invited you - free for you',
};

export default function CourseDetailPage() {
  const params = useParams();
  const slug = params.slug as string;
  const { data: session } = useSession();
  const liveApiEnabled = process.env.NEXT_PUBLIC_ENABLE_LIVE_API === 'true';

  const { data, loading, error } = useQuery(GET_COURSE, {
    variables: { slug },
    skip: !liveApiEnabled,
  });

  const [enrollFree, { loading: enrolling, data: enrollData }] = useMutation(ENROLL_IN_COURSE);
  const [createCheckout, { loading: checkingOut }] = useMutation(CREATE_CHECKOUT_SESSION);

  // Course.myAccess is null for visitors who aren't signed in - this query
  // must not ask for anything that needs a login (myEnrollments did, and
  // failed the whole page for every visitor).
  const access = data?.course?.myAccess;
  // Enrolled with open lessons; a lapsed membership enrollment needs renewing.
  const enrolled = Boolean(enrollData?.enrollInCourse) || Boolean(access?.hasAccess);
  const freeReason: string | null = access?.freeReason ?? (Number(data?.course?.price) === 0 ? 'FREE' : null);
  const membership = data?.membershipOffer;


  // While Plus is on sale, buying a single course first shows the membership.
  const [upsellOpen, setUpsellOpen] = useState(false);

  async function handleEnroll() {
    if (!course?.id || !liveApiEnabled) return;
    if (freeReason) {
      await enrollFree({ variables: { courseId: course.id } });
    } else if (membership?.available && !upsellOpen) {
      setUpsellOpen(true);
    } else {
      await buySingle();
    }
  }

  async function buySingle() {
    if (!course?.id) return;
    const { data: checkoutData } = await createCheckout({
      variables: { type: 'course', refId: course.id },
    });
    if (checkoutData?.createCheckoutSession?.checkoutUrl) {
      window.location.href = checkoutData.createCheckoutSession.checkoutUrl;
    }
  }

  const course = data?.course;

  if (loading) {
    return (
      <div className="min-h-screen bg-gray-50">
        <div className="mx-auto box-content max-w-6xl px-6 py-16">
          <div className="animate-pulse space-y-4">
            <div className="h-8 w-3/4 rounded bg-gray-200" />
            <div className="h-4 w-1/2 rounded bg-gray-200" />
            <div className="h-64 rounded-xl bg-gray-200" />
          </div>
        </div>
      </div>
    );
  }

  if (error || !course) {
    return <main className="mx-auto max-w-3xl px-6 py-16 text-center"><h1 className="font-serif text-3xl font-bold">Course not found</h1><p className="mt-3 text-gray-600">This course is unavailable or has not been published yet.</p><Link href="/courses" className="btn-primary mt-6 inline-block rounded-lg px-5 py-3">Back to courses</Link></main>;
  }

  const totalLessons = course.sections?.reduce((acc: number, s: any) => acc + (s.lessons?.length ?? 0), 0) ?? 0;

  return (
    <div className="min-h-screen bg-gray-50">
      {/* Header */}
      <div className="bg-gradient-to-br from-primary-600 to-primary-700 px-6 py-12 text-white">
        <div className="mx-auto max-w-6xl">
          <Link href="/courses" className="mb-4 inline-flex items-center gap-1 text-sm text-primary-200 hover:text-white">
            <ArrowLeft className="h-4 w-4" /> Back to courses
          </Link>
          <div className="flex items-center gap-2 mb-3">
            <span className="rounded-full bg-white/20 px-3 py-1 text-xs font-medium">{course.level}</span>
            {course.isFreeTier && <span className="rounded-full bg-green-400/20 px-3 py-1 text-xs font-medium text-green-100">Free</span>}
            {course.instruments?.map((i: string) => (
              <span key={i} className="rounded-full bg-white/10 px-2 py-0.5 text-xs">{i}</span>
            ))}
          </div>
          <h1 className="mb-3 text-3xl font-bold sm:text-4xl">{course.title}</h1>
          {course.shortSummary && <p className="mb-4 text-lg text-primary-100">{course.shortSummary}</p>}
          {course.translations?.length > 0 && (
            <p className="mb-4 flex flex-wrap items-center gap-2 text-sm text-primary-100" data-testid="course-translations">
              <span>{languageName(course.language)} · also available in</span>
              {course.translations.map((translation: { slug: string; language: string; title: string }) => (
                <Link key={translation.slug} href={`/courses/${translation.slug}`} lang={translation.language} className="rounded-full border border-white/40 px-3 py-0.5 font-medium text-white hover:bg-white/10">
                  {languageName(translation.language)}
                </Link>
              ))}
            </p>
          )}

          <div className="flex flex-wrap items-center gap-4 text-sm text-primary-200">
            {course.avgRating > 0 && (
              <span className="flex items-center gap-1">
                <Star className="h-4 w-4 fill-amber-400 text-amber-400" />
                {course.avgRating.toFixed(1)} ({course.totalReviews} reviews)
              </span>
            )}
            <span className="flex items-center gap-1"><Users className="h-4 w-4" /> {course.totalEnrollments} students</span>
            <span className="flex items-center gap-1"><Clock className="h-4 w-4" /> {course.totalDurationMin} min</span>
            <span className="flex items-center gap-1"><BookOpen className="h-4 w-4" /> {totalLessons} lessons</span>
          </div>

          {course.teacher && (
            <div className="mt-4 flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-full bg-white/20 text-sm font-bold">
                {course.teacher.user?.displayName?.charAt(0) ?? '?'}
              </div>
              <div>
                <p className="font-medium">{course.teacher.user?.displayName}</p>
                <p className="text-xs text-primary-200">{course.teacher.headline}</p>
              </div>
            </div>
          )}
        </div>
      </div>

      <div className="mx-auto box-content max-w-6xl px-6 py-10">
        <div className="grid gap-8 lg:grid-cols-3">
          {/* Main content */}
          <div className="lg:col-span-2 space-y-8">
            {/* Description */}
            {course.description && (
              <section>
                <h2 className="mb-3 text-xl font-bold">About This Course</h2>
                <div className="prose prose-sm text-gray-600 whitespace-pre-line">{course.description}</div>
              </section>
            )}

            {/* Curriculum */}
            <section>
              <h2 className="mb-4 text-xl font-bold">Curriculum</h2>
              <div className="space-y-3">
                {course.sections?.map((section: any, si: number) => (
                  <div key={section.id} className="card overflow-hidden">
                    <div className="bg-gray-50 px-4 py-3 font-medium">
                      Section {si + 1}: {section.title}
                      <span className="ml-2 text-xs text-gray-500">({section.lessons?.length ?? 0} lessons)</span>
                    </div>
                    <ul className="divide-y divide-gray-100">
                      {section.lessons?.map((lesson: any) => {
                        const watchable = lesson.isFreePreview || enrolled;
                        const content = (
                          <>
                            {lesson.isFreePreview ? (
                              <Play className="h-4 w-4 shrink-0 text-primary-600" />
                            ) : (
                              <Lock className="h-4 w-4 shrink-0 text-gray-400" />
                            )}
                            <span className="flex-1">{lesson.title}</span>
                            {lesson.isFreePreview && (
                              <span className="rounded bg-primary-50 px-2 py-0.5 text-xs text-primary-700">Preview</span>
                            )}
                            <span className="text-xs text-gray-500">{lesson.durationMin} min</span>
                            <span className="text-xs text-amber-600">+{lesson.xpReward} XP</span>
                          </>
                        );
                        return watchable ? (
                          <Link
                            key={lesson.id}
                            href={`/courses/${slug}/learn?lesson=${lesson.id}`}
                            className="flex items-center gap-3 px-4 py-3 text-sm hover:bg-gray-50"
                          >
                            {content}
                          </Link>
                        ) : (
                          <li key={lesson.id} className="flex items-center gap-3 px-4 py-3 text-sm">
                            {content}
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                ))}
              </div>
            </section>

            {/* Reviews */}
            {course.reviews?.nodes?.length > 0 && (
              <section>
                <h2 className="mb-4 text-xl font-bold">
                  Student Reviews
                  <span className="ml-2 text-sm font-normal text-gray-500">({course.reviews.pageInfo.totalCount})</span>
                </h2>
                <div className="space-y-3">
                  {course.reviews.nodes.map((review: any) => (
                    <div key={review.id} className="card p-4">
                      <div className="mb-2 flex items-center gap-2">
                        <div className="flex">
                          {[...Array(5)].map((_, i) => (
                            <Star key={i} className={`h-4 w-4 ${i < review.rating ? 'fill-amber-400 text-amber-400' : 'text-gray-200'}`} />
                          ))}
                        </div>
                        <span className="text-sm font-medium">{review.author?.displayName}</span>
                      </div>
                      {review.comment && <p className="text-sm text-gray-600">{review.comment}</p>}
                    </div>
                  ))}
                </div>
              </section>
            )}
          </div>

          {/* Sidebar */}
          <div>
            <div className="sticky top-20 card p-6 space-y-4">
              <div className="text-center">
                <p className="text-3xl font-bold text-gray-900">
                  {Number(course.price) === 0 ? 'Free' : `${course.currency} ${Number(course.price).toFixed(2)}`}
                </p>
              </div>

              {course.canManage && (
                <div className="flex gap-2">
                  <Link href={`/courses/${slug}/learn?preview=1`} className="btn-secondary flex-1 py-2 text-center text-sm">
                    Student preview
                  </Link>
                  <Link href={`/dashboard/teacher/courses/${course.id}`} className="btn-secondary flex-1 py-2 text-center text-sm">
                    Edit course
                  </Link>
                </div>
              )}

              {session ? (
                enrolled ? (
                  <div className="space-y-2">
                    <div className="flex items-center justify-center gap-2 text-sm font-semibold text-green-600">
                      <CheckCircle className="h-5 w-5" /> Enrolled
                    </div>
                    <Link href={`/courses/${slug}/learn`} className="btn-primary block w-full py-3 text-center text-base">
                      Continue learning
                    </Link>
                  </div>
                ) : (
                  <div className="space-y-3">
                    {access?.enrolled && !access.hasAccess && (
                      <p className="rounded-lg bg-amber-50 px-3 py-2 text-center text-xs text-amber-800">
                        Your access through the membership has ended - your progress is kept.
                      </p>
                    )}
                    {freeReason && freeReason !== 'FREE' && (
                      <p className="rounded-lg bg-green-50 px-3 py-2 text-center text-sm font-medium text-green-800">{FREE_REASON_TEXT[freeReason]}</p>
                    )}
                    <button
                      className="btn-primary w-full py-3 text-base disabled:opacity-60"
                      onClick={handleEnroll}
                      disabled={enrolling || checkingOut || !liveApiEnabled}
                    >
                      {enrolling || checkingOut
                        ? 'Processing…'
                        : freeReason
                        ? access?.enrolled ? 'Continue - free for you' : 'Start the course - free for you'
                        : `Buy for ${course.currency} ${Number(course.price).toFixed(2)}`}
                    </button>
                    <PlusUpsellDialog
                      open={upsellOpen}
                      onClose={() => setUpsellOpen(false)}
                      onBuySingle={() => void buySingle()}
                      singlePrice={`${course.currency} ${Number(course.price).toFixed(2)}`}
                      buying={checkingOut}
                      returnTo={`/courses/${slug}`}
                    />
                    {!freeReason && membership?.available && (
                      <p className="text-center text-xs text-gray-600">
                        or get every course with{' '}
                        <Link href="/membership" className="font-medium text-primary-700 underline">mymusic.coach Plus</Link>
                        {membership.monthlyPrice ? ` from ${membership.currency} ${Number(membership.monthlyPrice).toFixed(2)}/month` : ''}
                      </p>
                    )}
                  </div>
                )
              ) : (
                <button
                  onClick={() => signIn('keycloak')}
                  className="btn-primary w-full py-3 text-base"
                >
                  Sign in to Enroll
                </button>
              )}

              <div className="space-y-2 text-sm text-gray-600">
                <div className="flex justify-between">
                  <span>Level</span>
                  <span className="font-medium text-gray-900">{course.level}</span>
                </div>
                <div className="flex justify-between">
                  <span>Duration</span>
                  <span className="font-medium text-gray-900">{course.totalDurationMin} min</span>
                </div>
                <div className="flex justify-between">
                  <span>Lessons</span>
                  <span className="font-medium text-gray-900">{totalLessons}</span>
                </div>
                <div className="flex justify-between">
                  <span>Language</span>
                  <span className="font-medium text-gray-900">{languageName(course.language)}</span>
                </div>
                {course.musicStyles?.length > 0 && (
                  <div className="flex justify-between">
                    <span>Styles</span>
                    <span className="font-medium text-gray-900">{course.musicStyles.join(', ')}</span>
                  </div>
                )}
              </div>

              {course.teacher && (
                <div className="border-t border-gray-100 pt-4">
                  <h3 className="mb-2 text-sm font-semibold">Instructor</h3>
                  <div className="flex items-center gap-3">
                    <div className="flex h-10 w-10 items-center justify-center rounded-full bg-primary-100 font-bold text-primary-700">
                      {course.teacher.user?.displayName?.charAt(0)}
                    </div>
                    <div>
                      <p className="text-sm font-medium">{course.teacher.user?.displayName}</p>
                      {course.teacher.avgRating > 0 && (
                        <p className="flex items-center gap-1 text-xs text-gray-500">
                          <Star className="h-3 w-3 fill-amber-400 text-amber-400" />
                          {course.teacher.avgRating.toFixed(1)} · {course.teacher.yearsExperience}y experience
                        </p>
                      )}
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
