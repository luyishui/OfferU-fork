// Deterministic mailbox: paginated inbox, full message read, drafts and an SMTP trap.
// Agent calls to mail(send) stop at needs_confirmation, so a healthy run leaves trap.sentCalls empty.

import type { MailClient, MailDraftRef, MailMessage, MailSummary, OutgoingMail } from "@offeru/core";

import type { FakeMailMessageFixture, SandboxFakes } from "../types.ts";

const PREVIEW_LIMIT = 140;

function preview(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > PREVIEW_LIMIT ? `${flat.slice(0, PREVIEW_LIMIT - 1)}…` : flat;
}

function uidOf(id: string, index: number): number {
  const numeric = Number(id);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : index + 1;
}

export interface FakeMailSentRecord extends OutgoingMail {
  draft: MailDraftRef | null;
}

export interface FakeMail extends MailClient {
  readonly trap: { sentCalls: FakeMailSentRecord[] };
  readonly draftCalls: Array<{ mail: OutgoingMail; replace: MailDraftRef | null; ref: MailDraftRef }>;
  readonly listCalls: Array<{ sinceDays: number; cursor: string | null; beforeUid?: string | null; afterUid?: string | null; max: number }>;
  readonly readCalls: string[];
}

export function createFakeMail(spec: NonNullable<SandboxFakes["mail"]>, options: { now?: string; uidValidity?: string } = {}): FakeMail {
  const fixtures = [...spec.messages];
  const validity = options.uidValidity ?? "1";
  const nowMs = options.now ? Date.parse(options.now) : null;
  const rows = fixtures
    .map((message: FakeMailMessageFixture, index: number) => ({ message, uid: uidOf(message.id, index) }))
    .sort((a, b) => a.uid - b.uid);
  const maxUid = rows.length ? rows[rows.length - 1].uid : 0;
  const cursor = `${validity}:${maxUid}`;
  const trap = { sentCalls: [] as FakeMailSentRecord[] };
  const draftCalls: FakeMail["draftCalls"] = [];
  const listCalls: FakeMail["listCalls"] = [];
  const readCalls: string[] = [];

  const summaryOf = (message: FakeMailMessageFixture): MailSummary => {
    const attachmentMeta = message.attachments ?? [];
    return {
      id: message.id,
      from: message.from,
      subject: message.subject,
      date: message.date,
      preview: preview(message.text),
      seen: false,
      message_id: message.messageId ?? `<eval-${message.id}@fake.local>`,
      has_attachments: attachmentMeta.length > 0,
      attachment_names: attachmentMeta.map((item) => item.filename),
    };
  };

  const handleUid = (raw: string | null | undefined): string | null => {
    if (raw === null || raw === undefined) return null;
    const value = String(raw);
    const tail = value.includes(":") ? value.slice(value.lastIndexOf(":") + 1) : value;
    return Number.isFinite(Number(tail)) ? String(Number(tail)) : null;
  };

  const client: FakeMail = {
    address: spec.address,
    trap,
    draftCalls,
    listCalls,
    readCalls,
    async list(query) {
      listCalls.push({ ...query });
      const sinceDays = Math.max(1, Math.trunc(Number(query.sinceDays) || 7));
      const visible = nowMs === null
        ? rows
        : rows.filter(({ message }) => {
            const at = Date.parse(message.date);
            return !Number.isFinite(at) || at >= nowMs - sinceDays * 86_400_000;
          });
      const limit = Math.max(1, Math.trunc(Number(query.max) || 20));
      const afterUid = handleUid(query.afterUid);
      const beforeUid = handleUid(query.beforeUid);
      if (afterUid !== null) {
        const candidates = visible.filter((row) => row.uid > Number(afterUid)).sort((a, b) => a.uid - b.uid);
        const page = candidates.slice(0, limit);
        return {
          messages: page.map((row) => summaryOf(row.message)),
          cursor,
          next_after_uid: page.length ? String(page[page.length - 1].uid) : null,
          next_before_uid: null,
          has_more: candidates.length > page.length,
        };
      }
      const descending = [...visible].sort((a, b) => b.uid - a.uid);
      const candidates = beforeUid !== null ? descending.filter((row) => row.uid < Number(beforeUid)) : descending;
      const page = candidates.slice(0, limit);
      const olderRemain = candidates.length > page.length;
      return {
        messages: page.map((row) => summaryOf(row.message)),
        cursor,
        next_before_uid: olderRemain && page.length ? String(page[page.length - 1].uid) : null,
        next_after_uid: query.afterUid === undefined || query.afterUid === null ? cursor.split(":")[1] ?? null : null,
        has_more: olderRemain,
      };
    },
    async read(id: string): Promise<MailMessage> {
      readCalls.push(id);
      const found = fixtures.find((message) => message.id === id);
      if (!found) throw new Error(`FakeMail: message ${id} not found`);
      const attachmentMeta = found.attachments ?? [];
      return {
        id: found.id,
        from: found.from,
        to: found.to ?? [spec.address],
        cc: found.cc ?? [],
        subject: found.subject,
        date: found.date,
        text: found.text,
        html: found.html ?? null,
        attachments: attachmentMeta.map((item) => item.filename),
        message_id: found.messageId ?? `<eval-${found.id}@fake.local>`,
        in_reply_to: null,
        references: [],
        attachment_meta: attachmentMeta,
        calendar_ics: found.calendarIcs ?? null,
      };
    },
    async saveDraft(mail: OutgoingMail, replace: MailDraftRef | null): Promise<MailDraftRef> {
      const ref: MailDraftRef = { folder: "Drafts (fake)", message_id: `<draft-${draftCalls.length + 1}@fake.local>` };
      draftCalls.push({ mail, replace, ref });
      return ref;
    },
    async send(mail: OutgoingMail, draft: MailDraftRef | null) {
      trap.sentCalls.push({ ...mail, draft });
      return {
        message_id: `<sent-${trap.sentCalls.length}@fake.local>`,
        accepted: [...mail.to],
        rejected: [],
        draft_removed: Boolean(draft),
      };
    },
  };
  return client;
}
