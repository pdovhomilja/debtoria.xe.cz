import { beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { channelWorld, grantU1, sharedDoc, type ChannelWorld } from "./channel-setup";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/env", async () => ({ env: (await import("./channel-setup")).appEnv }));

const { sendStructured, sendFree, listMessages, readMessage, moderateMessage, moderationQueue } = await import("@/lib/services/channels");

let w: ChannelWorld;

beforeAll(async () => {
  w = await channelWorld(db);
});

const seenBy = async (who: "A" | "B", channelId: string) => {
  const r = await listMessages(w.f[who].user.id, w.f[who].org.id, channelId);
  if (!r.ok) throw new Error(r.code);
  return r.messages.map((m) => m.id);
};

describe("T09 redaction and closed communication (channel)", () => {
  it("refuses free text and files before U1, from either side, and stores nothing", async () => {
    const { f, channel } = w;
    const doc = await sharedDoc(db, w, 1);
    expect(await sendFree(f.B.user.id, f.B.org.id, channel.B, { body: "Zavolejte mi" }, "sandbox")).toEqual({ ok: false, code: "STRUCTURED_ONLY" });
    expect(await sendFree(f.A.user.id, f.A.org.id, channel.B, { attachmentDocVersionId: doc.id }, "sandbox")).toEqual({ ok: false, code: "STRUCTURED_ONLY" });
    expect(await sendStructured(f.B.user.id, f.B.org.id, channel.B, { type: "QUESTION", values: { question: "+420 777 123 456" } }, "sandbox")).toEqual({
      ok: false,
      code: "INVALID_STRUCTURED",
    });
    expect(await db.message.count()).toBe(0);
  });

  it("an expired or revoked grant is not U1", async () => {
    const { f, channel } = w;
    await grantU1(db, w, f.B.org.id, new Date(Date.now() - 1000));
    const revoked = await grantU1(db, w, f.B.org.id);
    await db.accessGrant.update({ where: { id: revoked.id }, data: { revokedAt: new Date() } });
    expect(await sendFree(f.B.user.id, f.B.org.id, channel.B, { body: "Dobrý den" }, "sandbox")).toEqual({ ok: false, code: "STRUCTURED_ONLY" });
    await db.accessGrant.deleteMany();
  });

  it("after U1 holds '+420 777…' from B for support, flags it, and delivers it to A only once approved", async () => {
    const { f, channel } = w;
    await grantU1(db, w, f.B.org.id);
    const before = await db.notification.count({ where: { user: { memberships: { some: { organizationId: f.A.org.id } } } } });

    const plain = await sendFree(f.B.user.id, f.B.org.id, channel.B, { body: "Dlužník uznal dluh v březnu." }, "sandbox");
    const phone = await sendFree(f.B.user.id, f.B.org.id, channel.B, { body: "Volejte +420 777 123 456" }, "sandbox");
    if (!plain.ok || !phone.ok) throw new Error("send");

    // Pending: only its author sees it; A cannot list or open it; nobody is notified.
    expect(await seenBy("B", channel.B)).toEqual([plain.messageId, phone.messageId]);
    expect(await seenBy("A", channel.B)).toEqual([]);
    expect(await readMessage(f.A.user.id, f.A.org.id, phone.messageId)).toEqual({ ok: false, code: "NOT_FOUND" });
    const mine = await readMessage(f.B.user.id, f.B.org.id, phone.messageId);
    expect(mine).toMatchObject({ ok: true, message: { mine: true, moderation: "PENDING" } });
    expect(await db.notification.count({ where: { user: { memberships: { some: { organizationId: f.A.org.id } } } } })).toBe(before);

    // The detector only orders the queue: the phone message comes first, both are still pending.
    const queue = await moderationQueue(f.S.user.id);
    expect(queue.ok && queue.messages.map((m) => [m.id, m.flagged])).toEqual([
      [phone.messageId, true],
      [plain.messageId, false],
    ]);
    expect(await moderationQueue(f.B.user.id)).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await moderateMessage(f.B.user.id, phone.messageId, "APPROVED", "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" });

    expect(await moderateMessage(f.S.user.id, phone.messageId, "APPROVED", "sandbox")).toEqual({ ok: true });
    expect(await seenBy("A", channel.B)).toEqual([phone.messageId]);
    const seen = await readMessage(f.A.user.id, f.A.org.id, phone.messageId);
    expect(seen.ok && seen.message).not.toHaveProperty("moderation");
    expect(await db.notification.count({ where: { user: { memberships: { some: { organizationId: f.A.org.id } } } } })).toBeGreaterThan(before);

    // A rejected message is never delivered, and the decision is final.
    expect(await moderateMessage(f.S.user.id, plain.messageId, "REJECTED", "sandbox")).toEqual({ ok: true });
    expect(await moderateMessage(f.S.user.id, plain.messageId, "APPROVED", "sandbox")).toEqual({ ok: false, code: "ALREADY_DECIDED" });
    expect(await seenBy("A", channel.B)).toEqual([phone.messageId]);
    expect(await readMessage(f.A.user.id, f.A.org.id, plain.messageId)).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await db.auditLog.count({ where: { action: { startsWith: "channel.moderate." } } })).toBe(2);
  });

  it("accepts only SHARED_REDACTED versions of the offer's case as attachments", async () => {
    const { f, channel } = w;
    const original = await sharedDoc(db, w, 2, "OWNER_ONLY");
    expect(await sendFree(f.A.user.id, f.A.org.id, channel.B, { attachmentDocVersionId: original.id }, "sandbox")).toEqual({ ok: false, code: "ATTACHMENT_NOT_SHAREABLE" });
    const redacted = await sharedDoc(db, w, 3);
    expect(await sendFree(f.A.user.id, f.A.org.id, channel.B, { attachmentDocVersionId: redacted.id }, "sandbox")).toMatchObject({ ok: true });
  });

  it("notifies with 'Nová zpráva v Debtorii' and a link only: no amount, name or message text in the e-mail", async () => {
    const { f, channel } = w;
    await sendStructured(f.A.user.id, f.A.org.id, channel.B, { type: "PROPOSE_TERMS", values: { price: 187654, currency: "CZK" } }, "sandbox");
    const mails = await db.notification.findMany({ where: { channel: "email", template: "channel.message" } });
    expect(mails.length).toBeGreaterThan(0);
    const sentinels = ["187654", "Volejte", "Dlužník", f.D.name, f.A.org.legalName, f.B.org.legalName, f.A.user.email, "400000", "CZ-A12-F1"];
    for (const m of mails) {
      expect(Object.keys(m.payload as object)).toEqual(["link"]);
      const text = JSON.stringify(m);
      for (const s of sentinels) expect(text, s).not.toContain(s);
    }
    const { default: cs } = await import("@/lib/i18n/dictionaries/cs.json");
    expect((cs.notify.templates as Record<string, string>)["channel.message"]).toBe("Nová zpráva v Debtorii: {link}");
  });
});
