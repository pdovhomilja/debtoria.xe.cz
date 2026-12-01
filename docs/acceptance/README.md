# Acceptance (E05)

Acceptance of v1 = T01–T36 of the functional specification (v1.0, 2026-10-20) all PASS, plus the walkthrough of one case. "Blocked" is not a pass. Everything here runs in the sandbox on synthetic data (F1, `prisma/f1.ts`); a sandbox pass proves the logic only, not real identities, signatures, billing or delivery.

## Protocol

```sh
DATABASE_URL=postgresql://…/debtoria_test ACCEPTANCE_TESTER="Name" npx tsx scripts/acceptance-protocol.ts
```

Runs `pnpm test:int` against the throwaway database (its name must contain `test`; every table is emptied). Each integration test `describe("T<nn> …")` is one piece of evidence; a T can have several describes in several files. The script writes `docs/acceptance/<date>-protocol.md` with the git SHA, environment, date, tester and, per T, the files and case names. It exits 1 if any of T01–T36 is missing, has a failing case or a skipped case, or if `test:int` itself fails (non-zero exit, a failing hook, an unhandled error, a file that did not run). Commit the protocol of the version you hand over.

## BMW walkthrough

```sh
DATABASE_URL=postgresql://…/walkthrough_test SESSION_SECRET=… APP_URL=http://localhost:3000 \
MINIO_ENDPOINT=localhost MINIO_PORT=9000 MINIO_ACCESS_KEY=… MINIO_SECRET_KEY=… MINIO_BUCKET=walkthrough \
npx tsx --conditions=react-server scripts/acceptance-walkthrough.ts > walkthrough.out
```

Empties the database, creates the named test actors, then through the same services the screens call:

1. F1 on two clones: four invoices of 100 000 Kč confirmed → activated → statutory interest (invented TEST repo rates entered by support) → reminder generated and sent (sandbox outbox) → pre-suit working draft → attorney order, accepted, pre-suit letter issued by the attorney and sent → lawsuit working draft → attorney order of the lawsuit draft.
2. Clone 1 → VYMÁHAT: COLLECT offer, agency X proposes terms, both approve, handover DONE (mandate right, one fee).
3. Clone 2 → PRODAT: SELL offer, buyer B's binding offer, both approve, purchase price confirmed by both, completion evidence verified by support, B is the owner and records the debtor's first payment.

Exit 0 = every step succeeded. stdout carries step names, IDs, stages and amounts only; `grep` it for the debtor's name, IČ, address and e-mail (`WALKTHROUGH_SENTINELS` in the script) and expect nothing. The same function runs in `tests/int/T36-audit.test.ts`, which also checks that the audit export of each clone has an unbroken ID chain from the four invoices to the handover.
