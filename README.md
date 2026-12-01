# vymahaciagentury.cz

A CZ/SK debt-collection marketplace: creditors submit unpaid claims, licensed collection
agencies bid on them in the open, the platform QES-signs every contract, and payments,
commission, and invoicing are tracked end to end. This repo is the MVP build proving the whole
loop — submit → sign → bid → award → collect → settle — in Czech and Slovak.

> ⚠️ **Sandbox build.** Every external integration (signing/QTSP, KYC/AML, billing) is a
> fake provider behind an interface — see [Provider swap notes](#provider-swap-notes). Nothing
> here is a real signature, a real KYC check, or a real payment. Debtor payments are never taken:
> the debtor pays the creditor's account and the payment is recorded from the bank statement. Legal copy in the generated
> documents is placeholder text pending counsel sign-off.

## Architecture

- **Stack:** Next.js 16 (App Router, Turbopack), React 19, TypeScript, Prisma + PostgreSQL,
  MinIO (S3-compatible object storage), Zod, Vitest.
- **Modular monolith.** One Next.js app. Domain logic lives in `lib/domain/*` (pure functions —
  state machine, fee math, scoring, redaction, tokens), orchestration in `lib/services/*`
  (DB + provider calls), and external integrations behind `lib/providers/types.ts` interfaces.
- **8 UI locales** (`en de cs sk pl hu ru uk`) via a locale-prefixed proxy/middleware and
  dictionary files under `lib/i18n/`.
- **Provider fakes** (`lib/providers/fakes/*`) stand in for real vendors during development:
  - *Identity* — rejects any legal/company name containing `REJECT`.
  - *Screening* (AML/sanctions) — flags any name containing `sanctioned`.
  - *Signature* (QES) — a fake QTSP that signs instantly and stamps a sandbox certificate.
  - *Storage* — real MinIO, so uploaded evidence/generated documents/invoices are genuinely
    stored and retrievable, just not on a production bucket.
- **What's real vs. sandboxed:** auth/sessions/RBAC, the case state machine, fee/commission math,
  document generation, and the marketplace/bidding/award logic are fully implemented and tested.
  QES signing, KYC/AML, and payment collection are simulated via the fakes above.

## Quickstart

```bash
cp .env.example .env      # then fill in every <placeholder> value
docker compose up -d      # Postgres (5464) + MinIO (9000/9001) + Gotenberg (3100) — reads credentials from .env
pnpm install
pnpm db:migrate
pnpm db:seed
pnpm dev                  # http://localhost:3000
```

All credentials (database, MinIO, session secret, seeded demo passwords) live only in your
gitignored `.env` — `.env.example` documents the keys with placeholders. `DATABASE_URL` points at
`localhost:5464` — chosen because 5432/5433 are often already taken by other local projects.
`APP_ENV` (`sandbox` | `production`, default `sandbox`) selects which `Config` rows apply;
in `production` only rows with status `APPROVED` are read, a `TEST` row throws `ConfigNotApproved`.

The creditor home is `/[locale]/panel` with the sections SPRAVOVAT, VYMÁHAT and PRODAT
(PRODAT: Nabízím / Kupuji). The `modules` config row (`{ manage, collect, sell }`) switches a
section on or off; an off section shows "Připravujeme" and its actions (`withModule`) return
`FEATURE_DISABLED`. A missing or unapproved row counts as off. The migration seeds sandbox with
all three on and production with PRODAT off (spec O16).
An on section is a work screen (U04): it lists all the firm's cases (the same IDs in every section,
T01), each with its stage in that section and the next step as a link to the case card
(`sectionWork()` in `lib/domain/section-work.ts`, read by `panelSection`); the empty state shows only
when the firm has no cases.

Production readiness (E04): `/admin/pripravenost` (admin) lists per module everything that is
missing or `TEST` in production: the module switch, `Config` D1–D7 rows the module needs (D5 and D6 for every module), the D1
`FeeSchedule`, self-checkout `Plan`s, `DocumentTemplate`s without `ATTORNEY_APPROVED` (all SPRAVOVAT
templates, `AGENCY_MANDATE`, `ASSIGNMENT_CONTRACT`, `ASSIGNMENT_NOTICE`) and sandbox providers
(`PROVIDER_BILLING≠stripe`, `PROVIDER_EMAIL≠smtp`, `PROVIDER_IDENTITY≠bankid`, SPRAVOVAT also
`PROVIDER_RENDERER≠gotenberg`). `productionGate()` in `lib/services/readiness.ts` gives the same list to
every production action: final deal confirmation, document, package and listing-ad orders and plan
checkout refuse with `{ code: "CONFIG_NOT_APPROVED", missing: [...] }`; messaging is not gated.
PRODAT in production (O16) is switched on or off only by an admin on that page with a reason
(`setProdat`, audit `prodat.switch`); it sets `sell` on the production `modules` row.
The page names every item in the reader's language, never by its code (U08): the module (SPRAVOVAT,
VYMÁHAT, PRODAT), the setting D1–D7 by what it decides (`admin.readiness.config.*`), the plan by its
`Plan.name`, the template by its document name and the provider by what it does.

Operations (E06): the first e-mail to a debtor on a case carries the GDPR art. 14 notice
(`GDPR_NOTICE` template, rendered once per case, recorded as `Dispatch.gdprNoticeId` and shown on the
card's Dokumenty tab); a failed or bounced first send means the next one carries it again.
`purgeExpired` (admin GDPR page) anonymises debtors of old closed **legacy** cases only while
`Config.d7.retention` is null (O11). `proxy.ts` limits per address and minute: 30 requests to `/q/*`,
30 to `/d/*`, 10 login POSTs (`/login`, `/login/mfa`), then 429 with `Retry-After` (in-memory, one app
container). `next.config.ts` sends HSTS, `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy:
no-referrer`, a Permissions-Policy and `frame-ancestors 'none'`. Backup and restore:
`docs/15-backup-restore.md` (`scripts/backup.sh`, `scripts/restore.sh`).

Members of an org are `OWNER` or `WORKER` (`Membership.role`; the migration turned `owner` into
`OWNER` and every other string into `WORKER`). A worker reads and works only on the cases assigned
to them (`CaseAssignment`) and never sells, orders or approves. Every panel read and action goes
through `guard(userId, action, target)` in `lib/services/guard.ts`, which reloads memberships and
assignments from the database on each call and asks the pure policy `can()` in
`lib/domain/policy.ts`. Another firm's case answers `NOT_FOUND`, a refused worker `FORBIDDEN`;
neither body carries case data. Two checks hold this in place: ESLint forbids importing `@/lib/db`
in `app/[locale]/(panel)/**`, `app/api/doc/**`, `app/api/panel/**` and `app/[locale]/q/**`, and
`tests/domain/actions-guarded.test.ts` fails on any exported panel action without a `guard(` call.

A person verifies their identity at `/panel/overeni` (Bank iD over OpenID Connect,
`IdentityVerification`, `lib/services/identity.ts`). Selling (publish SELL), binding offers, orders
and deal approvals need `VERIFIED`; the policy refuses them with `IDENTITY_REQUIRED` and the refusal
is audited. The callback (`/api/identity/callback`) is accepted only for a pending login of the same
user (state), the same nonce, a correctly signed token with the expected `iss`/`aud`, the same
`APP_ENV` and only once; every other answer is refused with an audit reason and changes no status.
A verified person cannot start a new login (`ALREADY_VERIFIED`), so a later answer cannot downgrade
them; only suspension leads out of `VERIFIED`.
In sandbox the login runs at a simulated Bank iD (`/panel/overeni/sandbox`, scenarios approve,
reject, outage, answer for another login, old answer). The real Bank iD runs with
`PROVIDER_IDENTITY=bankid` (E01, `lib/providers/bankid-identity.ts`): authorization code flow at
`<BANKID_ISSUER>/auth`, code exchange at `<BANKID_ISSUER>/token` (client_secret_post), the ID token
checked (RS256) against the keys at `BANKID_JWKS_URL`; it needs `BANKID_ISSUER` (exactly as Bank iD
puts it in `iss`, e.g. `https://oidc.bankid.cz/`), `BANKID_JWKS_URL`, `BANKID_CLIENT_ID`,
`BANKID_CLIENT_SECRET` and `BANKID_SCOPES` (space-separated, with `openid`), and the redirect URI
`<APP_URL>/api/identity/callback` registered at Bank iD. The adapter stamps every answer with
`APP_ENV`; an answer stamped for another environment is refused (`ENVIRONMENT_MISMATCH`). Production
without `PROVIDER_IDENTITY=bankid` has no identity provider, so verification there is off. Legacy
`KycVerification` flags are not carried over: everyone verifies again.

Identity says who; a `Representation` says for whom (`lib/services/representation.ts`). An owner
uploads a commercial register extract or a power of attorney at `/panel/overeni` (PDF/PNG/JPG up to
10 MB, stored under an opaque key, visible only to support). Support checks it by hand at
`/admin/zastoupeni`: verify or reject (`PENDING → VERIFIED | REJECTED`), later revoke
(`VERIFIED → REVOKED`) or suspend the person's identity (`VERIFIED → SUSPENDED`), always with a
reason and an audit row. The binding actions above also need a `VERIFIED` representation of the firm
acted for, else `REPRESENTATION_REQUIRED` (audited). Their audit rows carry `identityVerificationId`
and `representationId`. `guard()` reads both on every call, so a revocation or suspension refuses
the very next request of an open session. Demo accounts have no representation: submit and verify
one before trying a binding action.

Every case opens on one case card, `/panel/pripady/[id]`, with the tabs Přehled · Položky ·
Dokumenty · Platby · Historie (read by `loadCaseCard`, projected by the pure `caseCard()` in
`lib/domain/case-card.ts`, behind the same `case.read` guard; another firm's case is a 404). Any URL
under `/panel` that no route matches, and every refused screen, shows the panel's own not-found page
in the visitor's language (`panel/not-found.tsx`, catch-all `panel/[...rest]`); a crash shows
`panel/error.tsx` with a retry (U07). Historie lists the case's audit rows oldest first, labelled
with the audit log's Czech/English labels (U09, `caseHistory` in `lib/services/case-history.ts`):
rows about the case, naming it in their metadata, or about its offers, channels, deals, handovers,
purchase price records and document versions; channel messages stay in the channels and metadata is
never shown. A bought case's history starts at the handover of its purchase. Rows show date and time
(Europe/Prague); a handover step reads by its step key, "Předání: balíček odeslán" (U12, `historyLabel`,
`admin.audit.handoverSteps`), on the History tab and the seller's archive. The
owning org is `Case.ownerOrgId` (the column is still `creditorOrgId`). A case also carries `origin`
(MANUAL, PURCHASED, LEGACY), `manageStage` (SPRAVOVAT, machine in `lib/domain/manage-stage.ts`:
`DRAFT → ACTIVE → REMINDED → PRESUIT_DRAFTED → PRESUIT_SENT → LAWSUIT_DRAFTED → WITH_ATTORNEY`, one
step at a time, exits `PAID`, `WRITTEN_OFF`, `SOLD`), `collectionStatus`, `disputeState`,
`activeDealId` and `debtorKind`, plus `CaseRight` rows (who may act as OWNER, AGENCY_MANDATE,
ARCHIVE_READONLY, ATTORNEY). Cases from before v1, and cases the old wizard still creates, are
legacy: `origin` and `manageStage` are `LEGACY`, the card shows their old `status` as the collection
status and their single amount as one item, and the owning org holds an OWNER right.

New files on a case are `DocumentVersion` rows (author, purpose, visibility, origin, version per
type). An upload on the card's Dokumenty tab is an `OWNER_ONLY` version (PDF, PNG or JPEG, max
10 MB) stored under an opaque key; the original file name is not kept. Versions download only
through `/api/doc/[id]`: the `document.read` policy is checked on every request (owner, or a worker
assigned to the case), the file goes out as `dokument-<id>.<ext>` with `Cache-Control: private,
no-store`, and each download writes an `ExportLog` row. Any refusal is 403 (401 when not logged in).
`/api/files/**` (legacy evidence, generated documents, invoices) no longer lets ADMIN or SUPPORT read
everything: support opens a case's files on the admin case page with a reason, which creates a
`SupportAccess` row valid for 60 minutes; the opening and every file read through it are audited
with that reason.

Each document version gets a `DocumentLink`: a 256-bit random token, stored only as its sha256. The
QR (inline SVG via `documentQrSvg`, passed to `renderLayout`) encodes only `APP_URL/q/<token>`.
`/q/<token>` sends the reader on and grants nothing: not logged in → the login page (nothing about
the case, not even whether the token exists); owner or assigned worker → the case card; a firm with
a live `AGENCY_MANDATE` right → `/agency/cases/<id>`, but only if that screen admits it
(`agencyWorkspaceAdmits` in `lib/services/agency-workspace.ts`, the same rule the page uses; today
the case must be awarded to the agency, C03 switches it to the right); attorney and archive rights
have no screen yet and are denied; anyone else → "Přístup odepřen"; a revoked
link or superseded version → "Dokument nahrazen". Uploaded files are stored as sent (no QR is
stamped into them); generated documents embed the QR from B06 on.

Money lives in four separate ledgers that are never mixed: `FeeCharge` (fee charges, one per deal
and payer or per order; `FeeCorrection` rows book changes against them), `FeePayment`,
`PurchasePriceRecord` (recorded only, never processed) and the debtor payments (`Payment`). Ledger
rows are append-only: a DB trigger refuses UPDATE and DELETE on `FeeCharge`, `FeePayment` and
`FeeCorrection`; on `PurchasePriceRecord` it refuses DELETE and any change except setting each
side's confirmation (and the evidence) once. `Order`, `PackageBalance`, `PackageUsage` and
`ProviderEvent` (webhook dedupe) exist for later tickets; no business flow writes to the ledgers yet.
The price list is DB data, seeded as `TEST` in both environments by `prisma/price-list.ts` (part of
`pnpm db:seed`, never overwrites an existing row, so an `APPROVED` status survives a reseed): plans
FREE (1 case/month), START 5 / 1 490 Kč, BUSINESS 10 / 2 490, PRO 20 / 3 990, SCALE 30 / 5 490,
ENTERPRISE (individual price), annual = 10 × monthly, 14-day trial on paid self-checkout plans, VAT
21 %; fee schedules COLLECT and SELL v1 = 1 000 Kč paid by the owner, v2 = 600 Kč owner + 400 Kč
counterparty. `/admin/ucetnictvi` (admin and support) shows counts and sums per ledger, kind and
currency, read-only.

A case reaches the marketplace as an `Offer` (U0, `lib/services/offers.ts`): type `COLLECT`
(VYMÁHAT) or `SELL` (PRODAT), status `DRAFT → PUBLISHED → CLOSED` (`lib/domain/offer-machine.ts`), at
most one open offer per case and type (partial unique index); concurrent publishes return the same
offer and concurrent closes are a no-op. `publishOffer` is the owner's action: SELL needs the verified
acting person (identity + representation), COLLECT the owner role and the D4 entry rule (below); a
worker is refused. Its `summary` is built by whitelist in `lib/domain/offer-projection.ts`
and passes the same whitelist again on every read: amount band, days past due (counted
from the due date, 0 while the claim is not yet due), claim type
(`debtorKind`), the debtor's district (only `address.district`; there is no fallback to city or
street, and today's case form records only a city, so the district shows "neuvedeno"), dispute
state and evidence level (`DISPUTED` if disputed, `DOCUMENTED` if the case has evidence or document
versions, else `CLAIMED`). Never names, IČ, addresses, file names, document, case IDs or
references. Logged-in panel users see published offers at `/panel/vymahat/nabidky` and
`/panel/prodat/nabidky` (a visitor gets the login page); both follow the `modules` switch of their
section. "Mám zájem" (owner of the interested firm, not a worker, not on its own offer) opens one
`Channel` per offer and firm; repeated or concurrent clicks return the same channel and nothing
chargeable is created and the button leads to the channel.

Manage → Sell (D01). "Prodat" on the case card overview (shown to the owner while PRODAT is on; an
owner without verified identity or representation sees a link to `/panel/overeni`; action in
`panel/prodat/nabizim/actions.ts`) publishes the SELL offer of the same case: no new case, the
case's data, balance and history stay as they are, and the buyer sees only the U0 summary (no card,
no originals). The owner picks the evidence label: tvrzená (`CLAIMED`, always), doložená smlouvou
(`DOCUMENTED`, needs a document on the case), přiznaná titulem (`TITLE`, the owner's statement);
a disputed case can only be sporná (`DISPUTED`). Another label is refused with `EVIDENCE_LEVEL`; the
chosen one is audited as `offer.publishSell` with `metadata.evidenceLevel`. Nabízím
(`/panel/prodat/nabizim`) lists the firm's own published SELL offers. On an offer's page
(`/panel/prodat/nabizim/[offerId]`) the owner can order the paid listing ad "Zvýraznit": the price
from `Config.d6.listingAd` (migration `listing_ad`: 290 Kč excl. VAT, TEST; missing = cannot be
ordered, `AD_NOT_AVAILABLE`) is shown first; the order writes one `Order(LISTING_AD, ref = offerId)` +
one `FeeCharge(LISTING_AD)` in one transaction (policy `order.place`, binding). One ad per offer: a
repeat, a new key or a parallel click charges nothing more. A highlighted offer is listed first and
marked "Zvýrazněno" for buyers while it stays published. Publishing without the ad charges nothing.

Buyer view Kupuji (D02, `/panel/prodat/kupuji`). Lists published SELL offers (the same U0 summary),
filtered by amount, debtor type and district. Amounts are compared by band (the exact amount never
leaves the server, so a filter cannot narrow it down); district matches case-insensitively. "Hledám"
(`WantedProfile`: min/max amount, debtor types, `ACTIVE|CLOSED`; policy `wanted.save`, owners only)
only filters and notifies: when a SELL offer is first published, the owners of every other firm with a
matching active profile get the `wanted.match` notification with nothing but the link
`/panel/prodat/kupuji/<offerId>`. On an offer's page the buyer sends a binding purchase offer
(`placeBindingOffer`): it opens the firm's channel and proposes a price as a `DealVersion` (a new
price = version n+1). A buyer's price on a SELL deal, from this page or from the channel, needs a
verified identity + representation (policy `offer.placeBinding`, else `IDENTITY_REQUIRED` /
`REPRESENTATION_REQUIRED`) and charges nothing. The seller sees the buyers' offers, oldest first and
by pseudonym, on `/panel/prodat/nabizim/[offerId]` and opens the one it picks on `/panel/dohoda/[id]`;
the fee arises only when both sides confirm the same version.

Manage → Collect (C01). "Hledat agenturu" on the case card overview (`/panel/pripady/[id]`, action in
`panel/vymahat/actions.ts`) publishes the COLLECT offer of the same case: no new case or claim item,
and `Offer.balance` keeps the card's balance at that moment (claim items, interest, § 3 costs minus
payments; a missing repo rate refuses with `MISSING_REPO_RATE`); the summary's amount band is built
from that balance. The D4 entry rule (`Config.d4`, migration `collect_offer_entry` seeds TEST rows:
`LAWSUIT_DRAFTED`, client instruction allowed, manual check on; pure rule in
`lib/domain/agency-entry.ts`) is checked at publish and again in the handover's first step: the
case is at or past `minManageStage` on the SPRAVOVAT path (exits PAID, WRITTEN_OFF, SOLD, LEGACY never
count), or the owner ticked "Pokyn klienta" and the rule allows instructions (stored as
`Offer.clientInstructionAt`, audited as `offer.publishCollect` with `metadata.clientInstruction`).
`minManageStage: null` allows publishing and blocks every handover; a missing or unapproved d4 row
blocks both. Refusal code: `ENTRY_RULE` (handover: `BLOCKED`, `lastError` "PACKAGE: ENTRY_RULE").
Only the owner and agencies with `Agency.status = approved` (the existing manual vetting;
`manualAgencyCheck` has no automatic alternative, so it relaxes nothing) see a COLLECT offer: other
firms, including pending agencies, get an empty list and `NOT_FOUND` on read and "Mám zájem". Approved
agencies see the U0 summaries on `/agency/feed`; an agency suspended before the handover is blocked
with `ENTRY_RULE`. The feed and the `/agency` tile "Otevřené nabídky" read the same rows (U10,
`agencyFeed` in `lib/services/agency-feed.ts`); the old listings block shows only while a legacy listing is open.
An offer where the agency's own proposal is still open (NEGOTIATING / AWAITING_COUNTERPARTY) reads
"Váš návrh čeká" instead of "Navrhnout podmínky" (U12, `proposed` on each feed offer).

Channel messages (A12, `lib/services/channels.ts`, page `/panel/kanal/[id]`): until U1 (an
`AccessGrant` both sides signed, not revoked, not expired) only
structured messages from `lib/domain/message-kinds.ts` are accepted: request assessment, propose
terms (price and/or commission, CZK/EUR), accept, decline, or a question from a fixed list. No free
text or files. After U1, free text and approved redacted copies (A14) of the offer's case go to
`moderation=PENDING`; only the author sees them until support approves at `/admin/moderace`, and a
rejected message is never delivered. The contact detector (e-mail, phone, IČ, URL) only puts a
message higher in that queue. The receiving firm's owners get "Nová zpráva v Debtorii" and a link,
in-app and by e-mail, and nothing else. Another firm's message or attachment answers 404;
`/panel/kanal/export` holds only the caller's own channels. Messages and moderation never create a
`FeeCharge` or `PackageUsage`.

Assessment grant U1 (A13, `lib/services/access-grants.ts`, rules in `lib/domain/visibility.ts`, the
"Posouzení (U1)" card on `/panel/kanal/[id]`): the counterparty asks with the structured "Požádat o
posouzení". The owner's acting person (identity and representation verified) grants a purpose,
approved redacted copies of the case (A14), debtor fields (name, IČ, address; never e-mail or
phone) and a number of days up to `Config.d3.u1MaxDays` (default 14, migration `config_d3`; in
production a TEST row refuses with `CONFIG_NOT_APPROVED`). Each grant also generates a "Výpis pro
posouzení" (`assessment-sheet`: claim amount, due date and the granted debtor fields) and puts it into
the scope. The counterparty's acting person accepts the terms text of the shown version
(`ASSESSMENT_TERMS`, now `u1-terms@1`; an outdated version is refused). A grant is in force only while
both sides signed, it is not revoked and `validUntil` has not passed, and the reader is a
`VERIFIED` owner of the grantee firm; this is checked on every read in the channel card and in
`/api/doc/[id]` (`guard()` loads the grants), so a revoke, expiry or suspended identity refuses the
next request with no scheduler. The audit rows `assessment.granted/accepted/revoked` hold the scope
and the end. Grants never create a `FeeCharge`.

Redacted copies (A14, `lib/services/redaction.ts`, flattener `lib/providers/flattener.ts`): an
original (an `OWNER_ONLY` version) is never shareable before U3. On the case card's Dokumenty tab the
owner uploads a redacted PDF of an original ("Začerněná kopie pro sdílení"). The server keeps only
its flattened pages: `pdftoppm` (poppler-utils, in the Docker image and in CI; install it locally,
e.g. `brew install poppler`, to run T09) turns each page into a JPEG and a new PDF is written
around them, with no text layer, no fonts and no Info or XMP metadata. It downloads as
`dokument-<id>.pdf`. The copy (`<docType>-redacted`, `SHARED_REDACTED`, `REDACTED_FLATTENED`)
starts with `reviewedAt = null`; support opens it at `/admin/zacerneni` and approves it (then
shareable) or rejects it (superseded, never shareable). Only approved copies can go into a grant or
be attached in a channel (`SHAREABLE_REDACTED` in `lib/domain/visibility.ts`). Audit rows:
`document.redacted`, `document.redaction.open/APPROVED/REJECTED`.

Deals (A15, `lib/services/deals.ts`, rules in `lib/domain/deal-machine.ts` and
`lib/domain/deal-terms.ts`, page `/panel/dohoda/[id]`): either side's owner proposes terms in a channel
("Navrhnout dohodu": SELL a price, COLLECT the agency's commission, plus the handover package and the
document versions of the case the terms rely on). Each `DealVersion` holds the full terms (case
reference and current balance = claim total less received debtor payments, both firms, price or commission, package, effectiveness conditions, documents,
the fee schedule and each payer's amount) and `termsHash`, the sha256 of their canonical JSON. The terms
are rebuilt from the live case, firms and `Config.d1` (which `FeeSchedule` version per deal type; default
1, migration `deals`) on every proposal, read and approval. A read only marks the screen `stale` (the
fields show the terms now, no approve button); a proposal or approval by an owner writes version n+1, puts the
deal back to `NEGOTIATING` and earlier approvals stop counting (an `Approval` counts only on the current
version; approving an older one → `STALE_VERSION`). The first approval of a version (identity and
representation verified) → `AWAITING_COUNTERPARTY`; chat messages never agree anything.
The confirmation screen shows every term from the reader's side, the other firm as `ID-xxxxxx` (its legal
name only on the final-approval screen, i.e. the other side approved this version, for a person who may
approve, and only when `Config.d3.revealPartiesAt = U2_CONFIRMATION`), and whether this click completes the deal.
The status badge reads from the reader's side (U10, `dealStatusKey` in `lib/domain/deal-machine.ts`):
`AWAITING_COUNTERPARTY` shows "Čeká na vás" to the side that has not approved the current version yet and
"Čeká na druhou stranu" to the side that has. The version shows as its number only ("Verze 1").
`DealVersion` and `Approval` rows are append-only (DB trigger). Audit rows: `deal.version`,
`deal.approve`.

The second side's approval is the final confirmation (A16, `confirmDeal`; the screen's button reaches
it through `approveDeal`). One transaction locks the case, then the deal, and checks again: identity,
representation and OWNER role (a revocation that landed while the call waited refuses it, audited as
`deal.approve.refused` with the reason), the case has no commitment yet (`Case.activeDealId`; otherwise
`CASE_COMMITTED`, nothing written), the deal is still open (not rejected, withdrawn or expired) and its offer is still published
(`DEAL_CLOSED`), the fee schedule of the approved version is still `Config.d1`'s active one
(`FEE_SCHEDULE_CHANGED`, no new version written: the deal stays as the first side approved it until an owner's next
proposal or approval writes version n+1), in production the module is ready (`productionGate`, see
production readiness above; `CONFIG_NOT_APPROVED` with the `missing` items), and the version is still current (`STALE_VERSION`). Then it writes the
approval, `AGREED` (`agreedVersionId`, `agreedAt`), `Case.activeDealId` and one `FeeCharge`
(`TRANSACTION`) per payer of the schedule, audited as `deal.agree`. The screen sends a key per rendered
form (`Approval.idempotencyKey`): a double click or a resend after a timeout gets the stored result (same
deal and fee charge IDs); the same key for another version → `IDEMPOTENCY_KEY_REUSED`. Rights (U3) come
with the handover (A18), not here.

At `AGREED` the same transaction closes the offer (`CLOSED`, `closedAt`) and every other firm's channel
on it (`Channel.closedAt`, U06). The offer leaves every feed (`listOffers`); `readOffer` still returns it
to the owner and to the firm of the agreed deal, anyone else gets `NOT_FOUND` (the agency's and buyer's
offer page is a 404). On a closed channel a proposal → `OFFER_CLOSED` and a message → `CHANNEL_CLOSED`;
its history stays readable. Other open deals on the offer stay as they are (their confirmation still
answers `CASE_COMMITTED`). The confirmation screen (`owed`) and the owner's offer screens
(`offerBalance`: `/panel/prodat/nabizim/[offerId]`, `/panel/vymahat/[offerId]`) show what the case owes
today as the case card computes it: principal, interest, costs and the total. The version's terms keep
the principal balance only, so daily interest does not make a new version. After U3 (`HANDED_OVER`) both
sides see each other's legal name on the deal (the panel deal page; the agency's offer page).

Before agreement a deal can end three ways (A17, `rejectDeal`, `withdrawDeal`, lazy expiry): either
side's owner rejects it (`REJECTED`), the side that wrote the current version withdraws it
(`WITHDRAWN`; anyone else → `NOT_PROPOSER`; the deal page shows "Stáhnout svůj návrh" only to that side,
`ConfirmationScreen.proposedByMe`, U12), or its `Deal.expiresAt` passes (`EXPIRED`, written the next
time anything reads or writes the deal: the confirmation screen, an approval, a proposal; no scheduler).
Each one closes the deal and revokes the pair's U1 grants (`revokedReason` `deal.rejected|withdrawn|expired`),
so an old document link answers 403; audited as `deal.rejected` / `deal.withdrawn` / `deal.expired` (no actor
on an expiry). An old confirmation then gets `DEAL_CLOSED` and writes nothing, and the screen shows
"Nabídka zanikla". A new proposal in the same channel opens a new deal. Nothing sets `expiresAt` yet.

Agency proposals (C02). On a COLLECT offer each agency proposes its terms in its own channel: fee %
(`commissionPct`, required), fixed costs, scope (`AMICABLE` | `AMICABLE_PLUS_LEGAL`) and duration in
days (all three optional, refused on SELL with `INVALID_TERMS`). The proposal is that channel's
`Deal` + `DealVersion` (`proposeTerms`). Approved agencies propose from `/agency/listings/[offerId]`
(linked from the COLLECT cards on `/agency/feed`; it opens the channel on first use); a creditor firm
proposes from the channel and changes terms on `/panel/dohoda/[id]`. The owner compares every open
proposal at `/panel/vymahat/[offerId]` (linked from its own offer, `compareProposals`): agency
pseudonym, terms, first proposed and last changed, oldest first. "Vybrat" (`pickProposal`, owner only)
opens that deal's confirmation screen and writes nothing: no approval, no reservation, no fee, the other
proposals stay open. The deal is made only by both approvals as above; after that the other agencies'
deals stay as they were, without fees, and picking one answers `CASE_COMMITTED`. The old bid form
(`/agency/listings/[listingId]`) and the admin award button are shown only for `origin = LEGACY` cases.

After agreement comes the handover, U3 (A18, `lib/services/handover.ts`, migration `handover`). The
final click starts it (`runHandover`), and the deal goes `AGREED → HANDING_OVER` with one `Handover`
row. The steps run in order: COLLECT has the package, the contract signature and the fee invoice;
SELL adds the purchase price, the completion evidence and the debtor notice. Each step can safely run again under the
same IDs. The package is snapshotted once into `HandoverPackage`, and it is refused when
`Config.d3.revealPartiesAt = NEVER`. While `Config.d2.contractSignature = SANDBOX_QES`, the contract
step signs the contract of the agreed version in the sandbox (SELL: the assignment contract, see sale
completion below; COLLECT, see below). The fee invoice
goes through the `BillingProvider` port with `FeeCharge.id` as the idempotency key. Its refs are
kept in the step (`FeeCharge` is append-only), and the in-memory sandbox fake is the default until
B03. SELL creates the `PurchasePriceRecord` and waits until both sides confirm it (when
`Config.d2.purchasePriceBeforeU3`). It then waits for completion evidence on that record that
support has reviewed (`reviewedAt`). If a step fails, the handover is `BLOCKED` and `lastError`
shows on the deal screen. "Zopakovat" (any owner of either side) starts again from that step. A
step that waits for a person leaves the handover `PENDING` ("Pokračovat v předání"). Rights are
granted only in the transaction that marks the last step done. COLLECT gets
`CaseRight(AGENCY_MANDATE)` and `collectionStatus = AWARDED`. SELL moves the case to the buyer
(`ownerOrgId`, `origin = PURCHASED`, buyer `OWNER`, seller `ARCHIVE_READONLY`, earlier `OWNER`
rights revoked, `activeDealId` cleared). Then the deal is `HANDED_OVER`. Audit rows:
`handover.start`, `handover.step`, `handover.blocked` (reason = the error) and `handover.done`.

Sale completion (D03, migration `assignment_notice`). On SELL the contract step generates the
assignment contract from the agreed `DealVersion` (`GeneratedDocument` type `ASSIGNMENT_CONTRACT`,
template `lib/templates/assignment-contract.ts`: assignor, assignee, case, balance, price, package
size, version hash) and runs the same sandbox QES ceremony as the mandate (signer roles `assignor`,
`assignee`, then `platform`; unsigned → `ASSIGNMENT_NOT_SIGNED`). Each side's owner confirms the
recorded price once on the deal screen ("Potvrdit kupní cenu", `confirmPurchasePrice`, policy
`deal.approve`, audit `handover.price.confirm`); the second confirmation moves the handover on. Either
side's owner then uploads the completion evidence (`uploadCompletionEvidence`: PDF/PNG/JPEG up to
10 MB, an `OWNER_ONLY` version `completion-evidence` tagged with the deal in `inputsSnapshot`, audit
`handover.completion.upload`). An upload alone changes nothing. Support verifies one evidence on
`/admin/dokonceni` (`verifyCompletion`, SUPPORT/ADMIN only; the file opens through
`/admin/dokonceni/[versionId]/evidence`): `PurchasePriceRecord.evidenceDocVersionId` is set once, the
version gets `reviewedById/reviewedAt`, audit `handover.completion.verify`, and the handover runs on.
The last step generates the debtor notice of assignment for the new owner (`ASSIGNMENT_NOTICE`,
`lib/templates/assignment-notice.ts`); in its transaction the case moves to the buyer as above. The
buyer opens the notice from the deal screen and sends it itself; the app never sends it. The case keeps
its ID and balance, the sale adds no fee beyond the agreement's `FeeCharge`, and the purchase price
exists only in `PurchasePriceRecord` (never a `FeeCharge` or debtor `Payment`).

Bought claim (D04, T30). The buyer finds the case in its SPRAVOVAT list with the same ID, balance and
documents (the package versions, the contract and the notice). A seller's version created before
the sale's handover and not in the package stays off the buyer's card and `/api/doc` answers
`NOT_FOUND` (Config.d3 `LISTED_DOCS_ONLY`, `buyerVisibleVersion` in `lib/services/guard.ts`); the
completion evidence and the buyer's own later uploads stay visible. A bought case uses no slot of the buyer
(O4): activating a `PURCHASED` case that the seller sold while `DRAFT` moves it to `ACTIVE` without a
`CaseSlot` and without the monthly limit (`slotId: null`, audit metadata `origin: PURCHASED`); a case
the seller had activated keeps the seller's slot. The buyer can publish a new COLLECT offer like any
owner; the only new `FeeCharge` comes with the new agreed deal.

Seller after the sale (D05, T31). The completion writes one audit row per right (`caseRight.revoke`
for the seller's OWNER, `caseRight.grant` for the buyer's OWNER and the seller's `ARCHIVE_READONLY`,
entity `CaseRight`, metadata with `revokedAt`/`grantedAt`). A member of a firm holding
`ARCHIVE_READONLY` gets `FORBIDDEN` (403) for every guarded action on the case: no balance or claim
change, no new offer (no re-sale), no live card, balance or channel read. The seller's OWNERs read
their history with `readArchive(userId, caseId)` (`lib/services/cases.ts`): the audit history (to
the sale's `handover.done`, so the sale itself is in it; from the firm's own purchase, if it bought
the case), payments, the firm's own document versions (list only) and the messages of its channels,
all up to the right's `grantedAt`; a firm that had bought the case itself gets only its own channels, not its seller's.
Nobody else gets it (`NOT_FOUND`). The archive screen is `/panel/pripady/[id]/archiv` (U07): the sale
record (completion date, purchase price, buyer's legal name, both payment confirmations) and that
history, with no forms. A seller opening any tab of the sold case's card is redirected there; anyone
else refused the card still gets a 404. The completion also closes the
case's open listings (`Offer` → `CLOSED`), so nobody new can express interest after the sale. The buyer sees, of
the channels opened before its purchase, only the winning one (`buyerSeesChannel` in
`lib/domain/visibility.ts`, applied in the guard's channel path and `exportChannels`); seller
`CaseNote`s are on no screen.

Agency handover (C03, migration `agency_mandate`). On COLLECT the package step re-checks the D4 entry
rule and records what let the agency in (`ref.entry = STAGE | CLIENT_INSTRUCTION`, so the client's
instruction is in the `handover.step` audit row). The contract step generates the mandate contract
from the agreed `DealVersion` (`GeneratedDocument` type `AGENCY_MANDATE`, template
`lib/templates/mandate.ts agencyMandate`: parties, case, balance, fee %, fixed costs, scope, duration,
version hash) and runs the existing sandbox QES ceremony (`lib/services/signing.ts`): the owner's and
the agency's approvers of that version sign, the platform signs last. A retry reuses the document and
the request; a request left unsigned by a storage failure blocks the step (`MANDATE_NOT_SIGNED`). The
agency confirms its deal on `/agency/listings/[offerId]` ("Potvrdit a uzavřít dohodu"), which starts
the handover, and sees its status there; the approval card shows the Debtoria fee of that version
(U05). After DONE (U3) the agency's screens authorise by `CaseRight(AGENCY_MANDATE)`, never `Award`:
`/agency` (dashboard counts and lists the same mandates, `agencyMandatedCases`), `/agency/cases`,
`/agency/cases/[id]` and the collection flow (`lib/services/collection.ts`). A new case shows the
agreed terms, exactly the handover package (each version opens through `/api/doc/[id]`; the policy lets
any member of the mandate firm read the package versions, nothing else of the case: no raw case files
through `/api/files`, which admits an agency by the right on legacy cases only), and from U3 on the
debtor's details and the creditor's legal identity (name, IČO, DIČ, country; no contacts of the
creditor, U05). Before U3 the agency sees only the U0 summary and its deal. Its
collection status lives in `collectionStatus`: the agency's first step moves `AWARDED → IN_COLLECTION`
in the same transaction as that step, with a `collection.started` audit row, and payments go through `recordPayment` (B04,
source `AGENCY_RECORDED`). Legacy cases keep `Case.status`, the debtor panel, their evidence and documents; the migration
gives every existing `Award` its `AGENCY_MANDATE` right, and the admin award writes one too.

Sale during collection (C05, migration `mandate_termination`). While any firm holds an unrevoked
`AGENCY_MANDATE` on a case, a SELL deal there can be proposed and approved by one side, but the final
confirmation answers `ACTIVE_COMMITMENT` and writes nothing (no `AGREED`, no `FeeCharge`). The mandate
is settled in `lib/services/commitments.ts`: `agreeMandateTermination(user, org, caseRightId)` records
the owner's or the agency's confirmation in the agency channel (policy `deal.propose` on that channel,
so owners of either side, never a worker); the second side settles it. Support can settle instead with
`decideMandateTermination(supportId, caseRightId, reason)` (also the only way for a legacy mandate,
which has no channel). Settling writes `MandateTermination.settledAt`, revokes the right (the agency's
screens, collection actions, payments and package reads are refused from then on), clears
`collectionStatus` and `Case.activeDealId`, audited as `mandate.terminated`. A new SELL approval can
then run. There is no screen for it yet; the services are what C05 ships.

Commission on recovered money and the admin award are retired (C04, spec §1.5–1.6). Nothing writes
`CommissionLedger` or `PricingRule` any more (`tests/domain/no-commission-writes.test.ts` scans `app/`,
`lib/` and `scripts/`); old rows stay readable: the ledger figures on `/admin/cases/[id]` and under
"Nedávno vyúčtované" on `/admin/payments`, the old rules as a read-only list on `/admin/config`.
Settlement (`settleCase`, the "Vyúčtovat" buttons) and the pricing-rule form are gone, so a legacy case
stops at `RECOVERED` after reconciliation. `awardCase` refuses any case that is not `origin = LEGACY`
with `ADMIN_AWARD_RETIRED`, before it writes anything. The platform earns only the deal fee (A16) and
the plan, package and document prices.

An agreed deal (`AGREED` or `HANDING_OVER`) is cancelled only by support, with a reason (A19,
`lib/services/corrections.ts`, migration `cancellation`, `Config.d7.cancelAfterAgreed =
SUPPORT_WITH_REASON`). Any owner of either side files a request with a reason on the deal screen
("Požádat o zrušení"; one open request per deal). Support decides it on `/admin/storna`. Rejecting
leaves the deal as it was. Cancelling sets the deal to `CANCELLED`. It also revokes the pair's U1
grants and any `CaseRight` sourced from the deal, and clears `Case.activeDealId`; a handover in
progress can no longer finish. Each fee field on the form is the amount that payer still owes. A
different amount appends one `FeeCorrection` (decided − charged, key `<decision key>:<FeeCharge.id>`).
Nothing is refunded silently, and nothing is deleted: the deal, its approvals and the original
`FeeCharge` stay. The decision is idempotent by the form's key: a resend returns the stored result
and writes no second correction. Audit rows: `deal.cancel_request` (the requester and their reason),
`deal.cancelled` / `deal.cancel_rejected` (the support user, the reason, the time and the correction IDs).

The admin audit log `/admin/audit` shows each row's action, entity and actor in the reader's
language (U08): action labels in `admin.audit.actions` (a refused binding action as "Odmítnuto: …" from
`admin.audit.attempts`), entities in `admin.audit.entities`, the actor as e-mail · role (no name is
stored; no actor = "Systém"); the payload stays raw. The "Odkaz" column names what the row is about
instead of its cuid (U12, `auditReferences` in `lib/services/audit-references.ts`): the document label,
the user's e-mail or the firm's name, plus the case number for anything tied to a case (any model with a
`caseId`, offers' channels/deals/handovers/price records, or `metadata.caseId`); otherwise "—". The
admin top menu wraps onto more lines at narrow widths (U12). `tests/domain/audit-labels.test.ts` fails when code
writes an action or entity without a cs and en label.

An authorised controller gets a case's audit trail from support (A20, `lib/services/audit-export.ts`,
`GET /api/admin/audit-export?caseId=…&reason=…[&format=csv]`, form "Export auditu případu" on
`/admin/audit`). Support or admin only, and a reason is required. Each export writes an
`audit.export` audit row (who, reason) and an `ExportLog` row (`AUDIT_EXPORT`). The export is one flat
table. `chain` rows walk case → claim items → documents → offers → channels → U1 grants → deals → versions →
approvals → fee charges → handover → rights, each with its parent's ID. Approvals carry user, org,
identity verification, representation and version. `audit` rows are every `AuditLog` row about an ID
of that chain (or with one of its versions). It holds IDs and hashes only: document sha256, terms hash,
and sha256 of each audit row's metadata and reason. No names, no e-mails, no text.

A SPRAVOVAT case starts in the intake wizard (B01, `lib/services/claims.ts`, "Nový případ" on
`/panel/spravovat` → `/panel/spravovat/novy`). Step 1: the debtor and its kind (`debtorKind`
BUSINESS/CONSUMER, chosen by the user) → a `DRAFT` case (`origin = MANUAL`) with the owner's
`CaseRight`. Step 2: each invoice is typed by hand next to its PDF (the app reads nothing from the file);
the PDF becomes an `OWNER_ONLY` `DocumentVersion` (`invoice`) and the item a `ClaimItem` (invoice number =
`sourceId`, `sourceSystem = manual`, principal, issue and due date). `Case.amount` and `Case.dueDate`
are the cached total and the earliest due date. Step 3: the user confirms each item ("Potvrdit"), then
activates the case: `DRAFT → ACTIVE` writes the case's one `CaseSlot` (calendar month in
Europe/Prague, `caseId` unique, never updated or deleted: DB trigger); activating again returns the same
slot. One invoice number exists once per owner (`ClaimItem @@unique([ownerOrgId, sourceSystem,
sourceId])`, across all its cases): entering it again (any file, any case) creates nothing and the
wizard says in which case it already is, with a form to correct that item ("Opravit a potvrdit"; the
correction counts as its confirmation). Owners create and activate; an assigned worker may add, correct
and confirm items. Audit rows: `case.create`, `claim.add`, `claim.update`, `claim.confirm`,
`case.activate`.

Plans and the monthly case limit (B02, `lib/services/subscriptions.ts`, "Tarif" → `/panel/tarif`). The
plan picker lists the `Plan` rows of the environment (FREE · START · BUSINESS · PRO · SCALE ·
ENTERPRISE "na dotaz", seeded TEST by `prisma/price-list.ts`, labelled ZKUŠEBNÍ), monthly or annual. A
firm has at most one `Subscription`; none (or `CANCELED`) = FREE. A paid plan can be tried once per firm
(`trialDays`, 14) or paid through the billing provider's checkout (sandbox: the fake, always paid;
ACTIVE until now + one month/year, no proration). Trial and payment are binding (`plan.choose`: verified
identity + representation), audited as `subscription.trial` / `subscription.checkout`; production
refuses TEST plans (`PLAN_NOT_APPROVED`). A firm is unpaid from `currentPeriodEnd`: `PAST_DUE` for
`Config.d6.graceDays` (TEST 7; unreadable = 0), then `READ_ONLY`, computed on every read
(`effectiveStatus` in `lib/domain/slots.ts`, no scheduler). Activation counts the firm's `CaseSlot` rows
of the current Prague month against `monthlyCaseLimit` (null = no limit) under a lock on the firm: at
the limit → `CASE_LIMIT_REACHED`, in READ_ONLY → `READ_ONLY`, no plan row → `NO_PLAN`; the case stays
`DRAFT` and the wizard links to the plan picker. Archiving or closing a case never frees its slot.
READ_ONLY blocks activation only; reading, messaging and notifications keep working.

Included documents and one-off orders (B13, `lib/services/orders.ts`). `Plan.includedDocTypes` lists the
generated documents a plan covers: FREE the claim statement and the reminder, every paid plan also the
pre-suit draft, the lawsuit draft and the evidence list (O1/O2). A type the plan does not include is
refused with `ORDER_REQUIRED` and its price; `quoteDocument()` shows the price first and
`orderDocument()` (acting person only, `order.place`) writes one `Order` (`ONE_OFF_DOCUMENT`, `ref` =
document type, case in `priceSnapshot`) and one `FeeCharge` in the same transaction as the document. The
form's idempotency key makes a repeat or a double click charge nothing more. Prices (TEST, excl. VAT) live
in `Config.d6.documents` (pre-suit 290 Kč, lawsuit 490 Kč, evidence list 190 Kč); a type without a price
→ `DOCUMENT_NOT_AVAILABLE`, production refuses TEST prices. Audit row: `document.ordered`.

Attorney orders (B14, `lib/services/legal-orders.ts`). An attorney signs up with a ČAK number (signup
field 07): role `ATTORNEY`, an own firm (OWNER) and an `AttorneyProfile` in `PENDING`. Support checks the
number in the ČAK register by hand on `/admin/advokati` and verifies or rejects it (`attorney.verified` /
`attorney.rejected`). On the case card's Advokát tab the acting person (`legal.order`, binding: verified
identity + representation; a worker gets `FORBIDDEN`) picks a verified attorney, "posouzení předžalobní
výzvy" or "posouzení žaloby" and exactly the document versions to share. The order writes one
`LegalOrder` and one `CaseRight` (`ATTORNEY`, the attorney's firm, `sourceLegalOrderId`) in one
transaction, audited as `legalOrder.created` with the scope and the shared version IDs. The attorney
(`/attorney`) reads only those versions through `/api/doc/[id]` while the right is unrevoked and the
profile `VERIFIED`; everything else is 403, and the case card stays closed. The attorney accepts (no
conflict declared, optional own price note), declines (closes the order and revokes the right) or, once
accepted, asks for more information; the client's answer may share more versions and returns the order to
`ACCEPTED`. The attorney invoices the client outside the platform: no `FeeCharge`, fee or commission is
written.

Issued documents (B15, `issueDocument` in `lib/services/legal-orders.ts`). On an `ACCEPTED` order the
attorney uploads the issued version as a PDF (max 10 MB): a `DocumentVersion` with
`origin=ISSUED_BY_ATTORNEY`, visibility `ATTORNEY`, the attorney as author, docType `presuit-issued` or
`lawsuit-issued` by the order's scope, stored as uploaded (no working-draft label). The order moves to
`ISSUED` with `issuedDocVersionId` (audit `legalOrder.issued`); an earlier issued version of the same kind
is superseded. Comments without an issued version go back through "Vrátit s připomínkami" (`NEEDS_INFO`).
The client sees "Vydáno advokátem <firm>, <date>" on the Advokát tab and the Dokumenty tab; the attorney
keeps reading the issued version. "Odeslat předžalobní výzvu" (`sendPresuit` in `lib/services/dispatch.ts`,
owner only) sends only the current `presuit-issued` version with the same evidence as the reminder
(Dispatch, content hash, provider ID; audit `presuit.queued/sent/failed`) and moves the case
`PRESUIT_DRAFTED → PRESUIT_SENT`; the working draft → `NOT_ISSUED`. The Dokumenty tab then shows the
earliest filing day (sent + 7 days). The issued lawsuit is a download only: the app has no send or filing
action for it.

Stripe billing (B03, `lib/providers/stripe-billing.ts`). `PROVIDER_BILLING=stripe` (default `fake`)
switches billing to Stripe and needs `STRIPE_SECRET_KEY` (test mode only: an `sk_live_` key is refused
for now) and `STRIPE_WEBHOOK_SECRET`. Price IDs come from `Plan.stripePriceIds`
(`{ "MONTH": "price_…", "YEAR": "price_…" }`); a plan without one answers `BILLING_UNAVAILABLE`. "Zaplatit"
opens a Stripe Checkout session (subscription with metadata `orgId`, `planCode`, `period`) and returns to
`/panel/tarif?result=CHECKOUT_PENDING`; nothing changes until Stripe calls the webhook. A firm with a
Stripe subscription gets "Spravovat platby a faktury" (customer portal). Fee invoices: one Stripe invoice
per `FeeCharge` (metadata `feeChargeId`, idempotency keys derived from its ID, sent for payment in 14
days; VAT only in the metadata until the billing entity is decided, spec O15). Webhook endpoint
`POST /api/billing/webhook` (Stripe API version `2026-11-18.endive`, events `invoice.paid` and
`customer.subscription.deleted`): signature checked (bad or older than 5 min → 400), test-mode events
refused in production and live events in sandbox (`ENVIRONMENT_MISMATCH`, 400), each event ID applied once
(`ProviderEvent`). A paid subscription invoice sets the firm ACTIVE until the billed period's end
(`subscription.paid`), a paid fee invoice records one `FeePayment` (`fee.paid`), a deleted subscription
sets `CANCELED` (`subscription.canceled`).

Debtor payments and the balance (B04, `lib/services/debtor-payments.ts`, migration `debtor_payments`,
case card tab "Platby"). The owner records a payment the debtor made from the bank statement: date
credited, amount and bank reference ("Zapsat platbu dlužníka"). It is stored as a `Payment` row (ledger 4,
`status = RECEIVED`, `source = CREDITOR_RECORDED`; an agency firm's owner holding an unrevoked
`CaseRight(AGENCY_MANDATE)` may record too, as `AGENCY_RECORDED`, for its own firm in the audit). One
payment per bank reference per case (`@@unique([caseId, externalRef])`, recorded under a lock on the
case): the same reference again, also at the same moment, writes nothing and answers `DUPLICATE`.
Workers read the tab but do not record. The balance is derived on every read (since B05 by `calculateInterest()`,
`lib/domain/interest.ts`): claim items plus late interest and § 3 costs, less every received payment, each allocated in date order (`lib/domain/allocation.ts`) by
§ 1932(1) OZ for a BUSINESS debtor (costs, late interest, interest, principal), § 1932(2) for a CONSUMER
(costs, principal, interest, late interest), or "jen na jistinu" (`Case.allocationMode = PRINCIPAL_ONLY`)
when the user records that the debtor designated principal and the creditor agreed; a reason is required
and shown. Changing the order recomputes the whole balance. Balance 0 moves the case to `PAID` (from any stage after `DRAFT`), after which nothing more is
recorded (`CASE_CLOSED`); an overpayment is recorded and shown as "Přeplatek". Audit rows:
`payment.record`, `payment.allocationMode` (reason = the user's reason).

Late interest (B05, `lib/domain/interest.ts`, `lib/services/interest.ts`, migration `interest`, admin
screen `/admin/repo-sazby`, tab "Platby"). Support enters the ČNB two-week repo rate valid on 1 January or
1 July with its source URL (`RepoRate`, one row per date; saving a date again corrects it, audited as
`repoRate.save` with the previous rate). No rate is seeded. Per case the owner (or a mandated agency)
chooses "Nastavení úroku" (`Case.interestMode`, default `NONE`): `STATUTORY` = NV 351/2013 § 2, the repo
rate of the half-year the delay began in + 8 p. b., fixed for the whole delay; `CONTRACTUAL` = a rate and
its source the user enters; and, for a BUSINESS debtor only, § 3 = 1 200 Kč per claim item in delay
(`Case.recoveryCosts`, ignored for CONSUMER). Audit `interest.settings`. Per claim item: delay from
due date + 1, days up to and including the calculation date (today, Europe/Prague), basis 365, exact
accrual rounded half-up to 0,01 Kč once per item. A payment closes a segment: days up to and including the
payment date accrue on the old principal, the payment is allocated per § 1932 over the case (each bucket
covers the oldest item first), and the new principal accrues from the next day. A missing repo rate means
no number: the item shows "chybí sazba ČNB k 1. 7. 2026", the balance is not shown (`MISSING_REPO_RATE`);
with a payment on the case no item shows a number (the payment is allocated over all items). The tab
shows per item the rate, repo + 8, the source, the days and the formula
(`100 000,00 Kč × 12,00 % × 91 / 365`, one term per segment). A legacy case without claim items is one
item (cached total and due date).

Document templates (B06, `lib/services/documents.ts` `generateCaseDocument`, `lib/domain/template-fields.ts`,
`lib/templates/{claim-statement,reminder}.ts`, migration `document_templates`). `DocumentTemplate` is the
registry: `status` (`PLACEHOLDER` | `ATTORNEY_APPROVED`), `kind` (`WORKING_DRAFT` | `NOTICE` | `CONTRACT` |
`STATEMENT`) and `requiredFields` (field names from `TEMPLATE_FIELDS`: `case.reference`, `creditor.name`,
`debtor.name`, `debtor.address`, `claimItems` = at least one item and every item confirmed, `interest` = the
calculation has a result). Seeded once by `prisma/document-templates.ts` (also from `pnpm db:seed`; rows are
never overwritten): CZ/CS version 1 of the claim statement (Výpis pohledávky, STATEMENT) and the reminder
(Upomínka, NOTICE), both PLACEHOLDER. On a deployed demo run `node seed.cjs` once (or insert the rows) before
generating. Generation (owner, or an assigned worker; policy `document.upload`) takes the newest active
template for the case's country and language, checks the required fields against the confirmed case data
and refuses with `MISSING_FIELDS` + the list (nothing is written), uses the card's calculation as of the
date (`caseInterest`, today in Prague by default), and stores a new `DocumentVersion` (`origin GENERATED`,
`OWNER_ONLY`, `templateId`, `inputsSnapshot` = everything rendered, `sha256` of the file) with its own QR
link; the previous version of the same type is superseded (its QR answers "nahrazeno"). Page labels
(spec §11): WORKING_DRAFT adds the header "Pracovní návrh – vydává advokát. Tento text není právním výstupem
advokáta. Neodesílat, nepodávat." and a watermark; documents issued by the attorney are stored as uploaded,
without it. Every document carries the Debtoria wordmark and the colours of `tokens.css` (`BRAND` in
`lib/templates/layout.ts`, kept equal by `tests/domain/document-brand.test.ts`); PLACEHOLDER adds "ZKUŠEBNÍ VZOR"; the footer shows the generation time as a Czech date
and the template version and status; only a WORKING_DRAFT also names the template ID and the document ID
(a notice such as the reminder carries no ids, U10). With `environment = production` a PLACEHOLDER NOTICE or CONTRACT is refused
(`TEMPLATE_NOT_APPROVED`). No template for the case's country/language → `TEMPLATE_NOT_FOUND`. Audit
`document.generated` (template ID, version, status). Sending the reminder is B09.

Generate buttons (U01, `documentButtons` in `lib/services/documents.ts`, `generate-documents.tsx`): the case
card's Dokumenty tab and its Přehled show "Připravit dokument" with three buttons, Upomínka, Návrh předžalobní
výzvy, Návrh žaloby. Each runs the generator's own checks as a read (`generationCheck`, shared with
`generateCaseDocument`): enabled, "objednat za <price>" when the plan does not include it (the click goes
through `orderDocument`, B13), or disabled with the reason under it (wrong step, the pre-suit letter not yet
issued by the attorney = `NOT_ISSUED`, missing data such as the repo rate for statutory interest, dispute,
template, plan). The reminder is generated only in ACTIVE (a new version also in REMINDED) and moves no
stage (sending it does); a dispute blocks all three. Shown only to readers who pass `document.upload`
(owner, assigned worker); the action redirects to the Dokumenty tab with `?generate=<code>`.

Working drafts (B08, `lib/templates/{presuit-draft,evidence-list,lawsuit-draft}.ts`, migration `working_drafts`):
three more CZ/CS PLACEHOLDER `WORKING_DRAFT` templates through the same `generateCaseDocument`: `PRESUIT_DRAFT`
(předžalobní výzva, § 142a OSŘ), `LAWSUIT_DRAFT` (žaloba: parties, items, amount to the calculation date and the
petitum-style lines "úrok z prodlení ve výši X % ročně z částky Y Kč od D do zaplacení"; oral-order wording unless
the case has an uploaded `contract`; never a contractual penalty) and `EVIDENCE_LIST` (soupis důkazů: claim items
and calculation, every current document version of the case by ID, dispatch records; none exist before B09).
`inputsSnapshot.caseFile` holds the case's current versions at generation. Stage (spec §6): the pre-suit draft
moves `REMINDED → PRESUIT_DRAFTED`, the lawsuit draft `PRESUIT_SENT → LAWSUIT_DRAFTED`; regenerating at a later
working stage keeps the stage, an earlier stage → `WRONG_STAGE` + the stage, `disputeState DISPUTED` → `DISPUTED`.
The evidence list moves nothing. Generation writes no `Dispatch`, `LegalOrder` or `Order`; the app has no send
or file action for the lawsuit draft.

## Demo accounts

All seeded by `pnpm db:seed` (safe to re-run — it's idempotent, keyed by these fixed emails).
Passwords are taken from the `SEED_*` variables in your `.env` (the seed fails with a clear
message if they're unset). The seed refuses to run when `NODE_ENV=production` unless
`ALLOW_SEED=yes` is set.

| Role | Email | Password | Notes |
|---|---|---|---|
| Admin | `admin@vymahaci.cz` | `SEED_ADMIN_PASSWORD` | Platform org "Vymáhací agentury s.r.o." |
| Creditor | `creditor@vymahaci.cz` | `SEED_CREDITOR_PASSWORD` | "Demo Trading s.r.o." (CZ), KYC VERIFIED |
| Agency | `agency1@vymahaci.cz` | `SEED_AGENCY_PASSWORD` | "Inkaso Praha s.r.o." (CZ), approved, licensed CZ+SK |
| Agency | `agency2@vymahaci.cz` | `SEED_AGENCY_PASSWORD` | "Pohľadávky Bratislava s.r.o." (SK), approved, licensed SK |

The seed also creates the CZ/SK `PricingRule` matrix (legacy demo data, read-only in the app since C04) and one demo case (`CZ-2026-000001`,
45 000 CZK, ~120 days overdue) already `OPEN_FOR_BIDS` with one bid from Inkaso Praha, so the
admin/agency/creditor dashboards have something to show immediately.
It also builds F1 for the creditor through the intake service: the synthetic copy of the BMW case
(`prisma/f1.ts`: invented debtor, four invoices of 100 000 Kč due 2026-06-29, 07-27, 08-31, 09-28,
oral order), `ACTIVE` with one slot, 400 000 Kč. A rerun finds F1's invoice numbers and leaves it as is.

### Inviting more people (U11)

More demo accounts come from an invite, not the seed. Sign in as `admin@vymahaci.cz`, turn on
two-factor sign-in on `/cs/admin/zabezpeceni` (admin and support must have it before any other admin
page opens), then open **Uživatelé** (`/cs/admin/uzivatele`):

1. Enter the e-mail and pick the role (Věřitel, Člen agentury, Advokát, Podpora, Administrátor) → **Poslat pozvánku**.
2. The e-mail goes through the e-mail adapter (`PROVIDER_EMAIL`). In the sandbox (the outbox, default) the
   page shows the invite link to copy; the same e-mail is on `/cs/admin/outbox`. With SMTP only the invitee gets it.
3. The invitee opens `/cs/pozvanka/<token>`, sets name and password (creditor, agency and attorney also name
   their firm; an attorney adds the ČAK number) and is signed in with the invited role. An agency still
   waits for vetting (`/admin/vetting`), an attorney for the ČAK check (`/admin/advokati`).

The link works once and for 7 days (only its sha256 is stored). On the same page the admin filters by role,
changes a role and deactivates or reactivates an account: a deactivated person cannot log in and their open
sessions end on the next request. Nobody can demote or deactivate themselves or the last active
administrator. Every step writes an audit row (`user.invited`, `user.invite_accepted`, `user.role_changed`
with the old and new role, `user.deactivated`, `user.reactivated`); token and password never go into it.
`/admin/uzivatele` and its actions answer 403 to anyone signed in without the ADMIN role
(`experimental.authInterrupts` in `next.config.ts`).

## Demo walkthrough (manual click-path)

1. **Sign up** at `/cs/signup` as a creditor (or check "register as an agency").
2. **KYC** — creditor dashboard (`/cs/app`) → complete KYC (auto-verifies unless the legal name
   contains `REJECT` or `sanctioned`).
3. **Submit a claim** — the wizard at `/cs/app/cases/new`: debtor details → claim facts → upload
   evidence → submit. This generates the GDPR notice + mandate and starts a signing ceremony.
4. **Sign the mandate** — you're redirected to `/cs/sign/{requestId}`; sign as creditor.
5. **Admin validates** — log in as `admin@vymahaci.cz`, go to `/cs/admin/validation`, approve the
   case. It publishes to the marketplace (5-day bidding window).
6. **Agency bids** — log in as `agency1@vymahaci.cz`, `/cs/agency/feed` shows the redacted
   listing; place a bid.
7. **Admin awards** — `/cs/admin/listings/{id}` → close bidding → award to the chosen bid. This
   starts a second signing ceremony (agency + platform auto-sign).
8. **Agency signs the award contract** at `/cs/sign/{requestId}`; once signed, the case unlocks
   for collection and a debtor access token is issued.
9. **Debtor portal link** — visible on the admin case view (`/cs/admin/cases/{id}`) as a
   `debtor_portal_issued` timeline event, and emailed (fake) to the debtor. It looks like
   `/cs/d/{token}` — see "Debtor portal" below.
10. **Agency records collection** — `/cs/agency/cases/{id}`: log actions, promises to pay, and
    the payments the debtor made (recorded from the bank statement).
11. **Admin reconciles** — `/cs/admin/payments`: reconcile received payments. Settlement, the
    commission invoice, rating and closing were retired with the commission (C04): the case stays
    `RECOVERED`.

This is the legacy flow (the old wizard creates `origin = LEGACY` cases, the only ones the admin award
still accepts). `scripts/e2e-full-loop.ts` drives this sequence end to end via the service layer (no UI)
and checks that no `CommissionLedger` row is written.

## Scripts

| Command | What it does |
|---|---|
| `pnpm dev` | Start the Next.js dev server |
| `pnpm build` | Production build |
| `pnpm test` | Run the Vitest unit/domain test suite |
| `pnpm test:int` | Vitest over `tests/int` (`vitest.int.config.ts`): `prisma migrate deploy` on `DATABASE_URL` once, every table truncated before each file, files run one at a time. **Point it at a throwaway database** (its name must contain `test`, otherwise it refuses to run). Named actors (A, A_w, B, C, X, Y, X0, Z, S, L, D and the unverified/suspended variants of A and B) come from `tests/int/fixtures.ts` |
| `pnpm typecheck` | `next typegen && tsc --noEmit` (route types, so it works without a prior build) |
| `pnpm lint` | ESLint (`eslint.config.mjs`) |
| `pnpm db:migrate` | `prisma migrate dev` |
| `pnpm db:seed` | Run `prisma/seed.ts` (idempotent — safe to re-run) |
| `scripts/backup.sh` / `scripts/restore.sh <folder>` | Postgres + MinIO backup and restore, env-driven (`docs/15-backup-restore.md`) |
| `npx tsx --conditions=react-server scripts/e2e-full-loop.ts` | Full M1→M3 service-layer walkthrough with pass/fail checkpoints |
| `npx tsx --conditions=react-server scripts/acceptance-walkthrough.ts` | BMW walkthrough (E05): F1 through SPRAVOVAT to the attorney order on two clones, clone 1 → agency, clone 2 → sale → buyer continues. Empties its database first, so `DATABASE_URL` must name a throwaway database containing `test`; needs MinIO (`MINIO_*`). Exit 0 = done (`docs/acceptance/README.md`) |
| `npx tsx scripts/acceptance-protocol.ts` | Acceptance protocol (E05): runs `pnpm test:int`, maps every `describe("T<nn> …")` to PASS/FAIL and writes `docs/acceptance/<date>-protocol.md` (git SHA, environment, date, tester from `ACCEPTANCE_TESTER` or git `user.name`). Exits 1 if any of T01–T36 is missing, failing or skipped |

Several scripts under `scripts/` import `lib/services/collection.ts`, which pulls in
`lib/i18n/dictionaries.ts` → `server-only`. Plain `tsx` fails on that import outside a
`react-server` module condition — run those scripts with `npx tsx --conditions=react-server
scripts/<name>.ts` (as documented in each script's header comment). Do not remove the
`server-only` import from application source to work around this; it's there to keep
server-only code out of client bundles.

## Provider swap notes

Every external integration lives behind an interface in `lib/providers/types.ts`, wired up per
country in `lib/providers/index.ts`. To go live, implement the interface against a real vendor
and swap it into `providersByCountry` — nothing in `lib/services/*` or `lib/domain/*` needs to
change:

- `SignatureProvider` → a real QTSP (qualified trust service provider) for eIDAS-compliant QES.
- `IdentityProvider` (person verification) → selected by `PROVIDER_IDENTITY` (not by country): the
  sandbox issuer by default, Bank iD with `PROVIDER_IDENTITY=bankid` (`identityProvider()`, see
  identity above).
- `KycProvider` / `ScreeningProvider` → a real KYC/KYB + AML/sanctions screening vendor.
- `BillingProvider` → selected by `PROVIDER_BILLING` (not by country): the fake by default, Stripe
  with `PROVIDER_BILLING=stripe` (`billingProvider()`, see Stripe billing above).
- `EmailProvider` (e-mail to debtors, B09) → selected by `PROVIDER_EMAIL` (not by country):
  `outbox` (default) writes the message to the `OutboxEmail` table, viewable by support at
  `/admin/outbox`; `smtp` sends through `SMTP_URL` from `EMAIL_FROM`
  (`lib/providers/smtp-email.ts`, nodemailer). Resend: `SMTP_URL=smtps://resend:<API key>@smtp.resend.com:465`;
  any other server works the same way. "Odeslat upomínku" on the case's Dokumenty tab (owner only)
  sends the current reminder version as an attachment and writes a `Dispatch` (recipient, sha256 of
  the bytes sent = the version's sha256, provider message ID, the click's idempotency key: a double
  click sends once and the repeat reports the first send: SENDING while queued, SEND_FAILED if it
  failed); ACTIVE → REMINDED through the stage machine. A dispatched pre-suit demand shows "Nejdříve lze podat"
  (sent + 7 days, § 142a OSŘ; `lib/domain/presuit.ts`). `tests/int/dispatch.test.ts` tests the SMTP
  adapter only when `SMTP_TEST_URL` and `MAILPIT_API` are set (CI starts mailpit; locally
  `docker run -p 1025:1025 -p 8025:8025 axllent/mailpit:v1.34.0`). Notifications (`notify()`) still
  use the fake only (`NotificationEmailProvider`). Bounces (E02): the provider's webhook
  `POST /api/email/bounce` (Resend format, Standard Webhooks signature with `EMAIL_WEBHOOK_SECRET`;
  unset → 503) sets the matching Dispatch to BOUNCED ("Nedoručeno" on the card); a bounce never
  counts as delivery. Production setup and the SPF/DKIM checklist: `docs/14-production-email.md`.
- `SmsProvider` (automatic SMS to debtors, B12) → the sandbox fake only (`lib/providers/fakes/sms.ts`,
  delivery receipts replayable); no SMS provider is chosen for v1, so production SMS is off
  (`SMS_OFF`). SMS is paid automation: a firm on a paid plan orders a package on `/panel/balicky`
  (acting person only; `Order` → `FeeCharge` PACKAGE → `PackageBalance`). The catalogue and TEST
  prices live in `Config.d6.packages` (seeded `SMS_10`: 10 units, 30 days, 250 Kč excl. VAT);
  `Config.d5.smsConsumeOn = ACCEPTED`. `sendAutomaticSms()` (`lib/services/packages.ts`, called by
  B11's jobs) writes an SMS `Dispatch` and uses one unit (`PackageUsage`) when the provider accepts
  it; no package → `PACKAGE_REQUIRED`, used up → `PACKAGE_EXHAUSTED`, past `validUntil` →
  `PACKAGE_EXPIRED`. Nothing is bought automatically. Notifications and debtor e-mails never use units.
- Reminder automation (B11, `lib/services/reminders.ts`, `lib/services/jobs.ts`): on the case's
  Dokumenty tab the owner switches on automatic reminders (needs a current reminder version, the
  debtor's phone and a valid SMS package with units left). That writes three `Job` rows
  (`REMINDER_SMS`, due now, +7 and +14 days). Each run re-checks the case under its lock right before
  sending: balance 0 or a closed case → `CANCELLED`, no SMS; a partial payment → the SMS states the
  new balance; `disputeState = DISPUTED` → `PAUSED` until the owner clicks "Obnovit" with a reason
  (→ `RESUMED`, audited with the reason; the first paused step is due at once, the rest keep their 7-day spacing, also after a cron outage, so the debtor never gets several steps in one go). The job's key is the `Dispatch`
  key, so a step sends at most once. Jobs run from `POST /api/cron/tick` with the header
  `x-cron-secret: $CRON_SECRET` (env `CRON_SECRET`, at least 16 characters; unset → 503, nothing
  runs). Coolify: add a scheduled task on the app, every 5 minutes (`*/5 * * * *`), command
  `node -e "fetch('http://127.0.0.1:3000/api/cron/tick',{method:'POST',headers:{'x-cron-secret':process.env.CRON_SECRET}}).then(r=>r.text()).then(console.log)"`
  (the runtime image has no curl). A job left `RUNNING` by a crash is not retried automatically.
- Debtor portal (B10, `/d/<token>`, `lib/services/debtor.ts`): the QR of a letter that went out to
  the debtor (a `DocumentLink` of a dispatched version), or a legacy portal token, opens a page with
  only what the letter shows: creditor, case number, invoices, the amount due, and the payee's
  payment details (the case's IBAN set on the Platby tab, VS = the digits of the case reference, a
  QR Platba/SPAYD code, `lib/domain/spayd.ts`). There is no payment provider: "Zaplatil(a) jsem"
  writes a `PaymentNotice`, which never changes the balance. An instalment request, a dispute
  (`Case.disputeState = DISPUTED`, which stops the reminder send) and the list of documents sent to
  the debtor need a 6-digit code e-mailed through `EmailProvider` to the debtor's recorded address
  (15 minutes, 5 tries, 3 codes per 15 minutes; a right code opens these for 30 minutes via the
  `debtor_grant` cookie). Everything shows on the case card under "Z portálu dlužníka". An unknown,
  altered or superseded token is a 404.
- `DocumentRenderer` → selected by `PROVIDER_RENDERER` (not by country): stored HTML by default;
  `PROVIDER_RENDERER=gotenberg` renders PDFs through a Gotenberg container
  (`lib/providers/gotenberg-renderer.ts`, B07) and needs `GOTENBERG_URL`. The compose files run
  `gotenberg/gotenberg:8.34.0` (host port 3100 in `docker-compose.yml`, so
  `GOTENBERG_URL=http://localhost:3100` for `pnpm dev`; internal `http://gotenberg:3000` in the dev and
  prod stacks). `tests/int/renderer.test.ts` runs only when `GOTENBERG_URL` is set (CI starts the
  service) and needs `pdftotext` (poppler) locally. Not PDF/A.
- `Storage` (`lib/providers/storage.ts`) already talks to real MinIO/S3 — point it at a
  production bucket + credentials.

## Deferred from MVP

Per `docs/13-roadmap-and-mvp.md`, explicitly out of scope for this build:

- Algorithmic auto-award / exclusive auto-assignment (bidding is open + admin-awarded only).
- Bulk/API case intake for B2B creditors.
- SMS / WhatsApp debtor messaging (email only).
- Credit checks / skip-tracing integrations.
- AI-assisted triage or message drafting.
- Mobile apps.
- Financing / receivables insurance products.
- White-label.

**Known deviations / launch-gate items** (tracked, not blockers for demoing the loop):

- Generated documents are HTML, not PDF/A.
- Bidding windows close lazily (on next read) rather than via a background worker/scheduler.
- MFA (TOTP, E03) is per person, not per role: enrol on Zabezpečení (`/panel/zabezpeceni`,
  `/agency/zabezpeceni`, `/admin/zabezpeceni`). Once on, login asks for a code or a single-use
  recovery code (`/login/mfa`); 5 wrong codes lock the factor for 15 minutes. Binding actions and
  publishing an offer refuse with `MFA_REQUIRED` without it. A SUPPORT/ADMIN account without it
  is sent to `/admin/zabezpeceni` from every admin page and action, gets 403 on admin files and
  exports, and has no break-glass reads. Seeded accounts start without MFA. The TOTP secret is
  stored unencrypted in `MfaFactor.secret` (no key env var yet); disabling or resetting MFA has no
  screen yet.
- Real QTSP / KYC integrations are pending — see Provider swap notes above.
- Legal copy in generated documents (mandate, GDPR notice, contracts, etc.) is placeholder text
  pending country-specific counsel review — do not use for real claims.

All seeded accounts and case data are sandbox fixtures for local development and demoing —
nothing in this dataset represents a real person, company, or debt.
