'use client';

import { useEffect, useState } from 'react';
import { gql, useMutation, useQuery } from '@apollo/client';
import { AlertTriangle, ArrowLeft, RotateCcw, Undo2 } from 'lucide-react';
import { formatMoney } from '@/lib/digitisation';
import { MessageList, STATUS_STYLES, TICKET_FIELDS, AttachmentPicker, useAttachments } from '@/components/support/shared';
import { Section, Field, Message, errorText, when } from '@/components/admin/digitisation/shared';

// Admin > Support (slice 5c): the queue, one ticket beside its order's full
// timeline, replies / internal notes / canned replies, quick actions
// (request info, refund, redo transfer, carrier claim) and settings.

const STAFF_FIELDS = `${TICKET_FIELDS}
  overdue firstResponseDueAt firstResponseAt carrierClaimReference
  assignee { id name } customer { name email guest }
  events { id field before after actor createdAt }`;

const GET_QUEUE = gql`
  query AdminSupportQueue($filter: SupportTicketFilter) {
    adminSupportTickets(filter: $filter) { id number subject typeLabel status statusLabel priority updatedAt overdue assignee { id name } customer { name email guest } order { number } }
    supportQueueCounts { open unassigned overdue waitingForUs }
  }
`;
const GET_TICKET = gql`query AdminSupportTicket($number: String!) { supportTicket(number: $number) { ${STAFF_FIELDS} } }`;
const GET_SETTINGS = gql`
  query SupportSettings {
    supportSettings { staffEmail cannedReplies { title body } staff { id name } resolutionCodes { code label } }
    supportTicketTypes { type label }
  }
`;
const REPLY = gql`mutation StaffReply($number: String!, $input: StaffReplyInput!) { staffReplySupportTicket(number: $number, input: $input) { ${STAFF_FIELDS} } }`;
const UPDATE = gql`mutation UpdateTicket($number: String!, $input: UpdateSupportTicketInput!) { updateSupportTicket(number: $number, input: $input) { ${STAFF_FIELDS} } }`;
const REFUND = gql`mutation SupportRefund($number: String!, $amountCents: Int!, $note: String) { supportRefund(number: $number, amountCents: $amountCents, note: $note) { ${STAFF_FIELDS} } }`;
const REDO = gql`mutation SupportRedo($number: String!, $note: String!) { supportRequestRedo(number: $number, note: $note) { ${STAFF_FIELDS} } }`;
const SAVE_SETTINGS = gql`
  mutation SaveSupportSettings($input: SupportSettingsInput!) {
    saveSupportSettings(input: $input) { staffEmail cannedReplies { title body } staff { id name } resolutionCodes { code label } }
  }
`;

const STATUSES = ['OPEN', 'WAITING_CUSTOMER', 'WAITING_CARRIER', 'WAITING_LAB', 'RESOLVED', 'CLOSED'];
const PRIORITY_STYLES: Record<string, string> = { URGENT: 'text-red-700 font-semibold', HIGH: 'text-amber-700 font-medium', NORMAL: 'text-gray-600', LOW: 'text-gray-400' };

export function SupportAdminTab({ initialTicket }: { initialTicket?: string | null }) {
  const [view, setView] = useState<'queue' | 'settings'>('queue');
  const [open, setOpen] = useState<string | null>(initialTicket ?? null);
  useEffect(() => setOpen(initialTicket ?? null), [initialTicket]);
  if (open) return <TicketDetail number={open} onBack={() => setOpen(null)} />;
  return (
    <div className="space-y-4">
      <div className="flex gap-1 rounded-lg bg-gray-100 p-1 text-sm w-fit">
        {(['queue', 'settings'] as const).map((id) => (
          <button key={id} onClick={() => setView(id)} className={`rounded-md px-3 py-1.5 font-medium ${view === id ? 'bg-white text-ink shadow-sm' : 'text-gray-600'}`}>
            {id === 'queue' ? 'Queue' : 'Canned replies & alerts'}
          </button>
        ))}
      </div>
      {view === 'queue' ? <Queue onOpen={setOpen} /> : <SettingsSection />}
    </div>
  );
}

function Queue({ onOpen }: { onOpen(number: string): void }) {
  const [filter, setFilter] = useState<any>({ status: 'ACTIVE' });
  const [search, setSearch] = useState('');
  const { data: settings } = useQuery(GET_SETTINGS);
  const { data, loading, error } = useQuery(GET_QUEUE, { variables: { filter: { ...filter, search: search.trim() || null } }, fetchPolicy: 'cache-and-network', pollInterval: 60_000 });
  const tickets: any[] = data?.adminSupportTickets ?? [];
  const counts = data?.supportQueueCounts;
  const set = (key: string, value: any) => setFilter({ ...filter, [key]: value || null });
  return (
    <Section title="Support queue" intro="Requests from customers about deliveries, recordings, originals and payments. Overdue first answers (more than one working day) come first.">
      {counts && (
        <div className="mb-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
          {[['Open', counts.open], ['Waiting for us', counts.waitingForUs], ['Unassigned', counts.unassigned], ['Overdue', counts.overdue]].map(([label, value]) => (
            <div key={label} className={`rounded-lg border px-3 py-2 ${label === 'Overdue' && value ? 'border-red-200 bg-red-50' : 'border-gray-200'}`}>
              <p className="text-xs text-muted">{label}</p>
              <p className="text-xl font-semibold text-ink">{value}</p>
            </div>
          ))}
        </div>
      )}
      <div className="mb-4 flex flex-wrap gap-2 text-sm">
        <input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search number, subject, e-mail, order" className="input min-w-[14rem] flex-1" />
        <select value={filter.status ?? ''} onChange={(event) => set('status', event.target.value)} className="input w-auto">
          <option value="ACTIVE">Active</option>
          <option value="">All</option>
          {['NEW', ...STATUSES].map((status) => <option key={status} value={status}>{status.replace('_', ' ').toLowerCase()}</option>)}
        </select>
        <select value={filter.type ?? ''} onChange={(event) => set('type', event.target.value)} className="input w-auto">
          <option value="">Any type</option>
          {(settings?.supportTicketTypes ?? []).map((entry: any) => <option key={entry.type} value={entry.type}>{entry.label}</option>)}
        </select>
        <select value={filter.assigneeId ?? ''} onChange={(event) => set('assigneeId', event.target.value)} className="input w-auto">
          <option value="">Anyone</option>
          <option value="UNASSIGNED">Unassigned</option>
          {(settings?.supportSettings?.staff ?? []).map((member: any) => <option key={member.id} value={member.id}>{member.name}</option>)}
        </select>
        <label className="flex items-center gap-1.5"><input type="checkbox" checked={!!filter.overdueOnly} onChange={(event) => set('overdueOnly', event.target.checked)} /> Overdue only</label>
      </div>
      {error ? (
        <p className="text-sm text-red-700">{errorText(error, 'The queue could not be loaded.')}</p>
      ) : loading && !data ? (
        <p className="text-sm text-gray-500">Loading…</p>
      ) : tickets.length === 0 ? (
        <p className="rounded-lg border border-dashed border-gray-200 p-6 text-center text-sm text-muted">No requests match.</p>
      ) : (
        <ul className="divide-y divide-gray-100 rounded-lg border border-gray-200" data-testid="support-queue">
          {tickets.map((ticket) => (
            <li key={ticket.id}>
              <button onClick={() => onOpen(ticket.number)} className="flex w-full flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4 py-3 text-left hover:bg-gray-50">
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5 font-medium text-ink">
                    {ticket.overdue && <AlertTriangle className="h-4 w-4 shrink-0 text-red-600" aria-label="Overdue" />}
                    <span className="truncate">{ticket.subject}</span>
                  </span>
                  <span className="block truncate text-xs text-muted">
                    {ticket.number} · {ticket.typeLabel} · {ticket.customer?.name}{ticket.customer?.guest ? ' (guest)' : ''}{ticket.order ? ` · ${ticket.order.number}` : ''} · {when(ticket.updatedAt)}
                  </span>
                </span>
                <span className="flex shrink-0 items-center gap-3 text-xs">
                  <span className={PRIORITY_STYLES[ticket.priority]}>{ticket.priority.toLowerCase()}</span>
                  <span className="text-muted">{ticket.assignee?.name ?? 'unassigned'}</span>
                  <span className={`rounded-full px-2 py-0.5 font-medium ${STATUS_STYLES[ticket.status]}`}>{ticket.statusLabel}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

function TicketDetail({ number, onBack }: { number: string; onBack(): void }) {
  const { data, error } = useQuery(GET_TICKET, { variables: { number }, fetchPolicy: 'cache-and-network', pollInterval: 60_000 });
  const { data: settings } = useQuery(GET_SETTINGS);
  const [reply, { loading: sending }] = useMutation(REPLY);
  const [update] = useMutation(UPDATE);
  const [refund, { loading: refunding }] = useMutation(REFUND);
  const [redo] = useMutation(REDO);
  const { files, setFiles, upload } = useAttachments();
  const [body, setBody] = useState('');
  const [internal, setInternal] = useState(false);
  const [replyStatus, setReplyStatus] = useState('');
  const [action, setAction] = useState<'' | 'refund' | 'redo' | 'claim'>('');
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const ticket = data?.supportTicket;
  const cfg = settings?.supportSettings;

  if (error) return <p className="text-sm text-red-700">{errorText(error, 'This request could not be loaded.')}</p>;
  if (!ticket) return <p className="text-sm text-gray-500">Loading…</p>;

  const run = async (fn: () => Promise<unknown>, done: string) => {
    setMessage(null);
    try {
      await fn();
      setMessage({ ok: true, text: done });
      return true;
    } catch (e) {
      setMessage({ ok: false, text: errorText(e, 'That did not work.') });
      return false;
    }
  };
  const change = (input: any, done = 'Saved.') => run(() => update({ variables: { number, input } }), done);
  const sendReply = async (event: React.FormEvent) => {
    event.preventDefault();
    const okay = await run(async () => {
      const attachments = await upload();
      await reply({ variables: { number, input: { body, internal, status: replyStatus || null, attachments } } });
    }, internal ? 'Note added.' : 'Reply sent - the customer has been e-mailed.');
    if (okay) {
      setBody('');
      setFiles([]);
      setReplyStatus('');
    }
  };
  const remaining = ticket.order ? ticket.order.totalCents - ticket.order.refundedCents : 0;

  return (
    <div className="space-y-4">
      <button onClick={onBack} className="flex items-center gap-1 text-sm text-gray-600 hover:text-gray-900"><ArrowLeft className="h-4 w-4" /> Queue</button>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold text-ink">{ticket.subject}</h2>
          <p className="text-sm text-muted">
            {ticket.number} · {ticket.customer?.name} &lt;{ticket.customer?.email}&gt;{ticket.customer?.guest ? ' · guest' : ''} · opened {when(ticket.createdAt)}
          </p>
          {ticket.overdue && <p className="mt-1 flex items-center gap-1 text-sm font-medium text-red-700"><AlertTriangle className="h-4 w-4" /> First answer was due {when(ticket.firstResponseDueAt)}</p>}
        </div>
        <span className={`rounded-full px-3 py-1 text-sm font-semibold ${STATUS_STYLES[ticket.status]}`}>{ticket.statusLabel}</span>
      </div>

      <div className="grid gap-3 rounded-xl border border-gray-200 bg-white p-4 text-sm sm:grid-cols-2 lg:grid-cols-3">
        <Field label="Status">
          <select value={ticket.status} onChange={(event) => change({ status: event.target.value }, 'Status changed - the customer has been e-mailed.')} className="input w-full">
            {ticket.status === 'NEW' && <option value="NEW">New</option>}
            {STATUSES.map((status) => <option key={status} value={status}>{status.replace('_', ' ').toLowerCase()}</option>)}
          </select>
        </Field>
        <Field label="Priority">
          <select value={ticket.priority} onChange={(event) => change({ priority: event.target.value })} className="input w-full">
            {['URGENT', 'HIGH', 'NORMAL', 'LOW'].map((priority) => <option key={priority} value={priority}>{priority.toLowerCase()}</option>)}
          </select>
        </Field>
        <Field label="Type">
          <select value={ticket.type} onChange={(event) => change({ type: event.target.value })} className="input w-full">
            {(settings?.supportTicketTypes ?? []).map((entry: any) => <option key={entry.type} value={entry.type}>{entry.label}</option>)}
          </select>
        </Field>
        <Field label="Assignee">
          <select value={ticket.assignee?.id ?? ''} onChange={(event) => change({ assigneeId: event.target.value })} className="input w-full">
            <option value="">Unassigned</option>
            {(cfg?.staff ?? []).map((member: any) => <option key={member.id} value={member.id}>{member.name}</option>)}
          </select>
        </Field>
        <Field label="Resolution">
          <select value={ticket.resolutionCode ?? ''} onChange={(event) => change({ resolutionCode: event.target.value })} className="input w-full">
            <option value="">-</option>
            {(cfg?.resolutionCodes ?? []).map((entry: any) => <option key={entry.code} value={entry.code}>{entry.label}</option>)}
          </select>
        </Field>
      </div>
      <Message message={message} />

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="space-y-4">
          <div className="rounded-xl border border-gray-200 bg-gray-50 p-4">
            <MessageList messages={ticket.messages} staffView />
          </div>
          <form onSubmit={sendReply} className={`space-y-3 rounded-xl border p-4 ${internal ? 'border-dashed border-amber-300 bg-amber-50' : 'border-gray-200 bg-white'}`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex gap-1 rounded-lg bg-gray-100 p-1 text-sm">
                <button type="button" onClick={() => setInternal(false)} className={`rounded-md px-3 py-1 ${!internal ? 'bg-white shadow-sm' : 'text-gray-600'}`}>Reply to customer</button>
                <button type="button" onClick={() => setInternal(true)} className={`rounded-md px-3 py-1 ${internal ? 'bg-white shadow-sm' : 'text-gray-600'}`}>Internal note</button>
              </div>
              {!!cfg?.cannedReplies?.length && !internal && (
                <select value="" onChange={(event) => setBody((current) => (current ? `${current}\n\n` : '') + cfg.cannedReplies[Number(event.target.value)].body)} className="input w-auto text-sm">
                  <option value="">Insert canned reply…</option>
                  {cfg.cannedReplies.map((entry: any, index: number) => <option key={index} value={index}>{entry.title}</option>)}
                </select>
              )}
            </div>
            <textarea value={body} onChange={(event) => setBody(event.target.value)} rows={5} required className="input w-full" placeholder={internal ? 'Only staff see this.' : 'The customer is e-mailed with this reply.'} />
            <AttachmentPicker files={files} setFiles={setFiles} />
            <div className="flex flex-wrap items-center gap-3">
              <button type="submit" disabled={sending} className="btn-primary">{internal ? 'Add note' : 'Send reply'}</button>
              {!internal && (
                <label className="flex flex-wrap items-center gap-2 text-sm text-gray-700">
                  <span className="whitespace-nowrap">and set status</span>
                  <select value={replyStatus} onChange={(event) => setReplyStatus(event.target.value)} className="input w-auto">
                    <option value="">(unchanged)</option>
                    <option value="WAITING_CUSTOMER">Waiting for customer (request info)</option>
                    <option value="RESOLVED">Resolved</option>
                  </select>
                </label>
              )}
            </div>
          </form>
        </div>

        <aside className="space-y-4">
          <div className="rounded-xl border border-gray-200 bg-white p-4 text-sm">
            <h3 className="mb-2 font-semibold text-ink">Quick actions</h3>
            <div className="flex flex-wrap gap-2">
              {ticket.order && remaining > 0 && <button onClick={() => setAction(action === 'refund' ? '' : 'refund')} className="btn-secondary inline-flex items-center gap-1 text-xs"><Undo2 className="h-3.5 w-3.5" /> Refund</button>}
              {ticket.order && <button onClick={() => setAction(action === 'redo' ? '' : 'redo')} className="btn-secondary inline-flex items-center gap-1 text-xs"><RotateCcw className="h-3.5 w-3.5" /> Redo transfer</button>}
              <button onClick={() => setAction(action === 'claim' ? '' : 'claim')} className="btn-secondary text-xs">Carrier claim</button>
            </div>
            {action === 'refund' && (
              <form
                className="mt-3 space-y-2"
                onSubmit={async (event) => {
                  event.preventDefault();
                  const cents = Math.round(Number(amount.replace(',', '.')) * 100);
                  if (!window.confirm(`Refund ${formatMoney(cents, ticket.order.currency)} to the customer's card?`)) return;
                  if (await run(() => refund({ variables: { number, amountCents: cents, note } }), 'Refunded - the customer has been e-mailed.')) { setAction(''); setAmount(''); setNote(''); }
                }}
              >
                <p className="text-xs text-muted">Paid {formatMoney(ticket.order.totalCents, ticket.order.currency)}, refunded so far {formatMoney(ticket.order.refundedCents, ticket.order.currency)}.</p>
                <input value={amount} onChange={(event) => setAmount(event.target.value)} inputMode="decimal" placeholder={`Amount (max ${(remaining / 100).toFixed(2)})`} required className="input w-full" />
                <input value={note} onChange={(event) => setNote(event.target.value)} placeholder="Reason (shown to the customer)" className="input w-full" />
                <button type="submit" disabled={refunding} className="btn-primary text-xs">Refund via Stripe</button>
              </form>
            )}
            {action === 'redo' && (
              <form className="mt-3 space-y-2" onSubmit={async (event) => { event.preventDefault(); if (await run(() => redo({ variables: { number, note } }), 'The lab has been asked to redo it.')) { setAction(''); setNote(''); } }}>
                <textarea value={note} onChange={(event) => setNote(event.target.value)} rows={3} required placeholder="What should the lab redo? (item, side, problem)" className="input w-full" />
                <button type="submit" className="btn-primary text-xs">Send to the lab</button>
              </form>
            )}
            {action === 'claim' && (
              <form className="mt-3 space-y-2" onSubmit={async (event) => { event.preventDefault(); if (await change({ carrierClaimReference: note, status: 'WAITING_CARRIER' }, 'Claim recorded.')) { setAction(''); setNote(''); } }}>
                <input value={note} onChange={(event) => setNote(event.target.value)} required placeholder="DHL / EasyPost claim reference" className="input w-full" />
                <button type="submit" className="btn-primary text-xs">Record claim, wait for carrier</button>
              </form>
            )}
            {ticket.carrierClaimReference && <p className="mt-3 text-xs text-gray-700">Carrier claim: <strong>{ticket.carrierClaimReference}</strong></p>}
          </div>

          {ticket.order && (
            <div className="rounded-xl border border-gray-200 bg-white p-4 text-sm">
              <h3 className="font-semibold text-ink">Order {ticket.order.number}</h3>
              <p className="mb-3 text-xs text-muted">{ticket.order.statusLabel} · {formatMoney(ticket.order.totalCents, ticket.order.currency)}{ticket.order.refundedCents ? ` · refunded ${formatMoney(ticket.order.refundedCents, ticket.order.currency)}` : ''}</p>
              <ol className="max-h-[28rem] space-y-2 overflow-y-auto border-l-2 border-primary-100 pl-3 text-xs">
                {[...ticket.order.events].reverse().map((event: any) => (
                  <li key={event.id}>
                    <p className={event.customerVisible ? 'text-gray-800' : 'italic text-amber-800'}>{event.customerVisible ? '' : 'Internal: '}{event.message}</p>
                    <p className="text-muted">{when(event.createdAt)}</p>
                  </li>
                ))}
              </ol>
            </div>
          )}

          <details className="rounded-xl border border-gray-200 bg-white p-4 text-xs">
            <summary className="cursor-pointer text-sm font-semibold text-ink">History ({ticket.events.length})</summary>
            <ol className="mt-2 space-y-1">
              {ticket.events.map((event: any) => (
                <li key={event.id} className="text-gray-700">
                  {when(event.createdAt)} · {event.actor}: {event.field}{event.before || event.after ? ` ${event.before ?? '-'} → ${event.after ?? '-'}` : ''}
                </li>
              ))}
            </ol>
          </details>
        </aside>
      </div>
    </div>
  );
}

function SettingsSection() {
  const { data } = useQuery(GET_SETTINGS);
  const [save, { loading }] = useMutation(SAVE_SETTINGS);
  const [staffEmail, setStaffEmail] = useState('');
  const [replies, setReplies] = useState<Array<{ title: string; body: string }>>([]);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => {
    if (!data) return;
    setStaffEmail(data.supportSettings.staffEmail);
    setReplies(data.supportSettings.cannedReplies.map(({ title, body }: any) => ({ title, body })));
  }, [data]);
  const edit = (index: number, key: 'title' | 'body', value: string) => setReplies(replies.map((reply, i) => (i === index ? { ...reply, [key]: value } : reply)));
  return (
    <Section title="Canned replies & alerts" intro="Who is alerted about new and overdue requests, and ready-made answers to insert into a reply.">
      <form
        className="space-y-5"
        onSubmit={async (event) => {
          event.preventDefault();
          setMessage(null);
          try {
            await save({ variables: { input: { staffEmail, cannedReplies: replies } } });
            setMessage({ ok: true, text: 'Saved.' });
          } catch (e) {
            setMessage({ ok: false, text: errorText(e, 'Could not save.') });
          }
        }}
      >
        <Field label="Staff alert e-mail" hint="Comma-separated. Empty: every admin is alerted.">
          <input value={staffEmail} onChange={(event) => setStaffEmail(event.target.value)} placeholder="support@mymusic.coach" className="input w-full" />
        </Field>
        <div className="space-y-3">
          {replies.map((reply, index) => (
            <div key={index} className="space-y-2 rounded-lg border border-gray-200 p-3">
              <div className="flex gap-2">
                <input value={reply.title} onChange={(event) => edit(index, 'title', event.target.value)} placeholder="Title" className="input flex-1" />
                <button type="button" onClick={() => setReplies(replies.filter((_, i) => i !== index))} className="text-sm text-red-700 hover:underline">Remove</button>
              </div>
              <textarea value={reply.body} onChange={(event) => edit(index, 'body', event.target.value)} rows={3} placeholder="Reply text" className="input w-full" />
            </div>
          ))}
          <button type="button" onClick={() => setReplies([...replies, { title: '', body: '' }])} className="btn-secondary text-sm">Add canned reply</button>
        </div>
        <Message message={message} />
        <button type="submit" disabled={loading} className="btn-primary">Save</button>
      </form>
    </Section>
  );
}
