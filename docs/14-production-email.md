# 14 — Production e-mail and bounces

> Purpose: what has to be set up before Debtoria sends real e-mail to debtors, and how a bounce
> reaches the case card (E02). Code: `lib/providers/smtp-email.ts`, `app/api/email/bounce/route.ts`,
> `recordEmailBounce` in `lib/services/dispatch.ts`.

## 1. Configuration (env only)

| Variable | Value | Notes |
|---|---|---|
| `PROVIDER_EMAIL` | `smtp` | Default `outbox` writes to the DB outbox (`/admin/outbox`) and sends nothing. |
| `SMTP_URL` | e.g. `smtps://resend:<API key>@smtp.resend.com:465` | Any SMTP server works; Resend is the reference. |
| `EMAIL_FROM` | e.g. `Debtoria <upominky@debtoria.com>` | Must be on a domain verified below. |
| `EMAIL_WEBHOOK_SECRET` | the provider's webhook signing secret (`whsec_…`) | Unset → `/api/email/bounce` answers 503 and records nothing. |

The app refuses to start with `PROVIDER_EMAIL=smtp` and no `SMTP_URL` / `EMAIL_FROM`. Values live in
Coolify, never in the repo.

## 2. Sending domain checklist (SPF / DKIM / DMARC)

Do this for the domain in `EMAIL_FROM` before the first real send:

- [ ] Add the domain in the provider (Resend: Domains → Add domain), region EU if offered.
- [ ] **SPF**: publish the TXT record the provider shows (Resend: on the `send.` subdomain used as the
      bounce/Return-Path domain, `v=spf1 include:amazonses.com ~all`). Only one SPF record per name:
      merge with an existing one instead of adding a second.
- [ ] **DKIM**: publish the provider's DKIM TXT/CNAME record(s) (Resend: `resend._domainkey`).
- [ ] **MX for bounces**: publish the provider's MX record on the Return-Path subdomain (Resend: `send.`),
      so bounces return to the provider and come back to us as webhook events.
- [ ] **DMARC**: `_dmarc` TXT, start with `v=DMARC1; p=none; rua=mailto:<postmaster mailbox>`; move to
      `p=quarantine` once reports show only aligned mail.
- [ ] Wait until the provider shows the domain as verified (all records green).
- [ ] Check with a real mailbox: send one test reminder (below) and confirm in the received headers
      `spf=pass`, `dkim=pass`, `dmarc=pass`.

## 3. Bounce and complaint webhook

- Provider side (Resend: Webhooks → Add endpoint): URL `https://<app host>/api/email/bounce`,
  events `email.bounced` and `email.complained`. Copy the signing secret into `EMAIL_WEBHOOK_SECRET`.
- The route accepts only events signed the Standard Webhooks (Svix) way: headers `svix-id`,
  `svix-timestamp` (at most 5 minutes off) and `svix-signature`; anything else → 401.
- The event's `data.message_id` is the SMTP Message-ID, which the app stored as `Dispatch.providerRef`
  when the provider accepted the mail. A matching EMAIL Dispatch in `ACCEPTED` or `DELIVERED` becomes
  `BOUNCED` with one audit row (`email.bounced`, `metadata.kind` = `bounce` | `complaint`). Repeats,
  unknown Message-IDs and other event types change nothing and answer 200 (so the provider stops retrying).
- **A bounce never counts as delivery**: a `BOUNCED` dispatch is left out of the evidence list, opens no
  debtor link, and shows no § 142a "Nejdříve lze podat" day. The case card shows it as "Nedoručeno".
- A bounce does not move the case stage back; the owner sees "Nedoručeno", fixes the debtor's address
  and sends again.

## 4. Go-live test (Pavel)

1. Set the four variables in Coolify (production app) and redeploy.
2. On a test case with your own address as the debtor e-mail, click "Odeslat upomínku" →
   the Dokumenty tab shows "Přijato".
3. Check the headers in the received mail (section 2, last step).
4. Send one to a non-existent address on a real domain (e.g. `nobody-<date>@<your domain>`) →
   within a few minutes the tab shows "Nedoručeno".
