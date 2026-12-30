# Kikoba online ledger pilot

The server receives Android SMS at the existing HTTPS endpoint and processes share purchases, loan disbursements and loan repayments. Unrecognized or ambiguous SMS go to the review history. Import and inbox receipt commit together in SQLite after the ledger is initialized.

## Deploy

Use Node 24 and npm start. Keep the existing KIKOBA_SMS_KEY and KIKOBA_ADMIN_KEY environment values. Set KIKOBA_DB_PATH to a file on persistent storage, for example /var/data/kikoba.sqlite if /var/data is the mounted persistent disk. Keep the existing inbox SQLite data when moving to that path if it contains records you still need.

Before deploying, identify the administrator browser with the correct current records. In that browser, open Settings, connect using the existing admin key, then choose Copy records to server. This initializes the shared ledger once. New SMS received before initialization remain in the server inbox and are processed during initialization. Open a second administrator browser to confirm both display the same data.

Member login and access control require their own implementation before giving members independent online access. This pilot uses the existing administrator key for shared ledger access.

The server is local until deployed. Test with demo records before moving live financial data.
