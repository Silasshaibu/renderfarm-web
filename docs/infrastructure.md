# Private render farm infrastructure

## Rollout

The existing Renderfarm, Fleet, Vercel Blob and GCP paths remain available. The new options use the signed-in dashboard account. Use the updated web app, Blender submitter 2.4.0 and Cloud edition of Companion together. Leave the previous Fleet installation available for rollback. Run only one desktop worker per host. The legacy standalone worker cannot claim S3 jobs.

**Infrastructure → Jobs and storage** lists up to 100 recent submissions with a recorded owner. Fleet + Blob retains existing public links. GCP + GCS refreshes signed downloads using the Google storage integration. Historical GCP jobs without an owner marker remain in Jobs. New Fleet + S3 and EC2 + S3 jobs keep originals private. No existing assets are copied or migrated. The S3 options support individual frames and continuous frame ranges.

1. Back up the dashboard database and deploy the matching web code to a staging environment. Use a supported Node.js runtime (22.12+ or 24), install with `npm ci` and build with `npm run build`. Keep the existing database, JWT secret, billing gates and provider configuration. The server needs permission to create tables and functions for the EC2 ledger and frame leases.
2. Set secrets through the hosting environment. Keep them out of Blender, the Electron app, the worker image, public variables and Git. Leave all new providers disabled until their configuration is ready.
3. Enable S3 first. Submit the simple scene to the local S3 option. Verify its original PNG through **Infrastructure** and Companion. Then try the linked scene including the two libraries, texture and 12 simulation cache files. Check frame 12 against the previous Fleet render.
4. Enable Cloudinary only for reduced previews. Enable EC2 last, after validating prices, the image, the watchdog, alarms and the AWS account. Selecting AWS in Blender queues a job. Only a dashboard administrator who owns the job can approve a paid launch from **Infrastructure**. No cloud instances start from Blender or Companion.

## Private S3

Configure a dedicated, private, encrypted bucket with Block Public Access. Use a lowercase bucket name without dots. Give the dashboard AWS SDK credentials through its standard server-side credential chain, preferably temporary credentials. Restrict access to this bucket and the `owners/*` prefix. Grant GetObject, PutObject and AbortMultipartUpload on objects and ListBucket on the dedicated bucket so missing objects return 404 during deduplication. Grant the required KMS permissions if using a customer-managed key. Set a lifecycle rule to expire incomplete multipart uploads. Keep completed objects while any project still needs them. Configure separate retention for originals and Cloudinary previews.

| Server variable | Value |
| --- | --- |
| RF_S3_ENABLED | `true` enables private transfers |
| RF_AWS_REGION | Bucket and worker region |
| RF_S3_BUCKET | Dedicated bucket name |
| RF_STORAGE_USERS | Comma-separated numeric user IDs in addition to administrators |
| RF_S3_MAX_FILE_MIB | Limit per file, default 16384 MiB |

The server issues signed transfers lasting up to 30 minutes. Stable S3 references stay in job records. Identical SHA-256 assets can be reused by the same owner. The submitter streams 64 MiB parts for large files. Workers verify the full hash when restoring the dependency tree. Only share links with trusted recipients. Disable access by removing a user from the allowlist. Previously signed URLs may remain usable until expiry.

## EC2

Follow `EC2_AMI.md` from the agent package. Pin a dedicated Linux launch template version with an encrypted disk deleted on termination, no termination protection, no inbound ports and outbound HTTPS to the dashboard and S3. Use a template without competing user data or market options. Keep AWS credentials and privileged roles off render machines. Restrict dashboard IAM to RunInstances using approved resources, CreateTags at launch, DescribeInstances and TerminateInstances on managed instances. Restrict access to instance user data. Review [AWS shutdown behavior](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/Using_ChangingInstanceInitiatedShutdownBehavior.html).

| Server variable | Value |
| --- | --- |
| RF_DASHBOARD_ORIGIN | HTTPS dashboard origin without a trailing slash |
| RF_EC2_TEMPLATE and RF_EC2_TEMPLATE_VERSION | Launch template ID beginning with lt- and a positive numeric version |
| RF_EC2_TYPE | Approved instance type matching the image and workload |
| RF_EC2_MARKET | `spot` by default or `on-demand` |
| RF_EC2_HOURLY_CENTS | Required conservative hourly rate in US cents. Also the Spot bid ceiling |
| RF_EC2_MINUTES | Runtime limit, default 30 minutes |
| RF_EC2_MAX_WORKERS | Concurrent reservation limit across the database, default 1 |
| RF_EC2_JOB_CENTS | Cumulative job limit, default 500 |
| RF_EC2_DAY_CENTS | UTC day limit, default 1000 |
| RF_EC2_MONTH_CENTS | UTC calendar month limit, default 5000 |
| CRON_SECRET | Random secret of at least 32 characters, shared only with the watchdog host |
| RF_EC2_WATCHDOG | `true` after the watchdog is configured |
| RF_EC2_ENABLED | `true` after verification. Turning it off instructs the watchdog to terminate tracked machines |

On a separate trusted host, set RF_DASHBOARD_ORIGIN and CRON_SECRET and supervise `node scripts/ec2-watchdog.mjs` continuously, or schedule `node scripts/ec2-watchdog.mjs --once` every minute. Alert on errors. A successful check within three minutes is required before a new launch. The image also schedules its own shutdown. Keep the watchdog running until termination is verified in AWS, including during rollback.

The ledger reserves the hourly rate multiplied by runtime plus five minutes, rounded up to whole cents. A transaction serializes reservations and permits one active instance per job. Retries consume the same cumulative budget. Completed and ambiguous launches retain their estimated spend. These are admission limits. They cannot guarantee the final bill. On-Demand pricing uses your estimate. Storage, requests, network traffic, disks, taxes, existing GCP resources and other account activity are outside the estimate. Set independent provider budgets and alerts before spending. Start with a single short test.

Use **Stop worker** to request termination and **Reconcile instances** to check state. If a launch times out, inspect AWS by RenderfarmRun and ManagedBy tags in the recorded region. An unknown outcome keeps the slot reserved. If AWS never created the machine or has stopped returning its history, verify the run ID in AWS and CloudTrail before an operator marks the corresponding rf_ec2_runs row terminated. Never clear an uncertain reservation just to retry. An interrupted frame can be reclaimed after its lease expires. A replacement EC2 launch needs fresh administrator approval.

## Cloudinary Free

Set CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET on the server. Enable RF_CLOUDINARY_ENABLED only when using the intended account. RF_CLOUDINARY_CREDITS defaults to 20 and accepts an integer up to 25. Check actual plan usage in the [Cloudinary billing guide](https://cloudinary.com/documentation/billing_and_plans) and dashboard.

**Generate preview** reads a PNG of up to 32 MiB and 50 million pixels from S3. The server sends only a JPEG fitting within 960 × 540 to Cloudinary as an authenticated asset and requests a five-minute viewing link. Missing usage data or reaching the configured threshold blocks generation. Reported usage can lag, and the one-minute local cache and 0.01 credit allowance per request are approximations. Concurrent deployments and other account activity can exceed this threshold. Download originals directly through the private S3 option if previews are paused.

## Scope of verification

For the web tests, install the app dependencies, then run `npm ci --prefix tests` and `npm --prefix tests test`. The separate test dependencies keep the embedded test database out of the deployment. For the Blender integration check, run Blender in background mode with `--python tests/blender_s3.py -- <probe-directory> <manifest-directory>` from the Companion checkout. Set RF_SCENE_FIXTURES to that manifest directory when running the web tests to check all 17 signed input paths. Worker render fixtures use separate simple.json and linked.json asset lists as described in EC2_AMI.md.

The tests use real Blender scene files, real PNG output, local PostgreSQL-compatible tests, AWS SDK signing with test credentials and simulated cloud transports. They do not establish live IAM permissions, AMI boot, Spot availability, hosted watchdog health, Cloudinary delivery or actual provider charges. Validate each in staging before production use.
