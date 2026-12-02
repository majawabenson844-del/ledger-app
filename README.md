# ledger-app
Personal ledger

The separate customer signup, individual-ledger, trial, and Paynow app lives in [`customer-ledger/`](./customer-ledger/). Follow its setup guide before publishing that app; it must use a separate Supabase project.

Both ledgers retain dated transactions across months, carry the prior net balance into each monthly view as an opening balance, and track money lent out separately from money owed by the ledger owner.
