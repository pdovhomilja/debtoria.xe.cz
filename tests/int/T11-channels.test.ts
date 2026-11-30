import { beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { channelWorld, grantU1, sharedDoc, type ChannelWorld } from "./channel-setup";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/env", async () => ({ env: (await import("./channel-setup")).appEnv }));

const { sendStructured, sendFree, listMessages, readMessage, openAttachment, exportChannels, moderateMessage } = await import("@/lib/services/channels");

let w: ChannelWorld;
let cMessageId: string;
let xAttachmentMessageId: string;

beforeAll(async () => {
  w = await channelWorld(db);
  const { f, channel } = w;
  for (const [who, ch] of [["B", channel.B], ["C", channel.C], ["X", channel.X]] as const) {
    const r = await sendStructured(f[who].user.id, f[who].org.id, ch, { type: "QUESTION", values: { question: "PARTIAL_PAYMENTS" } }, "sandbox");
    if (!r.ok) throw new Error(r.code);
    if (who === "C") cMessageId = r.messageId;
  }
  // A shares a redacted file with agency X after U1; support approves it.
  await grantU1(db, w, f.X.org.id);
  const doc = await sharedDoc(db, w, 1);
  const sent = await sendFree(f.A.user.id, f.A.org.id, channel.X, { body: "Přikládáme výpis.", attachmentDocVersionId: doc.id }, "sandbox");
  if (!sent.ok) throw new Error(sent.code);
  xAttachmentMessageId = sent.messageId;
  expect(await moderateMessage(f.S.user.id, sent.messageId, "APPROVED", "sandbox")).toEqual({ ok: true });
});

describe("T11 separate channels", () => {
  it("gives each pair its own channel: B, C and X each see only their own messages, A sees all three", async () => {
    const { f, channel } = w;
    const b = await listMessages(f.B.user.id, f.B.org.id, channel.B);
    if (!b.ok) throw new Error(b.code);
    expect(b.messages).toHaveLength(1);
    expect(b.messages[0]).toMatchObject({ mine: true, kind: "STRUCTURED", structuredType: "QUESTION" });

    for (const [who, ch] of [["C", channel.C], ["X", channel.X]] as const) {
      expect(await listMessages(f.B.user.id, f.B.org.id, ch)).toEqual({ ok: false, code: "NOT_FOUND" });
      expect(await listMessages(f[who].user.id, f[who].org.id, ch)).toMatchObject({ ok: true });
    }
    for (const ch of Object.values(channel)) {
      const a = await listMessages(f.A.user.id, f.A.org.id, ch);
      expect(a.ok && a.messages.length).toBeGreaterThan(0);
    }
  });

  it("answers 404 when B fetches C's message ID or X's attachment, also through its own firm ID", async () => {
    const { f } = w;
    expect(await readMessage(f.B.user.id, f.B.org.id, cMessageId)).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await openAttachment(f.B.user.id, f.B.org.id, xAttachmentMessageId, "sandbox")).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await openAttachment(f.Z.user.id, f.Z.org.id, xAttachmentMessageId, "sandbox")).toEqual({ ok: false, code: "NOT_FOUND" });
    // Z claiming to act for X is refused by the guard.
    expect(await openAttachment(f.Z.user.id, f.X.org.id, xAttachmentMessageId, "sandbox")).toMatchObject({ ok: false });
    expect(await readMessage(null, f.C.org.id, cMessageId)).toEqual({ ok: false, code: "UNAUTHENTICATED" });

    expect(await readMessage(f.C.user.id, f.C.org.id, cMessageId)).toMatchObject({ ok: true, message: { id: cMessageId } });
    const x = await openAttachment(f.X.user.id, f.X.org.id, xAttachmentMessageId, "sandbox");
    expect(x).toMatchObject({ ok: true, objectKey: `cases/${w.caseId}/v1.pdf` });
    expect(await db.exportLog.count({ where: { orgId: f.X.org.id, kind: "channel.attachment" } })).toBe(1);
  });

  it("puts only B's channel into B's export and B's notifications", async () => {
    const { f, channel } = w;
    // A answers each counterparty; each answer notifies only that counterparty.
    for (const ch of Object.values(channel)) {
      const r = await sendStructured(f.A.user.id, f.A.org.id, ch, { type: "PROPOSE_TERMS", values: { price: 150000, currency: "CZK" } }, "sandbox");
      expect(r.ok).toBe(true);
    }
    const exp = await exportChannels(f.B.user.id, f.B.org.id, "sandbox");
    if (!exp.ok) throw new Error(exp.code);
    expect(exp.channels.map((c) => c.id)).toEqual([channel.B]);
    const text = JSON.stringify(exp);
    expect(text).not.toContain(channel.C);
    expect(text).not.toContain(channel.X);
    expect(text).not.toContain(cMessageId);
    expect(await db.exportLog.count({ where: { orgId: f.B.org.id, kind: "channel.export" } })).toBe(1);

    const bNotes = await db.notification.findMany({ where: { userId: f.B.user.id } });
    expect(bNotes.length).toBeGreaterThan(0);
    for (const n of bNotes) expect(n.payload).toEqual({ link: `/panel/kanal/${channel.B}` });
  });
});
