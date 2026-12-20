'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { gql, useMutation, useQuery } from '@apollo/client';
import { keycloakAdminUrl, keycloakIssuer, keycloakSigningInUrl } from '@/lib/external-links';
import { useSession, signIn } from 'next-auth/react';
import { hasRole } from '@/lib/roles';
import { LibraryImportSearch } from '@/components/admin/LibraryImportSearch';
import { SEARCH_INFO_FIELDS, SearchNotice } from '@/components/SearchNotice';
import { LibraryUsageTab } from '@/components/admin/LibraryUsageTab';
import { MembershipRevenueCard } from '@/components/admin/MembershipRevenueCard';
import { DigitisationAdminTab } from '@/components/admin/DigitisationAdminTab';
import { SupportAdminTab } from '@/components/admin/support/SupportAdminTab';
import { BlogAdminTab } from '@/components/admin/BlogAdminTab';
import { LegalPagesTab } from '@/components/admin/LegalPagesTab';
import {
  Users, BookOpen, Calendar, DollarSign, Settings, Shield,
  Key, Video, CreditCard, BarChart3, UserCog, ChevronRight, UserCheck, Mail, RefreshCw, Library, Disc3, LifeBuoy, Scale, Newspaper } from 'lucide-react';

type Tab = 'overview' | 'users' | 'applications' | 'content' | 'library' | 'digitisation' | 'support' | 'blog' | 'legal' | 'mail' | 'settings';

// Identity/config defaults shown in the admin UI. Driven by NEXT_PUBLIC_* env
// so they reflect the deployment; defaults target the production domain.
const APP_URL = process.env.NEXT_PUBLIC_APP_URL ?? 'https://app.mymusic.coach';
const KEYCLOAK_ISSUER_URL = keycloakIssuer;
const KEYCLOAK_CLIENT_ID = process.env.NEXT_PUBLIC_KEYCLOAK_CLIENT_ID ?? 'mymusic-coach-web';
const KEYCLOAK_REDIRECT_URIS = `${APP_URL}/*`;

// Derive realm name from issuer and build the correct realm-specific console URL.
// jens@apel.us has realm-admin on mymusic-coach — NOT master realm access.
const KEYCLOAK_REALM = KEYCLOAK_ISSUER_URL.split('/realms/').pop() ?? 'mymusic-coach';
const KEYCLOAK_USERS_URL = `${keycloakAdminUrl}/#/${KEYCLOAK_REALM}/users`;

const GET_ADMIN_STATS = gql`
  query AdminStats {
    adminStats {
      totalUsers
      totalTeachers
      totalCourses
      totalEvents
      totalBookings
      totalRevenue
    }
  }
`;

function StatCard({ icon: Icon, label, value, color, testId }: { icon: any; label: string; value: string | number; color: string; testId: string }) {
  return (
    <div className="card p-4" data-testid={testId}>
      <div className="flex items-center gap-3">
        <div className={`flex h-10 w-10 items-center justify-center rounded-lg ${color}`}>
          <Icon className="h-5 w-5" />
        </div>
        <div>
          <p className="text-2xl font-bold">{typeof value === 'number' ? value.toLocaleString() : value}</p>
          <p className="text-xs text-gray-500">{label}</p>
        </div>
      </div>
    </div>
  );
}

function OverviewTab() {
  const { data, loading, error } = useQuery(GET_ADMIN_STATS, { fetchPolicy: 'cache-and-network' });
  const stats = data?.adminStats;
  return (
    <div className="space-y-6">
      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          Failed to load platform stats: {error.message}
        </div>
      )}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <StatCard testId="stat-total-users" icon={Users} label="Total Users" value={loading && !stats ? '…' : stats?.totalUsers ?? 0} color="bg-blue-100 text-blue-600" />
        <StatCard testId="stat-teachers" icon={UserCog} label="Teachers" value={loading && !stats ? '…' : stats?.totalTeachers ?? 0} color="bg-purple-100 text-purple-600" />
        <StatCard testId="stat-courses" icon={BookOpen} label="Courses" value={loading && !stats ? '…' : stats?.totalCourses ?? 0} color="bg-green-100 text-green-600" />
        <StatCard testId="stat-events" icon={Calendar} label="Events" value={loading && !stats ? '…' : stats?.totalEvents ?? 0} color="bg-amber-100 text-amber-600" />
        <StatCard testId="stat-bookings" icon={BarChart3} label="Bookings" value={loading && !stats ? '…' : stats?.totalBookings ?? 0} color="bg-pink-100 text-pink-600" />
        <StatCard testId="stat-revenue" icon={DollarSign} label="Revenue" value={loading && !stats ? '…' : `CHF ${(stats?.totalRevenue ?? 0).toLocaleString()}`} color="bg-emerald-100 text-emerald-600" />
      </div>

      <div className="card p-4">
        <h3 className="mb-3 font-semibold">Quick Links</h3>
        <div className="grid gap-2 sm:grid-cols-2">
          <a href="/dashboard/teacher/content" target="_blank" rel="noopener noreferrer"
             className="flex items-center gap-2 rounded-lg border border-gray-200 px-4 py-3 text-sm text-left hover:bg-gray-50 transition-colors">
            <BookOpen className="h-4 w-4 text-primary-600" />
            <span>Course Builder — courses &amp; content</span>
            <ChevronRight className="ml-auto h-4 w-4 text-gray-400" />
          </a>
          <a href="/dashboard/teacher/availability" target="_blank" rel="noopener noreferrer"
             className="flex items-center gap-2 rounded-lg border border-gray-200 px-4 py-3 text-sm text-left hover:bg-gray-50 transition-colors">
            <UserCog className="h-4 w-4 text-primary-600" />
            <span>Booking — availability &amp; schedules</span>
            <ChevronRight className="ml-auto h-4 w-4 text-gray-400" />
          </a>
          <a href="/dashboard/teacher/content/performance" target="_blank" rel="noopener noreferrer"
             className="flex items-center gap-2 rounded-lg border border-gray-200 px-4 py-3 text-sm text-left hover:bg-gray-50 transition-colors">
            <BarChart3 className="h-4 w-4 text-primary-600" />
            <span>Event Core — events &amp; registrations</span>
            <ChevronRight className="ml-auto h-4 w-4 text-gray-400" />
          </a>
          <a href={KEYCLOAK_USERS_URL} target="_blank" rel="noopener noreferrer"
             className="flex items-center gap-2 rounded-lg border border-gray-200 px-4 py-3 text-sm text-left hover:bg-gray-50 transition-colors">
            <Shield className="h-4 w-4 text-red-600" />
            <span>User Management</span>
            <ChevronRight className="ml-auto h-4 w-4 text-gray-400" />
          </a>
        </div>
      </div>
    </div>
  );
}

const GET_ADMIN_USERS = gql`
  query AdminUsers($role: Role, $search: String, $includeDeactivated: Boolean) {
    adminUserPage(role: $role, search: $search, includeDeactivated: $includeDeactivated, limit: 100) {
      nodes {
        id
        displayName
        email
        role
        status
        createdAt
      }
      ${SEARCH_INFO_FIELDS}
    }
  }
`;

const SET_USER_ROLE = gql`
  mutation AdminSetRole($userId: ID!, $role: Role!) {
    adminSetRole(userId: $userId, role: $role) {
      id
      role
    }
  }
`;

const DEACTIVATE_USER = gql`
  mutation AdminDeactivateUser($userId: ID!) {
    adminDeactivateUser(userId: $userId) {
      id
      status
    }
  }
`;

function UsersTab() {
  const [roleFilter, setRoleFilter] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [includeDeactivated, setIncludeDeactivated] = useState(false);
  const [changingRole, setChangingRole] = useState<string | null>(null);
  const [deactivating, setDeactivating] = useState<string | null>(null);

  const queryVariables = { role: roleFilter || undefined, search: searchQuery || undefined, includeDeactivated };
  const { data, loading, error } = useQuery(GET_ADMIN_USERS, {
    variables: queryVariables,
    fetchPolicy: 'cache-and-network',
  });
  const [setRole] = useMutation(SET_USER_ROLE, { refetchQueries: [{ query: GET_ADMIN_USERS, variables: queryVariables }] });
  const [deactivateUser] = useMutation(DEACTIVATE_USER, { refetchQueries: [{ query: GET_ADMIN_USERS, variables: queryVariables }] });

  const users: { id: string; displayName: string; email: string; role: string; status: string; createdAt: string }[] =
    data?.adminUserPage?.nodes ?? [];

  async function handleRoleChange(userId: string, role: string) {
    setChangingRole(userId);
    try {
      await setRole({ variables: { userId, role } });
    } finally {
      setChangingRole(null);
    }
  }

  async function handleDeactivate(userId: string, email: string) {
    if (!confirm(`Deactivate ${email}? This deletes their Keycloak sign-in identity immediately and cannot be undone — they will no longer be able to log in. Their bookings, payments, and history are kept, and this user is hidden from the list by default afterward.`)) return;
    setDeactivating(userId);
    try {
      await deactivateUser({ variables: { userId } });
    } finally {
      setDeactivating(null);
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
        <input
          type="text"
          placeholder="Search users..."
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          className="input flex-1"
        />
        <select
          value={roleFilter}
          onChange={(e) => setRoleFilter(e.target.value)}
          className="input w-full sm:w-40"
        >
          <option value="">All roles</option>
          <option value="STUDENT">Students</option>
          <option value="TEACHER">Teachers</option>
          <option value="ADMIN">Admins</option>
        </select>
        <label className="flex shrink-0 items-center gap-2 text-sm text-gray-600">
          <input
            type="checkbox"
            checked={includeDeactivated}
            onChange={(e) => setIncludeDeactivated(e.target.checked)}
          />
          Show deactivated
        </label>
      </div>
      <SearchNotice info={data?.adminUserPage?.search} onSuggestion={setSearchQuery} />

      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          Failed to load users: {error.message}
        </div>
      )}

      <div className="card overflow-hidden">
        <table className="w-full text-sm">
          <thead className="bg-gray-50">
            <tr>
              <th className="px-4 py-3 text-left font-medium text-gray-500">Name</th>
              <th className="px-4 py-3 text-left font-medium text-gray-500">Email</th>
              <th className="px-4 py-3 text-left font-medium text-gray-500">Role</th>
              <th className="px-4 py-3 text-left font-medium text-gray-500">Status</th>
              <th className="px-4 py-3 text-left font-medium text-gray-500">Joined</th>
              <th className="px-4 py-3 text-left font-medium text-gray-500">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {loading && users.length === 0 && (
              <tr><td colSpan={6} className="px-4 py-6 text-center text-gray-400">Loading…</td></tr>
            )}
            {!loading && users.length === 0 && !error && (
              <tr><td colSpan={6} className="px-4 py-6 text-center text-gray-400">No users found.</td></tr>
            )}
            {users.map((user) => (
              <tr key={user.id} className={`hover:bg-gray-50 ${user.status === 'DEACTIVATED' ? 'opacity-60' : ''}`}>
                <td className="px-4 py-3 font-medium">{user.displayName}</td>
                <td className="px-4 py-3 text-gray-500">{user.email}</td>
                <td className="px-4 py-3">
                  <select
                    value={user.role}
                    disabled={changingRole === user.id || user.status === 'DEACTIVATED'}
                    onChange={(e) => handleRoleChange(user.id, e.target.value)}
                    className={`rounded-full px-2 py-0.5 text-xs font-medium border-0 cursor-pointer focus:ring-1 focus:ring-primary-400 ${
                      user.role === 'ADMIN' ? 'bg-red-50 text-red-700' :
                      user.role === 'TEACHER' ? 'bg-purple-50 text-purple-700' :
                      'bg-blue-50 text-blue-700'
                    }`}
                  >
                    <option value="STUDENT">STUDENT</option>
                    <option value="TEACHER">TEACHER</option>
                    <option value="ADMIN">ADMIN</option>
                  </select>
                </td>
                <td className="px-4 py-3">
                  {user.status === 'DEACTIVATED' ? (
                    <span className="rounded-full bg-gray-100 px-2 py-0.5 text-xs font-medium text-gray-600">Deactivated</span>
                  ) : (
                    <span className="rounded-full bg-green-50 px-2 py-0.5 text-xs font-medium text-green-700">Active</span>
                  )}
                </td>
                <td className="px-4 py-3 text-gray-500">
                  {new Date(user.createdAt).toLocaleDateString()}
                </td>
                <td className="px-4 py-3">
                  <div className="flex items-center gap-3">
                    <a
                      href={KEYCLOAK_USERS_URL}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-xs font-medium text-primary-600 hover:underline"
                    >
                      Edit in Keycloak
                    </a>
                    {user.status !== 'DEACTIVATED' && (
                      <button
                        type="button"
                        disabled={deactivating === user.id}
                        onClick={() => void handleDeactivate(user.id, user.email)}
                        className="text-xs font-medium text-red-600 hover:underline disabled:opacity-50"
                      >
                        {deactivating === user.id ? 'Deactivating…' : 'Deactivate'}
                      </button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

const GET_TEACHER_APPLICATIONS = gql`
  query TeacherApplicationsQueue($status: TeacherApplicationStatus) {
    teacherApplications(status: $status) {
      id firstName lastName headline bio instruments experienceYears status createdAt address street houseNumber postalCode city state country birthdate gender motivation
      cvUrl audioSampleUrl documentUrls videoUrl imageUrl
      user { id displayName email }
    }
  }
`;

function ageFromBirthdate(birthdate: string): number | null {
  const dob = new Date(birthdate);
  if (Number.isNaN(dob.getTime())) return null;
  const now = new Date();
  let age = now.getFullYear() - dob.getFullYear();
  const monthDiff = now.getMonth() - dob.getMonth();
  if (monthDiff < 0 || (monthDiff === 0 && now.getDate() < dob.getDate())) age -= 1;
  return age;
}

function teacherApplicationAttachmentUrl(applicationId: string, kind: 'cv' | 'audio' | 'document', index?: number): string {
  const params = index === undefined ? '' : `?index=${index}`;
  return `/api/teacher-application/attachment/${applicationId}/${kind}${params}`;
}
const REVIEW_APPLICATION = gql`
  mutation ReviewTeacherApplication($id: ID!, $approve: Boolean!) {
    reviewTeacherApplication(id: $id, approve: $approve) { id status }
  }
`;

function ApplicationsTab() {
  const [statusFilter, setStatusFilter] = useState<'PENDING' | 'APPROVED' | 'REJECTED'>('PENDING');
  const { data, loading, error, refetch } = useQuery(GET_TEACHER_APPLICATIONS, {
    variables: { status: statusFilter },
    fetchPolicy: 'cache-and-network',
  });
  const [review, { loading: reviewing }] = useMutation(REVIEW_APPLICATION);
  const applications: any[] = data?.teacherApplications ?? [];

  async function handleReview(id: string, approve: boolean) {
    await review({ variables: { id, approve } });
    await refetch();
  }

  return (
    <div className="space-y-4">
      <div className="flex gap-2">
        {(['PENDING', 'APPROVED', 'REJECTED'] as const).map((s) => (
          <button
            key={s}
            type="button"
            aria-pressed={statusFilter === s}
            onClick={() => setStatusFilter(s)}
            className={`rounded-full border px-3 py-1 text-sm transition-colors ${
              statusFilter === s ? 'border-primary-500 bg-primary-50 text-primary-700 font-medium' : 'border-gray-200 text-gray-600'
            }`}
          >
            {s}
          </button>
        ))}
      </div>

      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          Failed to load applications: {error.message}
        </div>
      )}

      {!loading && applications.length === 0 && !error && (
        <p className="rounded-lg border border-dashed border-gray-200 px-4 py-6 text-center text-sm text-gray-500">
          No {statusFilter.toLowerCase()} applications.
        </p>
      )}

      <div className="space-y-3">
        {applications.map((app) => (
          <ApplicationCard key={app.id} app={app} reviewing={reviewing} onReview={handleReview} />
        ))}
      </div>
    </div>
  );
}

// Always renders a label, even when the applicant left the field blank -
// "can't I access the application information for review ... which is a
// poor outline" turned out to be a sparse-looking card for an applicant who
// genuinely hadn't filled most fields in yet, with nothing on screen saying
// so. Blank sections used to just disappear, which reads as "the admin view
// is missing data" rather than "the applicant hasn't provided it" - this
// makes that distinction explicit instead of making the reviewer guess.
// Plain div/p, not dl/dt/dd - every current caller passes a pre-formatted
// string or null, but dt/dd require a dl as their direct parent and this
// isn't used inside one everywhere it's called; plain text avoids that
// entirely rather than restructuring around it (Copilot review, PR #57).
// Explicit null/undefined/'' check, not truthiness - a falsy-but-real value
// like the string "0" would otherwise render as "Not provided".
function Field({ label, value }: { label: string; value: React.ReactNode }) {
  const isEmpty = value === null || value === undefined || value === '';
  return (
    <div>
      <p className="text-[0.6875rem] font-medium uppercase tracking-wide text-gray-400">{label}</p>
      <p className={`mt-0.5 text-sm ${isEmpty ? 'italic text-gray-400' : 'text-gray-700'}`}>{isEmpty ? 'Not provided' : value}</p>
    </div>
  );
}

function ApplicationCard({ app, reviewing, onReview }: { app: any; reviewing: boolean; onReview: (id: string, approve: boolean) => void }) {
  const [expanded, setExpanded] = useState(false);
  const address = app.street || app.city
    ? [
        [app.street, app.houseNumber].filter(Boolean).join(' '),
        [app.postalCode, app.city].filter(Boolean).join(' '),
        app.state,
        app.country,
      ].filter(Boolean).join(', ')
    : app.address; // legacy free-text address (WP26), pre-structured-fields applications
  const attachmentCount = [app.cvUrl, app.videoUrl, app.audioSampleUrl].filter(Boolean).length + (app.documentUrls?.length ?? 0);

  return (
    <div className="card p-4">
      <div className="flex items-start justify-between gap-4">
        <button type="button" onClick={() => setExpanded((e) => !e)} aria-expanded={expanded} className="flex flex-1 items-start gap-3 text-left">
          <div className="flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden rounded-full bg-purple-100 text-purple-600">
            {app.imageUrl ? <img src={app.imageUrl} alt="" className="h-full w-full object-cover" /> : <UserCheck className="h-5 w-5" />}
          </div>
          <div className="min-w-0">
            <p className="font-medium">{app.user?.displayName} <span className="text-gray-400 font-normal">· {app.user?.email}</span></p>
            {(app.firstName || app.lastName) && (
              <p className="text-sm text-gray-600" data-testid="application-legal-name">First name: {app.firstName} · Last name: {app.lastName}</p>
            )}
            <p className="mt-0.5 text-xs text-gray-400">
              Applied {new Date(app.createdAt).toLocaleDateString()} · {attachmentCount} attachment{attachmentCount === 1 ? '' : 's'} on file
              {' · '}{expanded ? 'Hide full application' : 'View full application'}
            </p>
          </div>
        </button>
        {app.status === 'PENDING' && (
          <div className="flex shrink-0 gap-2">
            <button
              disabled={reviewing}
              onClick={() => onReview(app.id, true)}
              className="rounded-lg bg-green-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-green-700"
            >
              Approve
            </button>
            <button
              disabled={reviewing}
              onClick={() => onReview(app.id, false)}
              className="rounded-lg border border-gray-300 px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-50"
            >
              Reject
            </button>
          </div>
        )}
      </div>

      {expanded && (
        <div className="mt-4 space-y-4 border-t border-gray-100 pt-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Headline" value={app.headline} />
            <Field label="Instruments" value={app.instruments?.length ? app.instruments.join(', ') : null} />
            <Field label="Experience" value={app.experienceYears != null ? `${app.experienceYears} year${app.experienceYears === 1 ? '' : 's'}` : null} />
            <Field label="Age" value={app.birthdate ? `${ageFromBirthdate(app.birthdate)}` : null} />
            <Field label="Gender" value={app.gender} />
            <Field label="Address" value={address} />
          </div>
          <Field label="Bio" value={app.bio} />
          <Field label="Motivation" value={app.motivation} />
          <div>
            <p className="text-[0.6875rem] font-medium uppercase tracking-wide text-gray-400">Attachments</p>
            {attachmentCount === 0 ? (
              <p className="mt-0.5 text-sm italic text-gray-400">No CV, video, audio sample or documents on file.</p>
            ) : (
              <p className="mt-1 flex flex-wrap gap-3 text-xs">
                {app.cvUrl && <a href={teacherApplicationAttachmentUrl(app.id, 'cv')} target="_blank" rel="noopener noreferrer" className="font-medium text-primary-700 underline">CV</a>}
                {app.videoUrl && <a href={app.videoUrl} target="_blank" rel="noopener noreferrer" className="font-medium text-primary-700 underline">Presentation video</a>}
                {app.audioSampleUrl && <a href={teacherApplicationAttachmentUrl(app.id, 'audio')} target="_blank" rel="noopener noreferrer" className="font-medium text-primary-700 underline">Audio sample</a>}
                {app.documentUrls?.map((url: string, i: number) => (
                  <a key={url} href={teacherApplicationAttachmentUrl(app.id, 'document', i)} target="_blank" rel="noopener noreferrer" className="font-medium text-primary-700 underline">Document {i + 1}</a>
                ))}
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

const GET_CLASSICTIC_STATUS = gql`
  query ClassicticProviderStatus {
    externalEventProviderStatus(provider: CLASSICTIC) {
      provider
      configured
      enabled
      totalEvents
      activeEvents
      lastFetchedAt
      source
    }
  }
`;

const RUN_CLASSICTIC_INGEST = gql`
  mutation RunClassicticIngest {
    runExternalEventIngest(provider: CLASSICTIC) {
      provider
      configured
      enabled
      source
      fetched
      upserted
      withdrawn
      message
    }
  }
`;

function ExternalEventsCard() {
  const { data, loading, error, refetch } = useQuery(GET_CLASSICTIC_STATUS, { fetchPolicy: 'cache-and-network' });
  const [lastResult, setLastResult] = useState<any | null>(null);
  const [runIngest, { loading: syncing, error: syncError }] = useMutation(RUN_CLASSICTIC_INGEST);
  const status = data?.externalEventProviderStatus;

  async function handleSync() {
    const result = await runIngest();
    setLastResult(result.data?.runExternalEventIngest ?? null);
    await refetch();
  }

  return (
    <div className="card p-5 space-y-4" data-testid="classictic-sync-card">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h3 className="flex items-center gap-2 font-semibold">
            <Calendar className="h-4 w-4 text-amber-600" /> Classictic discovery
          </h3>
          <p className="mt-1 text-sm text-gray-600">
            Pull affiliate event listings into the public Events page. The worker also syncs this automatically once a day.
          </p>
        </div>
        <button
          type="button"
          disabled={syncing || loading || status?.configured === false || status?.enabled === false}
          onClick={() => void handleSync()}
          className="inline-flex items-center justify-center gap-2 rounded-lg bg-primary-600 px-4 py-2 text-sm font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <RefreshCw className={`h-4 w-4 ${syncing ? 'animate-spin' : ''}`} />
          {syncing ? 'Syncing…' : 'Sync now'}
        </button>
      </div>

      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          Failed to load Classictic status: {error.message}
        </div>
      )}
      {syncError && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          Classictic sync failed: {syncError.message}
        </div>
      )}

      <div className="grid gap-3 text-sm sm:grid-cols-4">
        <div>
          <p className="text-xs uppercase tracking-wide text-gray-400">Token</p>
          <p className={status?.configured ? 'font-medium text-green-700' : 'font-medium text-red-700'}>
            {loading && !status ? 'Checking…' : status?.configured ? 'Configured' : 'Missing'}
          </p>
        </div>
        <div>
          <p className="text-xs uppercase tracking-wide text-gray-400">Source</p>
          <p className="font-medium text-gray-800">{status?.source ?? 'none'}</p>
        </div>
        <div>
          <p className="text-xs uppercase tracking-wide text-gray-400">Active events</p>
          <p className="font-medium text-gray-800">{status?.activeEvents?.toLocaleString() ?? 0}</p>
        </div>
        <div>
          <p className="text-xs uppercase tracking-wide text-gray-400">Last fetched</p>
          <p className="font-medium text-gray-800">{status?.lastFetchedAt ? new Date(status.lastFetchedAt).toLocaleString() : 'Never'}</p>
        </div>
      </div>

      {status?.configured === false && (
        <p className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
          Add the GitHub secret <code>CLASSICTIC_API_TOKEN</code>, then run the deployment again so both API and worker pods receive it.
        </p>
      )}
      {status?.enabled === false && (
        <p className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
          Classictic is configured but disabled by the <code>classictic_discovery_enabled</code> admin setting.
        </p>
      )}
      {lastResult && (
        <p className="rounded-lg border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-800">
          {lastResult.message} Fetched {lastResult.fetched.toLocaleString()}, upserted {lastResult.upserted.toLocaleString()}, withdrew {lastResult.withdrawn.toLocaleString()}.
        </p>
      )}
    </div>
  );
}

const LIBRARY_IMPORT_STATUSES = gql`
  query AdminLibraryImportStatuses {
    libraryImportStatuses { source state done total upserted message startedAt finishedAt }
  }
`;

const START_LIBRARY_IMPORT = gql`
  mutation AdminStartLibraryImport($source: LibraryImportSource!) {
    startLibraryImport(source: $source) { source state done total upserted message startedAt finishedAt }
  }
`;

const OPEN_SOURCES = [
  { source: 'OPENSCORE_LIEDER', name: 'OpenScore Lieder', detail: '~1,460 art songs · MusicXML · CC0' },
  { source: 'OPENSCORE_STRING_QUARTETS', name: 'OpenScore String Quartets', detail: '~200 works · MusicXML + PDF score & parts · CC0' },
  { source: 'MUSOPEN', name: 'Musopen', detail: '~250 recordings (symphonies, quartets, Chopin) · public domain' },
  { source: 'MUTOPIA', name: 'Mutopia Project', detail: '~1,300 engraved PDF scores · PD / CC BY(-SA) · takes a few minutes' },
  { source: 'ARCHIVE_78', name: 'Internet Archive 78s', detail: 'Historic classical 78 rpm recordings published up to the cut-off year below · new ones every night' },
  { source: 'EUROPEANA', name: 'Europeana', detail: 'Openly licensed recordings from European archives (needs a free API key) · new ones every night' },
  { source: 'THUMBNAILS', name: 'Card thumbnails', detail: 'Score pages and opening bars for every item still missing one (Gallica covers come with the local copy) · runs after each import' },
  { source: 'MIRROR', name: 'Local copies', detail: 'Downloads every item’s files into our own storage once, paced per source · runs after each import and hourly; Gallica pauses 6 h whenever it refuses us' },
] as const;

// Up to which publication year historic recordings (78s) are imported
// automatically - API lib/archive78.ts, default 1925.
const HISTORIC_CUTOFF_KEY = 'library.historicRecordingsCutoffYear';
const HISTORIC_SETTINGS = gql`
  query HistoricCutoffSetting { adminSettings { key value } }
`;
const SAVE_HISTORIC_SETTING = gql`
  mutation SaveHistoricCutoff($key: String!, $value: String!) { updateAdminSetting(key: $key, value: $value) { key value } }
`;

function HistoricCutoffSetting() {
  const { data } = useQuery(HISTORIC_SETTINGS, { fetchPolicy: 'cache-and-network' });
  const [save, { loading, error }] = useMutation(SAVE_HISTORIC_SETTING);
  const stored = data?.adminSettings?.find((setting: any) => setting.key === HISTORIC_CUTOFF_KEY)?.value ?? '1925';
  const [value, setValue] = useState<string | null>(null);
  const current = value ?? stored;
  const valid = /^(18|19)\d\d$/.test(current);
  return (
    <form
      className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900"
      onSubmit={(event) => {
        event.preventDefault();
        if (valid) void save({ variables: { key: HISTORIC_CUTOFF_KEY, value: current } }).then(() => setValue(null));
      }}
    >
      <label className="flex flex-wrap items-center gap-2 font-medium">
        Import historic recordings published up to
        <input value={current} onChange={(event) => setValue(event.target.value)} inputMode="numeric" maxLength={4} aria-label="Cut-off year" className="w-20 rounded-md border border-amber-300 bg-white px-2 py-1" />
        <button type="submit" disabled={!valid || loading || current === stored} className="rounded-md border border-amber-300 bg-white px-3 py-1 hover:bg-amber-100 disabled:opacity-50">Save</button>
      </label>
      <p className="mt-1 text-xs">
        Recordings up to 1925 are public domain in the US, the EU and Switzerland. European and Swiss rules free considerably
        later recordings too (roughly 70 years after publication) - check before raising the year, since US visitors may still
        be covered by US protection.
      </p>
      {error && <p className="mt-1 text-xs text-red-700">{error.message}</p>}
    </form>
  );
}

// Openly licensed Library sources, imported in the background by the API
// (lib/libraryImports.ts) - this card starts them and polls their progress.
function OpenSourcesCard() {
  const { data, refetch, startPolling, stopPolling } = useQuery(LIBRARY_IMPORT_STATUSES, { fetchPolicy: 'cache-and-network' });
  const [startImport, { error }] = useMutation(START_LIBRARY_IMPORT);
  const statuses: Record<string, any> = Object.fromEntries((data?.libraryImportStatuses ?? []).map((s: any) => [s.source, s]));
  const anyRunning = Object.values(statuses).some((s: any) => s.state === 'running');

  useEffect(() => {
    if (anyRunning) startPolling(3000);
    else stopPolling();
    return () => stopPolling();
  }, [anyRunning, startPolling, stopPolling]);

  async function handleStart(source: string) {
    await startImport({ variables: { source } }).catch(() => undefined);
    await refetch();
  }

  return (
    <div className="card p-5 space-y-4" data-testid="open-sources-card">
      <div>
        <h3 className="flex items-center gap-2 font-semibold">
          <BookOpen className="h-4 w-4 text-green-600" /> Open-licence sources
        </h3>
        <p className="mt-1 text-sm text-gray-600">
          Scores and recordings we may show and share freely. Imports run in the background - you can leave this page. Re-run to pick up new pieces.
        </p>
      </div>
      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error.message}</div>
      )}
      <HistoricCutoffSetting />
      <ul className="divide-y divide-gray-100 rounded-lg border border-gray-200">
        {OPEN_SOURCES.map((item) => {
          const status = statuses[item.source];
          const running = status?.state === 'running';
          const percent = running && status.total ? Math.round((status.done / status.total) * 100) : null;
          return (
            <li key={item.source} className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0">
                <p className="text-sm font-medium text-gray-800">{item.name}</p>
                <p className="text-xs text-gray-500">{item.detail}</p>
                {running && (
                  <div className="mt-2 w-full max-w-xs">
                    <div className="h-1.5 overflow-hidden rounded-full bg-gray-200">
                      <div
                        className={`h-full rounded-full bg-primary-600 transition-all ${percent === null ? 'w-1/3 animate-pulse' : ''}`}
                        style={percent === null ? undefined : { width: `${percent}%` }}
                      />
                    </div>
                    <p className="mt-1 text-xs text-gray-500">{percent === null ? 'Importing…' : `${status.done} / ${status.total} checked`}</p>
                  </div>
                )}
                {!running && status?.message && status.state !== 'idle' && (
                  <p className={`mt-1 text-xs ${status.state === 'failed' ? 'text-red-700' : 'text-green-700'}`}>
                    {status.message}
                    {status.finishedAt ? ` · ${new Date(status.finishedAt).toLocaleString()}` : ''}
                  </p>
                )}
              </div>
              <button
                type="button"
                disabled={running}
                onClick={() => void handleStart(item.source)}
                className="inline-flex shrink-0 items-center justify-center gap-2 rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <RefreshCw className={`h-4 w-4 ${running ? 'animate-spin' : ''}`} />
                {running ? 'Importing…' : status?.state === 'done' ? 'Re-import' : 'Import'}
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function ContentTab() {
  return (
    <div className="space-y-4">
      <div className="rounded-lg border border-blue-200 bg-blue-50 p-4 text-sm text-blue-800">
        <p className="font-medium">Content is managed in the native admin interfaces</p>
        <p className="mt-1">Courses and learning materials → Course Builder. Booking resources and schedules → Booking. Events and registrations → Event Core. Use the Quick Links above to navigate directly.</p>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <a href="/dashboard/teacher/content" target="_blank" rel="noopener noreferrer"
           className="card flex items-center gap-3 p-4 transition-colors hover:border-primary-300">
          <BookOpen className="h-5 w-5 text-blue-600 shrink-0" />
          <div>
            <p className="text-sm font-medium">Manage Courses</p>
            <p className="text-xs text-gray-500">Create and edit courses in Course Builder</p>
          </div>
          <ChevronRight className="ml-auto h-4 w-4 text-gray-400 shrink-0" />
        </a>
        <a href="/dashboard/teacher/content/performance" target="_blank" rel="noopener noreferrer"
           className="card flex items-center gap-3 p-4 transition-colors hover:border-primary-300">
          <Calendar className="h-5 w-5 text-amber-600 shrink-0" />
          <div>
            <p className="text-sm font-medium">Manage Events</p>
            <p className="text-xs text-gray-500">Create and publish events in Event Core</p>
          </div>
          <ChevronRight className="ml-auto h-4 w-4 text-gray-400 shrink-0" />
        </a>
        <a href="/dashboard/teacher/availability" target="_blank" rel="noopener noreferrer"
           className="card flex items-center gap-3 p-4 transition-colors hover:border-primary-300">
          <UserCog className="h-5 w-5 text-purple-600 shrink-0" />
          <div>
            <p className="text-sm font-medium">Manage Availability</p>
            <p className="text-xs text-gray-500">Teaching slots and resources in Booking</p>
          </div>
          <ChevronRight className="ml-auto h-4 w-4 text-gray-400 shrink-0" />
        </a>
        <a href="/dashboard/availability" target="_blank" rel="noopener noreferrer"
           className="card flex items-center gap-3 p-4 transition-colors hover:border-primary-300">
          <BarChart3 className="h-5 w-5 text-purple-600 shrink-0" />
          <div>
            <p className="text-sm font-medium">Manage Schedules</p>
            <p className="text-xs text-gray-500">Timetables and bookings in Booking</p>
          </div>
          <ChevronRight className="ml-auto h-4 w-4 text-gray-400 shrink-0" />
        </a>
      </div>

      <LibraryImportSearch />

      <OpenSourcesCard />

      <ExternalEventsCard />
    </div>
  );
}

const COURSE_BONUS_MIN_KEY = 'xp.courseBonus.min';
const COURSE_BONUS_MAX_KEY = 'xp.courseBonus.max';

const GET_ADMIN_SETTINGS = gql`
  query GetAdminSettingsForXp {
    adminSettings { key value }
  }
`;
const UPDATE_ADMIN_SETTING = gql`
  mutation UpdateXpBoundsSetting($key: String!, $value: String!) {
    updateAdminSetting(key: $key, value: $value) { key value }
  }
`;

// mymusic.coach Plus prices (API lib/membership.ts). Empty = that plan is
// not on sale; the membership page shows "opens soon" while neither is set.
const MEMBERSHIP_PRICE_FIELDS = [
  { key: 'membership.monthlyPrice', label: 'Monthly price (CHF)', placeholder: 'not on sale' },
  { key: 'membership.yearlyPrice', label: 'Yearly price (CHF)', placeholder: 'not on sale' },
  { key: 'membership.launchAfterCourses', label: 'On sale after more than … courses', placeholder: 'no minimum' },
];

function MembershipPricesCard() {
  const { data, refetch } = useQuery(GET_ADMIN_SETTINGS, { fetchPolicy: 'cache-and-network' });
  const [save, { loading, error }] = useMutation(UPDATE_ADMIN_SETTING);
  const [values, setValues] = useState<Record<string, string>>({});
  const [saved, setSaved] = useState(false);
  const stored = (key: string) => data?.adminSettings?.find((setting: any) => setting.key === key)?.value ?? '';
  const value = (key: string) => values[key] ?? stored(key);
  const valid = MEMBERSHIP_PRICE_FIELDS.every(({ key }) => value(key) === '' || (Number(value(key)) > 0 && Number(value(key)) < 10000));
  const launchAfter = Number(value('membership.launchAfterCourses')) || 0;

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!valid) return;
    for (const { key } of MEMBERSHIP_PRICE_FIELDS) {
      if (value(key) !== stored(key)) await save({ variables: { key, value: value(key) } });
    }
    await refetch();
    setValues({});
    setSaved(true);
  }

  return (
    <form onSubmit={submit} className="card space-y-3 p-5" data-testid="membership-prices">
      <div>
        <h3 className="font-semibold">mymusic.coach Plus</h3>
        <p className="mt-1 text-sm text-gray-600">
          The membership that includes every paid course. Leave a price empty to keep that plan off sale. Members, a teacher&rsquo;s
          subscribers and students, and invited people take courses free; everyone else buys them.
        </p>
      </div>
      <div className="flex flex-wrap items-end gap-3">
        {MEMBERSHIP_PRICE_FIELDS.map(({ key, label, placeholder }) => (
          <label key={key} className="flex flex-col gap-1 text-xs text-gray-600">
            {label}
            <input
              inputMode="decimal"
              value={value(key)}
              onChange={(event) => { setSaved(false); setValues((current) => ({ ...current, [key]: event.target.value.replace(',', '.') })); }}
              placeholder={placeholder}
              className="w-36 rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-900"
            />
          </label>
        ))}
        <button type="submit" disabled={!valid || loading} className="btn-primary">{loading ? 'Saving…' : 'Save prices'}</button>
        <Link href="/membership" target="_blank" className="text-sm text-primary-700 underline">View page</Link>
      </div>
      {launchAfter > 0 && (
        <p className="text-xs text-gray-500">
          The membership goes on sale automatically once more than {launchAfter} courses are published - leave this empty to sell it right away.
        </p>
      )}
      {saved && <p className="text-sm text-green-700">Saved.</p>}
      {error && <p className="text-sm text-red-700">{error.message}</p>}
    </form>
  );
}

function XpBoundsCard() {
  const { data, loading, refetch } = useQuery(GET_ADMIN_SETTINGS);
  const [updateSetting, { loading: saving }] = useMutation(UPDATE_ADMIN_SETTING);
  const settings = Object.fromEntries((data?.adminSettings ?? []).map((s: any) => [s.key, s.value]));
  const [min, setMin] = useState('');
  const [max, setMax] = useState('');

  useEffect(() => {
    if (data) {
      setMin(settings[COURSE_BONUS_MIN_KEY] ?? '5');
      setMax(settings[COURSE_BONUS_MAX_KEY] ?? '200');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    await Promise.all([
      updateSetting({ variables: { key: COURSE_BONUS_MIN_KEY, value: String(min) } }),
      updateSetting({ variables: { key: COURSE_BONUS_MAX_KEY, value: String(max) } }),
    ]);
    await refetch();
  }

  return (
    <div className="card p-5 space-y-3">
      <h3 className="font-semibold">XP &amp; Gamification</h3>
      <p className="text-sm text-gray-600">
        Bounds a teacher or admin can award a student as a course bonus (from the course&rsquo;s Students panel).
        Profile completion, first teacher booking, event attendance, lesson completion, and assessment XP are
        automatic and not configurable here.
      </p>
      {loading ? (
        <p className="text-sm text-gray-500">Loading…</p>
      ) : (
        <form onSubmit={save} className="flex flex-wrap items-end gap-4">
          <label className="text-sm font-medium">
            Min course bonus XP
            <input type="number" min="0" className="input mt-1 w-32" value={min} onChange={(e) => setMin(e.target.value)} />
          </label>
          <label className="text-sm font-medium">
            Max course bonus XP
            <input type="number" min="0" className="input mt-1 w-32" value={max} onChange={(e) => setMax(e.target.value)} />
          </label>
          <button disabled={saving} className="btn-primary rounded-lg px-4 py-2 text-sm">
            {saving ? 'Saving…' : 'Save'}
          </button>
        </form>
      )}
    </div>
  );
}

const GET_MAIL_OUTBOX = gql`
  query MailOutboxQueue($status: MailOutboxStatus) {
    mailOutbox(status: $status, limit: 100) {
      id kind bookingId recipients subject status attempts maxAttempts lastError nextAttemptAt sentAt createdAt
    }
  }
`;
const RETRY_MAIL_OUTBOX_MESSAGE = gql`
  mutation RetryMailOutboxMessage($id: ID!) {
    retryMailOutboxMessage(id: $id) { id status }
  }
`;

const MAIL_STATUS_STYLE: Record<string, string> = {
  PENDING: 'border-gray-200 bg-gray-50 text-gray-600',
  FAILED: 'border-amber-200 bg-amber-50 text-amber-700',
  DEAD_LETTER: 'border-red-200 bg-red-50 text-red-700',
  SENT: 'border-green-200 bg-green-50 text-green-700',
};

function MailOutboxTab() {
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'PENDING' | 'FAILED' | 'DEAD_LETTER' | 'SENT'>('ALL');
  const { data, loading, error, refetch } = useQuery(GET_MAIL_OUTBOX, {
    variables: { status: statusFilter === 'ALL' ? null : statusFilter },
    fetchPolicy: 'cache-and-network',
  });
  const [retry, { loading: retrying }] = useMutation(RETRY_MAIL_OUTBOX_MESSAGE);
  const messages: any[] = data?.mailOutbox ?? [];
  const deadLetterCount = messages.filter((m) => m.status === 'DEAD_LETTER').length;

  async function handleRetry(id: string) {
    await retry({ variables: { id } });
    await refetch();
  }

  return (
    <div className="space-y-4">
      <p className="text-sm text-gray-600">
        Booking confirmation emails are queued here and delivered by the worker, so a temporarily unreachable mail
        relay never fails a booking. A message stuck in <span className="font-medium text-red-700">DEAD_LETTER</span>{' '}
        means delivery kept failing (check <code>SMTP_*</code> configuration) and needs a manual retry once fixed.
      </p>
      {deadLetterCount > 0 && statusFilter !== 'DEAD_LETTER' && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          {deadLetterCount} message{deadLetterCount === 1 ? '' : 's'} in dead letter.{' '}
          <button className="font-medium underline" onClick={() => setStatusFilter('DEAD_LETTER')}>View them</button>
        </div>
      )}
      <div className="flex gap-2">
        {(['ALL', 'PENDING', 'FAILED', 'DEAD_LETTER', 'SENT'] as const).map((s) => (
          <button
            key={s}
            type="button"
            aria-pressed={statusFilter === s}
            onClick={() => setStatusFilter(s)}
            className={`rounded-full border px-3 py-1 text-sm transition-colors ${
              statusFilter === s ? 'border-primary-500 bg-primary-50 text-primary-700 font-medium' : 'border-gray-200 text-gray-600'
            }`}
          >
            {s === 'ALL' ? 'All' : s.replace('_', ' ')}
          </button>
        ))}
      </div>

      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          Failed to load mail queue: {error.message}
        </div>
      )}
      {!loading && messages.length === 0 && !error && (
        <p className="rounded-lg border border-dashed border-gray-200 px-4 py-6 text-center text-sm text-gray-500">
          No messages{statusFilter !== 'ALL' ? ` in ${statusFilter.toLowerCase().replace('_', ' ')}` : ''}.
        </p>
      )}

      <div className="space-y-2">
        {messages.map((m) => (
          <div key={m.id} className="card p-4">
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <p className="flex items-center gap-2 text-sm font-medium">
                  <span className={`rounded-full border px-2 py-0.5 text-xs ${MAIL_STATUS_STYLE[m.status] ?? ''}`}>{m.status}</span>
                  {m.subject}
                </p>
                <p className="mt-1 text-xs text-gray-500">To: {m.recipients.join(', ')}</p>
                <p className="mt-1 text-xs text-gray-400">
                  {m.kind} · attempt {m.attempts}/{m.maxAttempts} · queued {new Date(m.createdAt).toLocaleString()}
                  {m.sentAt
                    ? ` · sent ${new Date(m.sentAt).toLocaleString()}`
                    : m.status === 'DEAD_LETTER'
                      ? ' · no further automatic attempts'
                      : ` · next attempt ${new Date(m.nextAttemptAt).toLocaleString()}`}
                </p>
                {m.lastError && <p className="mt-1 text-xs text-red-600">Last error: {m.lastError}</p>}
              </div>
              {(m.status === 'DEAD_LETTER' || m.status === 'FAILED') && (
                <button
                  disabled={retrying}
                  onClick={() => void handleRetry(m.id)}
                  className="shrink-0 rounded-lg border border-gray-300 px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-50"
                >
                  Retry now
                </button>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function SettingsTab() {
  return (
    <div className="space-y-6">
      <div className="rounded-lg border border-blue-200 bg-blue-50 p-4 text-sm text-blue-800">
        <p className="font-medium">Platform configuration</p>
        <p className="mt-1">Security, identity and platform settings are managed via environment variables and the Keycloak admin console. Changes take effect on the next container restart.</p>
      </div>

      <MembershipPricesCard />
      <MembershipRevenueCard />
      <XpBoundsCard />

      <div className="card p-5 space-y-3">
        <h3 className="font-semibold flex items-center gap-2">
          <Key className="h-4 w-4" /> Identity Provider
        </h3>
        <dl className="space-y-2 text-sm">
          <div className="flex gap-2">
            <dt className="w-40 shrink-0 font-medium text-gray-600">Issuer URL</dt>
            <dd className="font-mono text-gray-800 break-all">{KEYCLOAK_ISSUER_URL}</dd>
          </div>
          <div className="flex gap-2">
            <dt className="w-40 shrink-0 font-medium text-gray-600">Client ID</dt>
            <dd className="font-mono text-gray-800">{KEYCLOAK_CLIENT_ID}</dd>
          </div>
          <div className="flex gap-2">
            <dt className="w-40 shrink-0 font-medium text-gray-600">Redirect URIs</dt>
            <dd className="font-mono text-gray-800 break-all">{KEYCLOAK_REDIRECT_URIS}</dd>
          </div>
        </dl>
        <a
          href={KEYCLOAK_USERS_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1.5 text-sm font-medium text-primary-600 hover:underline"
        >
          <Shield className="h-3.5 w-3.5" /> Open User Management
        </a>
      </div>

      <div className="card p-5 space-y-3">
        <h3 className="font-semibold">Platform Defaults</h3>
        <dl className="space-y-2 text-sm">
          <div className="flex gap-2">
            <dt className="w-40 shrink-0 font-medium text-gray-600">Currency</dt>
            <dd className="text-gray-800">CHF (Swiss Franc)</dd>
          </div>
          <div className="flex gap-2">
            <dt className="w-40 shrink-0 font-medium text-gray-600">Timezone</dt>
            <dd className="text-gray-800">Europe/Zurich</dd>
          </div>
          <div className="flex gap-2">
            <dt className="w-40 shrink-0 font-medium text-gray-600">Languages</dt>
            <dd className="text-gray-800">English, Deutsch, Français, Italiano</dd>
          </div>
        </dl>
        <p className="text-xs text-gray-500">Edit <code>.env</code> and restart containers to change platform defaults.</p>
      </div>
    </div>
  );
}

const TABS: { id: Tab; label: string; icon: any }[] = [
  { id: 'overview', label: 'Overview', icon: BarChart3 },
  { id: 'users', label: 'Users', icon: Users },
  { id: 'applications', label: 'Applications', icon: UserCheck },
  { id: 'content', label: 'Content', icon: BookOpen },
  { id: 'library', label: 'Library use', icon: Library },
  { id: 'digitisation', label: 'Digitisation', icon: Disc3 },
  { id: 'support', label: 'Support', icon: LifeBuoy },
  { id: 'blog', label: 'Blog', icon: Newspaper },
  { id: 'legal', label: 'Legal pages', icon: Scale },
  { id: 'mail', label: 'Mail queue', icon: Mail },
  { id: 'settings', label: 'Settings', icon: Settings },
];

// Each tab only mounts (and queries) once selected, so an admin landing on
// "Overview" had no way to know a new application was waiting, or that
// mail delivery had started dead-lettering, without clicking into every
// tab to check ("I don't see any reminder or notification as an admin" -
// direct user feedback). This runs once at the page level regardless of
// which tab is active, and only needs id fields - cheap enough to poll.
const GET_SECOND_FACTOR = gql`
  query MySecondFactor { mySecondFactor }
`;

const GET_ADMIN_BADGES = gql`
  query AdminNavBadges {
    teacherApplications(status: PENDING) { id }
    mailOutbox(status: DEAD_LETTER, limit: 100) { id }
    supportQueueCounts { waitingForUs }
  }
`;
const BADGE_POLL_MS = 60_000;

export default function AdminPage() {
  const { data: session, status } = useSession();
  const [activeTab, setActiveTab] = useState<Tab>('overview');
  // Links from staff e-mails: /admin?tab=support&ticket=MMC-S-…
  const [linkedTicket, setLinkedTicket] = useState<string | null>(null);
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const tab = params.get('tab') as Tab | null;
    if (tab && TABS.some((entry) => entry.id === tab)) setActiveTab(tab);
    setLinkedTicket(params.get('ticket'));
  }, []);
  const isAdmin = hasRole(session?.roles, 'ADMIN');
  const { data: badgeData } = useQuery(GET_ADMIN_BADGES, {
    skip: !isAdmin,
    pollInterval: BADGE_POLL_MS,
    fetchPolicy: 'cache-and-network',
  });
  const pendingApplicationCount: number = badgeData?.teacherApplications?.length ?? 0;
  const { data: secondFactorData } = useQuery(GET_SECOND_FACTOR, { skip: !isAdmin, fetchPolicy: 'cache-and-network' });
  const deadLetterMailCount: number = badgeData?.mailOutbox?.length ?? 0;
  const tabBadgeCount: Partial<Record<Tab, number>> = {
    applications: pendingApplicationCount,
    mail: deadLetterMailCount,
    support: badgeData?.supportQueueCounts?.waitingForUs ?? 0,
  };

  if (status === 'loading') {
    return (
      <div className="min-h-screen bg-gray-50 flex items-center justify-center">
        <div className="animate-pulse text-gray-400">Loading...</div>
      </div>
    );
  }

  if (status === 'unauthenticated' || (status === 'authenticated' && !isAdmin)) {
    return (
      <div className="min-h-screen bg-gray-50 flex items-center justify-center px-6">
        <div className="card max-w-md p-8 text-center">
          <Shield className="mx-auto mb-4 h-12 w-12 text-gray-400" />
          <h1 className="mb-2 text-xl font-bold">Admin Access Required</h1>
          <p className="mb-6 text-sm text-gray-500">You need to be signed in as an administrator to access this page.</p>
          <button onClick={() => signIn('keycloak')} className="btn-primary w-full py-3">
            Sign In
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-gray-50">
      {/* Header */}
      <div className="bg-white border-b border-gray-200 px-6 py-6">
        <div className="mx-auto max-w-6xl">
          <Link href="/dashboard" className="text-sm text-primary-700">← Dashboard</Link>
          <div className="mt-4 flex items-center gap-2 mb-1">
            <Shield className="h-5 w-5 text-primary-600" />
            <h1 className="text-2xl font-bold">Admin Dashboard</h1>
          </div>
          <p className="text-sm text-gray-500">Manage users, content, and platform settings. Secrets remain in protected deployment configuration.</p>
          {/* Students and teachers must use a second factor at login
              (deploy/scripts/configure-keycloak-2fa.py); admins may opt in. */}
          {/* Only when Keycloak says this admin has neither a passkey nor an
              authenticator app (null - unknown - shows nothing). */}
          {secondFactorData?.mySecondFactor === false && (
            <p className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900" data-testid="admin-2fa-banner">
              <Shield className="h-4 w-4 shrink-0" /> Protect your admin account: add a passkey (Face ID, Touch ID, Windows Hello) or an authenticator app.
              <a href={keycloakSigningInUrl} target="_blank" rel="noopener noreferrer" className="font-medium underline">Set it up</a>
            </p>
          )}
        </div>
      </div>

      <div className="mx-auto max-w-6xl px-6 py-6">
        <div className="flex flex-col gap-6 lg:flex-row">
          {/* Sidebar navigation */}
          <nav className="lg:w-56 shrink-0">
            <div className="flex gap-1 overflow-x-auto lg:flex-col lg:overflow-visible">
              {TABS.map((tab) => {
                const badgeCount = tabBadgeCount[tab.id] ?? 0;
                return (
                  <button
                    key={tab.id}
                    onClick={() => setActiveTab(tab.id)}
                    className={`flex items-center gap-2 whitespace-nowrap rounded-lg px-3 py-2 text-sm font-medium transition-colors ${
                      activeTab === tab.id
                        ? 'bg-primary-50 text-primary-700'
                        : 'text-gray-600 hover:bg-gray-100'
                    }`}
                  >
                    <tab.icon className="h-4 w-4" />
                    {tab.label}
                    {badgeCount > 0 && (
                      <span className="ml-auto flex h-5 min-w-[1.25rem] items-center justify-center rounded-full bg-red-500 px-1 text-xs font-semibold text-white">
                        {badgeCount}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </nav>

          {/* Main content */}
          <div className="flex-1 min-w-0">
            {activeTab === 'overview' && <OverviewTab />}
            {activeTab === 'users' && <UsersTab />}
            {activeTab === 'applications' && <ApplicationsTab />}
            {activeTab === 'content' && <ContentTab />}
            {activeTab === 'library' && <LibraryUsageTab />}
            {activeTab === 'digitisation' && <DigitisationAdminTab />}
            {activeTab === 'support' && <SupportAdminTab initialTicket={linkedTicket} />}
            {activeTab === 'blog' && <BlogAdminTab />}
            {activeTab === 'legal' && <LegalPagesTab />}
            {activeTab === 'mail' && <MailOutboxTab />}
            {activeTab === 'settings' && <SettingsTab />}
          </div>
        </div>
      </div>
    </div>
  );
}
