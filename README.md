# FrankLucy

FrankLucy is a multi-branch beverage distribution console for point of sale, stock receiving and transfers, customer credit, cash-drawer reconciliation, attendance, and audit history. It runs on Next.js, Prisma, and PostgreSQL. Currency is Nigerian naira; operational dates use `Africa/Lagos` (WAT).

## Reviewer walkthrough

- [Watch the 71-second walkthrough (MP4)](https://github.com/saleke/franklucy/releases/download/walkthrough/franklucy-walkthrough.mp4). The captioned recording shows sign-in, a cash checkout, and a stock receipt. In the synthetic inventory ledger, Citrus Soda goes from 48 bottles to 34 after checkout, then to 46 after restocking. No FrankLucy staff account is needed.
- [View the public PostgreSQL verification run](https://github.com/saleke/franklucy/actions/runs/47319886750) or [browse all CI runs](https://github.com/saleke/franklucy/actions/workflows/postgresql.yml). The workflow applies the migrations to a new PostgreSQL 16 database, runs the service tests, and exercises the production build over HTTP.

## Local setup

1. Install Node.js 22.13+ or a newer LTS release and create an empty PostgreSQL database.
2. Copy `.env.example` to `.env`. Set `DATABASE_URL` and `DIRECT_URL` to your database. For local PostgreSQL they can be the same URL. With a transaction pooler, use the pooled URL for `DATABASE_URL` and a direct or session-mode connection for `DIRECT_URL`.
3. Set `AUTH_SECRET` to a fresh value generated with `openssl rand -hex 32`. Keep `.env` out of version control.
4. Install dependencies and apply the checked-in migrations:

   ```sh
   npm ci
   npm run db:migrate
   ```

5. Set `ACCOUNT_EMAIL` and `ACCOUNT_PASSWORD` in your shell, or temporarily in `.env`, and run `npm run db:bootstrap`. The password must be at least 14 characters and at most 72 bytes. Set `OWNER_FIRST_NAME` and `OWNER_LAST_NAME` to choose the display name. Bootstrap provisions the first owner and creates a Main Branch if there is no active branch. Remove the temporary account variables after setup.
6. Run `npm run dev`, open <http://localhost:3000>, and sign in as the owner. Create employee accounts in **Settings → Employees**. Add branches and configure product prices before selling. Staff accounts are provisioned by an administrator.

To set a new password for a verified existing account, set `ACCOUNT_EMAIL` and `ACCOUNT_PASSWORD` and run `npm run db:reset-password` from a trusted operator shell. This records an audit event.

### Optional demo data

Use a separate empty database whose name ends in `_demo` or `_test`. Point **both** database URLs at it, run `npm run db:migrate`, then run `ALLOW_DEMO_SEED=1 npm run db:seed:demo` with your own `DEMO_PASSWORD` (14 characters minimum, 72 bytes maximum). This takes the place of the bootstrap step on that database. The seed refuses production mode and databases with existing business data. Demo accounts include `owner@franklucy.com`, `manager@franklucy.com`, and `cashier@franklucy.com`, using the password you supplied.

## Deploy and upgrade

- `npm run build` only builds the application. Run `npm run db:migrate` as a separate release step with the direct database connection, then deploy the app with its runtime database URL and secret. Use `npm run db:migrate:dev` to author migrations on a development database.
- On a fresh database, apply migrations and run the owner bootstrap once. On an existing database that predates migrations, back up the database and pause application traffic during the upgrade. Compare its schema with `20261007000000_baseline` on a copy first. If it matches that baseline and has no migration history, record the baseline with `npx prisma migrate resolve --applied 20261007000000_baseline`, then run `npm run db:migrate`. Have an operator review any schema drift before baselining.
- Check for duplicate open drawers before the upgrade with `SELECT "cashierId", count(*) FROM "CashSession" WHERE "status" = 'OPEN' GROUP BY "cashierId" HAVING count(*) > 1;`. Reconcile any rows returned before migrating. Older payments are assigned to their drawer's branch when a drawer exists, otherwise to the original sale's branch. Historical cross-branch receipts without a drawer may need review.
- Existing sessions must sign in again after the upgrade. Review existing owner and staff accounts, including accounts created by the retired signup flow. Disable accounts you cannot verify, rotate credentials for retained demo accounts, and generate a new `AUTH_SECRET` for any instance previously using a shared secret. The old public demo password is rejected by the application.
- If sign-in is temporarily unavailable, check the deployment's runtime logs for `Login API error`. Verify that the production `DATABASE_URL` connects to an active PostgreSQL database, that its migrations are applied, and that `AUTH_SECRET` is set to a fresh random value. A successful build does not check those runtime settings.

## Operations and verification

- Owners can consolidate branch reports. Staff scope follows their active assignments and permissions. Customer accounts are shared across the business; the branch accepting a repayment gets credit for that collection.
- Open a drawer before cash checkout or repayment as a cashier. The dashboard shows expected cash in open drawers, including opening float and payouts, alongside today's net collections.
- The browser keeps the same checkout or repayment key when you retry from the same workspace. If you reload or leave before getting confirmation, check the sales or customer ledger before submitting again. API clients must send an `Idempotency-Key` and reuse it with the original details after a lost response.

Run `npm run lint`, `npm run typecheck`, and `npm audit` for static checks. To run the integration tests, create a disposable PostgreSQL database ending in `_test` and export its connection URL as `TEST_DATABASE_URL`. Then run:

```sh
DATABASE_URL="$TEST_DATABASE_URL" DIRECT_URL="$TEST_DATABASE_URL" npm run db:migrate
npm test
npm run build
npm run test:http
```

`npm test` covers service behavior and concurrent operations. `npm run test:http` starts the built app on localhost and checks sign-in, permission enforcement, selected-branch inventory, checkout and repayment retries, and drawer reporting. Both suites create synthetic records in the test database.
