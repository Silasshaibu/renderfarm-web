# GCP scheduler pilot

Disabled by default. This covers GCP chunks routed through this app. Each attempt creates a disposable VM. A slot is reused after deletion. There is no charge ceiling and no change to local workers.

## Offline verification

Use Node 24 and the web app's TypeScript installation. Install the isolated simulation dependency with `npm install --prefix tests --no-save --package-lock=false @electric-sql/pglite@0.6.3` then run `node --test tests/*.mjs`. Tests use an embedded PostgreSQL engine and a fake Compute client. They need no cloud keys.

## Controlled rollout

1. Use an isolated deployment, database and GCP project. Verify its billing, quotas, storage and VM deletion permissions independently. Drain existing jobs before switching modes. Existing legacy jobs have no reservations.
2. Configure the existing GCP variables, GCP_INTERNAL_SECRET and NEXT_PUBLIC_APP_URL pointing to the correct HTTPS deployment. Set a separate random RENDER_SCHEDULER_SECRET in the server and timer environments only. Set GCP_SCHEDULER=true and GCP_MAX_WORKERS=1 for a pilot. The default is two slots, allowed range 1–64. Use one consistent configuration per database.
3. On one trusted host with only the URL and scheduler secret, run `node scripts/render-scheduler.mjs --once` against an empty queue. The first tick creates render_queue. Every tick may launch paid work if tasks are present. For continuous operation use the same command without --once. It polls every 30 seconds. The timer is not automatically installed.
4. Check the timer output for worker names, states and launch errors. The queue is FIFO across eligible tasks. Approval releases held tasks. Unknown provider responses retain reservations. A missing VM for an unfinished task is retried after a five-minute startup grace period measured from reservation. After three attempts the task fails. Inspect logs before manual retry. Live but stalled workers require operator intervention. A killed task is reconciled on the next tick.
5. Stop accepting submissions and drain or cancel jobs before disabling scheduling. Stopping the timer alone does not stop existing machines. Confirm deletion in GCP before switching modes. Never clear active reservations to force a retry.

## Limits

This scheduler bounds slots in one database. It does not track infrastructure created outside the scheduler. In scheduled mode the legacy dispatch and unhold paths require existing pending tasks. Jobs held before task creation need a new validated plan. Test concurrent independent database sessions, real worker callbacks and VM deletion in staging before production. Automatic retries can incur additional charges.
