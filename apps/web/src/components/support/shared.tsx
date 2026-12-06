'use client';

import { useRef, useState } from 'react';
import { gql, useMutation } from '@apollo/client';
import { FileText, Paperclip, X } from 'lucide-react';
import { uploadFileToStorage } from '@/lib/upload';

// Shared pieces of the support pages (customer and admin).

export const TICKET_FIELDS = `
  id number type typeLabel subject status statusLabel priority createdAt updatedAt resolvedAt closedAt canReply canResolve guestKey resolutionCode
  order { number status statusLabel currency totalCents refundedCents events { id type message customerVisible createdAt } }
  messages { id authorType authorName body internal createdAt attachments { name contentType size url } }
`;

export const shortTime = (value: string) => new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export const STATUS_STYLES: Record<string, string> = {
  NEW: 'bg-blue-50 text-blue-800',
  OPEN: 'bg-primary-50 text-primary-800',
  WAITING_CUSTOMER: 'bg-amber-100 text-amber-900',
  WAITING_CARRIER: 'bg-purple-50 text-purple-800',
  WAITING_LAB: 'bg-purple-50 text-purple-800',
  RESOLVED: 'bg-green-50 text-green-800',
  CLOSED: 'bg-gray-100 text-gray-600',
};

const REQUEST_UPLOAD = gql`
  mutation RequestSupportUpload($filename: String!, $contentType: String!) {
    requestUploadUrl(purpose: SUPPORT_ATTACHMENT, filename: $filename, contentType: $contentType) { uploadUrl fileUrl }
  }
`;

const ACCEPT = 'image/jpeg,image/png,image/webp,image/heic,application/pdf';

// Choose up to 5 photos/PDFs; upload() sends them and returns the inputs.
export function useAttachments() {
  const [files, setFiles] = useState<File[]>([]);
  const [requestUpload] = useMutation(REQUEST_UPLOAD);
  async function upload() {
    const result = [];
    for (const file of files) {
      if (file.size > 20 * 1024 * 1024) throw new Error(`${file.name} is larger than 20 MB.`);
      const fileUrl = await uploadFileToStorage(async (filename, contentType) => {
        const { data } = await requestUpload({ variables: { filename, contentType } });
        return data.requestUploadUrl;
      }, file);
      result.push({ fileUrl, name: file.name });
    }
    return result;
  }
  return { files, setFiles, upload };
}

export function AttachmentPicker({ files, setFiles }: { files: File[]; setFiles(files: File[]): void }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className="space-y-2">
      <input
        ref={input}
        type="file"
        accept={ACCEPT}
        multiple
        className="hidden"
        onChange={(event) => {
          setFiles([...files, ...Array.from(event.target.files ?? [])].slice(0, 5));
          event.target.value = '';
        }}
      />
      {files.length > 0 && (
        <ul className="flex flex-wrap gap-2">
          {files.map((file, index) => (
            <li key={index} className="flex items-center gap-1 rounded-full bg-gray-100 px-3 py-1 text-xs text-gray-700">
              {file.name}
              <button type="button" aria-label={`Remove ${file.name}`} onClick={() => setFiles(files.filter((_, i) => i !== index))}><X className="h-3 w-3" /></button>
            </li>
          ))}
        </ul>
      )}
      {files.length < 5 && (
        <button type="button" onClick={() => input.current?.click()} className="inline-flex items-center gap-1 text-sm text-primary-700 hover:underline">
          <Paperclip className="h-4 w-4" /> Attach photos or PDF
        </button>
      )}
    </div>
  );
}

export function MessageList({ messages, staffView = false }: { messages: any[]; staffView?: boolean }) {
  return (
    <ol className="space-y-4">
      {messages.map((message) => {
        if (message.authorType === 'SYSTEM') {
          return (
            <li key={message.id} className="text-center text-xs text-muted">
              {message.body} · {shortTime(message.createdAt)}
            </li>
          );
        }
        const mine = staffView ? message.authorType === 'STAFF' : message.authorType === 'CUSTOMER';
        return (
          <li key={message.id} className={`flex ${mine ? 'justify-end' : 'justify-start'}`}>
            <div
              className={`max-w-[85%] rounded-xl px-4 py-3 text-sm ${
                message.internal ? 'border border-dashed border-amber-300 bg-amber-50' : mine ? 'bg-primary-600 text-white' : 'border border-gray-200 bg-white'
              }`}
            >
              <p className={`mb-1 text-xs ${mine && !message.internal ? 'text-primary-100' : 'text-gray-500'}`}>
                {message.internal && <strong className="text-amber-800">Internal note · </strong>}
                {message.authorName} · {shortTime(message.createdAt)}
              </p>
              <p className="whitespace-pre-wrap break-words">{message.body}</p>
              {message.attachments.length > 0 && (
                <ul className="mt-2 flex flex-wrap gap-2">
                  {message.attachments.map((file: any) => (
                    <li key={file.url}>
                      <a href={file.url} target="_blank" rel="noopener noreferrer" className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs ${mine && !message.internal ? 'bg-primary-700 text-white' : 'bg-gray-100 text-gray-700'}`}>
                        {file.contentType.startsWith('image/') ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img src={file.url} alt={file.name} className="h-16 w-16 rounded object-cover" />
                        ) : (
                          <><FileText className="h-4 w-4" /> {file.name}</>
                        )}
                      </a>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
