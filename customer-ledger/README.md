# Personal customer ledger

This is a separate customer-facing copy of the ledger. It does not use or change the shared ledger database. Each signed-in customer has a separate Supabase row protected by row-level security.

## Set up the app

1. Create a **new Supabase project** for this app. Do not reuse the existing shared-ledger project.
2. In that project's SQL Editor, run [`supabase-setup.sql`](./supabase-setup.sql).
3. In `supabase-config.js`, enter the new project's project URL and publishable key. Never put a `service_role` key in this file.
4. In Supabase Authentication settings, enable email/password sign-up and set the minimum password length to 10 or more. For the current no-cost pilot, email confirmation is disabled so customers can sign up without the built-in email sender; this leaves email addresses unverified and password-reset emails may not reach customers. Configure custom SMTP before relying on email verification or self-service password recovery. Set the site URL and allowed redirect URL to the deployed app URL.
5. From the repository root, enter the customer app folder, link the Supabase project, set Edge Function secrets, and deploy the functions:

   ```powershell
   Set-Location customer-ledger
   supabase link --project-ref your-project-ref
   supabase secrets set APP_URL="https://your-site.example/customer-ledger/"
   supabase secrets set PAYNOW_INTEGRATION_ID="your-integration-id"
   supabase secrets set PAYNOW_INTEGRATION_KEY="your-integration-key"
   supabase functions deploy username-login
   supabase functions deploy create-paynow-payment
   supabase functions deploy paynow-notify
   ```

   Supabase provides `SUPABASE_URL`, `SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_ROLE_KEY` to Edge Functions. Keep the service-role key and Paynow integration key only in Supabase secrets.
6. Publish the app using the repository's GitHub Pages workflow, which serves it at `/customer-ledger/`, or deploy this folder as its own static site. Set `APP_URL` to the exact public app URL. Add that same URL to Supabase Authentication's site URL and allowed redirect URLs.

## Paynow payout account

Paynow's official [integration key guide](https://developers.paynow.co.zw/docs/paynow/integration_generation/) says to register and verify a Paynow account, add the local bank-account details where settlements should be paid, then create an Advanced Integration and choose its payment methods. The integration ID and key are generated for that integration; keep the key private and use Supabase secrets for it. Ask Paynow which payment methods and settlement options are currently available for your merchant account. Its [developer quickstart](https://developers.paynow.co.zw/docs/paynow/nodejs_quickstart/) documents card payments and EcoCash/OneMoney mobile payments; InnBucks and Omari were not listed there, so confirm their availability directly with Paynow.

This app offers one-time renewals: **USD $3 monthly, USD $10 quarterly, or USD $20 yearly**. The server confirms a payment by polling Paynow before activating the subscription. First use Paynow's test-mode integration to verify checkout, callback, and subscription activation. Before accepting real payments, follow Paynow's production-key guidance and confirm your integration is configured to charge USD at the displayed amounts. Real charges and bank settlement cannot be tested until Paynow approves and configures your merchant account.

## Account and data behavior

- New accounts collect first name, surname, email, username, and password. Usernames are unique. Sign-in uses username and password; password reset uses the account email.
- A seven-day trial starts when the Supabase account is created. After it expires, the ledger stays inaccessible until a Paynow payment is confirmed.
- Every customer's ledger is isolated by authenticated user ID. Supabase stores ledger contents as JSON protected by row-level security; it is not end-to-end encrypted. Encrypted backups remain available.
- This is a static front end with Supabase Edge Functions for username authentication and Paynow. Never deploy without the SQL setup and functions; those enforce account isolation, password-login throttling, trial gating, and payment confirmation.
- Transaction history is retained by date. Monthly views include an automatically calculated opening balance carried forward from earlier transactions; it is not duplicated in all-time totals.
- “Loans” tracks money customers lend to others, while “I owe” separately tracks money borrowed or held for other people and records repayments. These debt records are not treated as income or expenses.
- When adding or editing a loan, choose whether the funds come from your account or another source. Another source is recorded as income, with an equal loan-disbursement expense; repayments are added as income from the borrower.
