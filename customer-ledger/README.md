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

This app offers one-time renewals: **USD $3 monthly, USD $10 quarterly, or USD $20 yearly**. The plan buttons use Paynow Advanced Integration: the server checks Paynow's payment status and activates a subscription only after payment is confirmed. The Paynow image on the billing screen is branding; payments still go through the server-created checkout, not a static Payment Request link. A static Payment Request link does not call this app's payment-confirmation flow and must not be used for subscription activation.

### Test before going live

Paynow's [integration key guide](https://developers.paynow.co.zw/docs/paynow/integration_generation/) says a newly created Advanced Integration can be used in test mode and recommends generating a new integration key when moving from development to live. Keep the test integration ID and key in the Supabase Edge Function secrets only; never put the key in browser code or send it in chat.

1. In Supabase CLI, link to the customer-ledger project and set the Paynow test integration ID/key and the customer-ledger `APP_URL` as described above.
2. Deploy `create-paynow-payment` and `paynow-notify`.
3. Use a test customer account, choose a plan, and complete a test payment using the test procedure/payment methods provided by Paynow for your merchant account. Do not enter real card or mobile-money details unless Paynow confirms you are in its test environment.
4. Confirm the browser returns to the ledger, then select **I have paid — check status** if the subscription has not updated yet. Verify that only a Paynow-confirmed payment activates the subscription. If checkout reports a connection failure, check the `create-paynow-payment` Edge Function logs; a temporary Paynow connection reset can be retried, and the app will not mark the subscription paid without confirmation.
5. Before accepting real payments, follow Paynow's instructions to generate a production integration key, update the `PAYNOW_INTEGRATION_KEY` Supabase secret, and confirm the merchant account is approved and configured for USD and the displayed prices. Do not test the production key with a real charge unless you intend to make that payment. Settlement and real payment methods depend on Paynow's merchant approval and setup.

## Account and data behavior

- New accounts collect first name, surname, email, username, and password. Usernames are unique. Sign-in uses username and password; password reset uses the account email.
- A seven-day trial starts when the Supabase account is created. After it expires, the ledger stays inaccessible until a Paynow payment is confirmed.
- Every customer's ledger is isolated by authenticated user ID. Supabase stores ledger contents as JSON protected by row-level security; it is not end-to-end encrypted. Encrypted backups remain available.
- This is a static front end with Supabase Edge Functions for username authentication and Paynow. Never deploy without the SQL setup and functions; those enforce account isolation, password-login throttling, trial gating, and payment confirmation.
- Transaction history is retained by date. Monthly views include an automatically calculated opening balance carried forward from earlier transactions; it is not duplicated in all-time totals.
- “Loans” tracks money customers lend to others, while “I owe” separately tracks money borrowed or held for other people and records repayments. These debt records are not treated as income or expenses.
- When adding or editing a loan, choose whether the funds come from your account or another source. Another source is recorded as income, with an equal loan-disbursement expense; repayments are added as income from the borrower.
