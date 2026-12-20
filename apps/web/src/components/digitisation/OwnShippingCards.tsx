'use client';

import { useState } from 'react';
import { gql, useMutation } from '@apollo/client';
import { FileText, MapPin, Printer, Send, Upload } from 'lucide-react';
import { uploadFileToStorage } from '@/lib/upload';
import { COUNTRY_NAMES } from '@/lib/digitisation';

// The order page's cards for orders the customer ships themselves
// (deliveryMethod OWN_CARRIER) or gets back on their own prepaid label
// (returnMethod OWN_LABEL): where to send the parcel, the optional carrier
// and tracking number, and the upload of the return label.

const REQUEST_UPLOAD = gql`
  mutation RequestReturnLabelUpload($filename: String!, $contentType: String!) {
    requestUploadUrl(purpose: SUPPORT_ATTACHMENT, filename: $filename, contentType: $contentType) { uploadUrl fileUrl }
  }
`;

const ACCEPT = 'image/jpeg,image/png,image/webp,image/heic,application/pdf';
const errorText = (e: any, fallback: string) => e?.graphQLErrors?.[0]?.message ?? e?.message ?? fallback;

export function SendToCard({ order, report, reporting }: { order: any; report(carrier: string, trackingNumber: string): Promise<unknown>; reporting: boolean }) {
  const [carrier, setCarrier] = useState(order.ownShipment?.carrier ?? '');
  const [tracking, setTracking] = useState(order.ownShipment?.trackingNumber ?? '');
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const sent = Boolean(order.ownShipment);
  if (!order.sendTo?.length) return null;
  // The lab's country is the last line of its address.
  const crossBorder = order.sendTo[order.sendTo.length - 1] !== (COUNTRY_NAMES[order.country] ?? order.country);

  async function onSubmit(event: React.FormEvent) {
    event.preventDefault();
    setMessage(null);
    try {
      await report(carrier, tracking);
      setMessage({ ok: true, text: 'Thank you - we let you know when your parcel arrives.' });
    } catch (e: any) {
      setMessage({ ok: false, text: errorText(e, 'That did not work - please try again.') });
    }
  }

  return (
    <section className="card space-y-4 border-primary-200 p-5" data-testid="order-send-to">
      <h3 className="flex items-center gap-2 text-sm font-semibold text-ink"><MapPin className="h-4 w-4 text-primary-600" /> Send your parcel to</h3>
      <address className="not-italic rounded-lg bg-gray-50 p-3 text-sm leading-relaxed text-gray-800" data-testid="order-send-to-address">
        {order.sendTo.map((line: string) => <span key={line} className="block">{line}</span>)}
      </address>
      <p className="text-xs text-muted">
        Write the order number on the box and put the packing slip inside. You choose and pay the carrier; the parcel travels at your risk until it reaches us.
        {crossBorder ? ' From abroad, send it with all duties and taxes paid (DDP) - we cannot accept a parcel with charges to pay.' : ''}
      </p>
      <button type="button" onClick={() => window.print()} className="btn-secondary inline-flex items-center gap-2"><Printer className="h-4 w-4" /> Print packing slip</button>
      {order.canReportShipment && (
        <form onSubmit={onSubmit} className="space-y-2 border-t border-gray-100 pt-3" data-testid="order-report-shipment">
          <p className="text-sm font-medium text-gray-700">{sent ? 'Your parcel is on its way' : 'Sent it? Tell us (optional)'}</p>
          <div className="grid gap-2 sm:grid-cols-2">
            <input value={carrier} onChange={(event) => setCarrier(event.target.value)} maxLength={60} className="input" placeholder="Carrier, e.g. DHL" aria-label="Carrier" />
            <input value={tracking} onChange={(event) => setTracking(event.target.value)} maxLength={60} className="input" placeholder="Tracking number" aria-label="Tracking number" />
          </div>
          <button type="submit" disabled={reporting} className="btn-secondary inline-flex items-center gap-2"><Send className="h-4 w-4" /> {reporting ? 'Saving…' : sent ? 'Update' : 'I have sent my parcel'}</button>
          {message && <p className={`text-xs ${message.ok ? 'text-green-700' : 'text-red-700'}`} role="status">{message.text}</p>}
        </form>
      )}
    </section>
  );
}

export function ReturnLabelCard({ order, upload, uploading }: { order: any; upload(file: { fileUrl: string; name: string }, carrier: string, trackingNumber: string): Promise<unknown>; uploading: boolean }) {
  const label = order.returnLabel;
  const [file, setFile] = useState<File | null>(null);
  const [carrier, setCarrier] = useState(label?.carrier ?? '');
  const [tracking, setTracking] = useState(label?.trackingNumber ?? '');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [requestUpload] = useMutation(REQUEST_UPLOAD);
  if (order.returnMethod !== 'OWN_LABEL' || ['CANCELLED', 'REFUNDED', 'PENDING_PAYMENT'].includes(order.status)) return null;

  async function onSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!file) return;
    setMessage(null);
    setBusy(true);
    try {
      if (file.size > 20 * 1024 * 1024) throw new Error(`${file.name} is larger than 20 MB.`);
      const fileUrl = await uploadFileToStorage(async (filename, contentType) => {
        const { data } = await requestUpload({ variables: { filename, contentType } });
        return data.requestUploadUrl;
      }, file);
      await upload({ fileUrl, name: file.name }, carrier, tracking);
      setFile(null);
      setMessage({ ok: true, text: 'Thank you - we have your return label.' });
    } catch (e: any) {
      setMessage({ ok: false, text: errorText(e, 'The label could not be uploaded - please try again.') });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className={`card space-y-3 p-5 ${!label && order.status === 'FILES_READY' ? 'border-amber-300' : ''}`} data-testid="order-return-label">
      <h3 className="flex items-center gap-2 text-sm font-semibold text-ink"><FileText className="h-4 w-4 text-primary-600" /> Your return label</h3>
      {label ? (
        <p className="text-sm text-gray-700">
          {label.url ? <a href={label.url} target="_blank" rel="noreferrer" className="text-primary-700 hover:underline">{label.name}</a> : label.name}
          {label.carrier ? ` · ${label.carrier}` : ''}{label.trackingNumber ? ` · tracking ${label.trackingNumber}` : ''}
        </p>
      ) : (
        <p className="text-sm text-muted">
          Buy a prepaid label from the carrier of your choice, addressed to you and sent from our studio (the address above), and upload it here. We pack the box and hand it to your carrier when your files are ready.
        </p>
      )}
      {order.canUploadReturnLabel && (
        <form onSubmit={onSubmit} className="space-y-2">
          <label className="block text-sm">
            <span className="font-medium text-gray-700">{label ? 'Replace the label' : 'Label (PDF or photo)'}</span>
            <input type="file" accept={ACCEPT} onChange={(event) => setFile(event.target.files?.[0] ?? null)} className="mt-1 block w-full text-sm" data-testid="return-label-file" />
          </label>
          <div className="grid gap-2 sm:grid-cols-2">
            <input value={carrier} onChange={(event) => setCarrier(event.target.value)} maxLength={60} className="input" placeholder="Carrier (optional)" aria-label="Return carrier" />
            <input value={tracking} onChange={(event) => setTracking(event.target.value)} maxLength={60} className="input" placeholder="Tracking number (optional)" aria-label="Return tracking number" />
          </div>
          <button type="submit" disabled={!file || busy || uploading} className="btn-secondary inline-flex items-center gap-2"><Upload className="h-4 w-4" /> {busy ? 'Uploading…' : 'Upload label'}</button>
          {message && <p className={`text-xs ${message.ok ? 'text-green-700' : 'text-red-700'}`} role="status">{message.text}</p>}
        </form>
      )}
    </section>
  );
}
