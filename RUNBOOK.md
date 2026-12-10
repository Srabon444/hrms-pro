# HRMS Pro runbook

How to run, operate and recover the system. For what it does, see the README.

## Services

| Service  | Role                                                              | Port (dev) |
| -------- | ----------------------------------------------------------------- | ---------- |
| app      | SvelteKit server (`node build`)                                   | 3000       |
| worker   | BullMQ worker: mail, meal bills, file text, webhooks, hourly job  | none       |
| migrate  | One-shot: database migrations, bucket, system-role sync           | none       |
| portal   | Licence portal for vendor staff (`APP_ROLE=portal node build`)    | own host   |
| postgres | Postgres 17, row-level security per tenant                        | 55432      |
| redis    | Queues, rate limits, session cache, sign-in challenges (AOF on)   | 56379      |
| minio    | S3-compatible file store (documents, receipts, payslips, resumes) | 59000      |
| mailpit  | Local SMTP sink with a web inbox (dev only)                       | 58025      |

The app and worker both need Postgres and Redis. Only the worker sends mail.

## Run locally

```bash
cp .env.example .env            # fill every <...> value
npm ci
npm run infra:up                # postgres, redis, minio, mailpit
npm run db:migrate              # schema, roles, bucket, system roles
SEED_PASSWORD=secret npm run db:seed   # demo tenant at /t/demo
npm run dev                     # app on :5173
npm run worker                  # in a second terminal
```

Seeded users: `admin@hrms.local` (platform admin), `owner@demo.local`, `hr@demo.local`, `staff@demo.local`.

## Run with Docker

```bash
docker compose --profile app up -d --build
```

`migrate` runs first; `app` and `worker` start only after it succeeds. Set real secrets in the environment before this;
the compose defaults are for development.

Release images are published as `srbon444/hrms-pro` on Docker Hub, tagged `latest`, the build date and the git commit.
The same image runs every role: `node build` for the app, `node --import tsx src/worker.ts` for the worker and
`npx tsx src/cli.ts migrate` for migrations. Running it needs the owner's written consent; see `LICENSE`.

## Configuration

Every variable is validated at startup (`src/lib/server/config.ts`); a bad value stops the process with the name of the
variable.

| Variable                                     | Notes                                                                                    |
| -------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `DATABASE_URL`                               | `hrms_app` role, no BYPASSRLS. All tenant traffic.                                       |
| `AUTH_DATABASE_URL`                          | `hrms_auth` role. Users, sessions, tenant lookup.                                        |
| `OWNER_DATABASE_URL`                         | Table owner, needs `BYPASSRLS` (or superuser). Used only by `migrate`.                   |
| `HRMS_APP_DB_PASSWORD` `HRMS_AUTH_DB_PASSWORD` | `migrate` creates or updates the two roles with these.                                 |
| `APP_ENC_KEYS`                               | `kid:base64(32 bytes)`, comma separated. The first key encrypts; all keys decrypt.       |
| `METRICS_TOKEN`                              | Bearer token for `/metrics`.                                                             |
| `TEST_MODE`                                  | Enables e2e fixture endpoints. Needs the test key preload; refused in production.        |
| `RL_*`, `TOTP_FAILS_PER_15MIN`               | Rate limits (login, reset, invite, mutations, downloads, 2FA). Defaults in `config.ts`.  |
| `GOOGLE_CLIENT_ID` `GOOGLE_CLIENT_SECRET`    | Optional Google sign-in.                                                                 |
| `AI_PLATFORM_GEMINI` `GEMINI_API_KEY`        | Platform Gemini key for tenants without their own. Off by default; turn on only with a paid key (free-tier traffic may be used for training). |
| `AI_PLATFORM_MONTHLY_TOKENS` `AI_PLATFORM_DAILY_TOKENS` | Per-tenant monthly and all-tenant daily token ceilings on the platform key.     |
| `AI_DEADLINE_MS` `AI_CALL_TIMEOUT_MS` `RL_AI_*` | Whole-request deadline, per-model call timeout and AI rate limits.                   |
| `RL_AI_OCR_PER_USER_MIN`                     | File reads (receipt, CV, document) per person per minute. Default 10.            |
| `AI_FAKE`                                    | Deterministic fake provider for tests. Needs `TEST_MODE`; refused in production.         |
| `HTTPS_PROXY`                                | Optional `http://` or `https://` proxy (user and password allowed) for calls to the licence portal and webhooks. The target is checked and resolved here first and the proxy is asked to connect to that public address; TLS is checked end to end. |

Business settings (leave, attendance, payroll, tax, meals, letters) live per tenant in the app under Settings, not in
the environment.

## Tenants and users

```bash
printf %s "$PW" | npm run cli -- create-platform-admin ops@example.com "Ops"
npm run cli -- create-tenant acme "Acme Ltd" owner@acme.com   # prints the owner's invitation link
```

The owner role cannot be edited or removed from the last owner. Every other built-in role is editable per tenant;
`migrate` brings built-in roles in line with the code without undoing an admin's own changes.

## Installation identity

`migrate` gives every installation one Ed25519 key pair. The instance ID is the SHA-256 of its public key; the private
key is stored encrypted with `APP_ENC_KEYS`, and only the auth role can read the row. Licences are bound to this ID.

```bash
npm run cli -- licence-info   # instance ID, active organisations, seats in use and the request code for the vendor
```

The platform page shows the same under "This installation". If someone edits the ID or the public key in the database,
or `APP_ENC_KEYS` no longer holds the key that encrypted it, the command fails and the page shows "The installation
identity does not match its key." instead of the code; the rest of the platform page keeps working. Restoring a
backup keeps the identity; a fresh database, or a backup taken before this release, gets a new one. Losing
`APP_ENC_KEYS` loses the identity key, so back it up with the database. A copy that must not share production's
licence (staging) takes a new identity with `licence-rebind --new-identity` (see Backup and restore).

## Licence

Every installation needs a signed licence bound to its instance ID. The vendor issues it from the request code above.

```bash
npm run cli -- migrate --licence ./hrms.lic   # upgrade and install in one step, so the app never starts unlicensed
npm run cli -- licence-install ./hrms.lic     # install or renew later
npm run cli -- licence-check                  # state and reasons per organisation; exit 1 if any is restricted
```

The owner can also install it in Settings → Licence (file or pasted text), and the platform admin under "Install a
licence" on the platform page, which also takes organisation licences on a hosted server. Installing checks the
signature, the instance ID and the organisation, refuses a lower or reused version, one issued before the installed
licence, and one that has not started yet (install a renewal on or after its start day), then replaces the previous
licence.

- Online licences: the vendor sends an activation code (`HRMSC1.…`, one use, 7 days). Set `LICENCE_PORTAL_URL` to
  the vendor's portal address (https only, public address), then enter the code under Settings → Licence "Activate"
  or run `npm run cli -- licence-activate <code>`. The server signs the request with its instance key, receives a
  lease and the licence, and installs both. An online licence without a lease is restricted ("not activated yet").
  The lease lasts the licence's lease days; after that the organisation is in grace for the grace days, then
  restricted. Settings → Licence shows the last contact and the lease end. A lost answer can be retried with the
  same code from the same server; another server cannot use it.
- Heartbeat: the worker's hourly lifecycle job calls the portal for each online licence, renews the lease, installs a
  newer approved version it carries, and stores signing key IDs the vendor revoked (never the key that signed that
  lease). A failed call keeps the current lease and retries with the same request ID. Settings → Licence warns when
  there was no contact for over two days. A revoked licence comes back as a revoked lease and the server restricts.
- Copied server (a restored backup or a cloned VM sending a spent token): that copy gets a 7-day "another server is
  using this licence" lease that is never renewed, and the portal page shows "Clone suspected until …". If the
  original stays silent for 48 hours, the copy takes over. A second copy within 30 days is refused: ask the vendor.
  To keep a restored server at once, ask the vendor to email your contact a restore confirmation; once you confirm,
  the restored copy takes over at its next heartbeat.
- New address: a heartbeat from a different `APP_URL` gets a "confirm the new address" lease. The organisation is
  in grace for 14 days from the first heartbeat at the new address, then restricted. Moving back to the old address
  ends it. To keep the new address, ask the vendor to email your contact a confirmation link and open it; the next
  heartbeat (within an hour) is back to normal.
- Moving to a new server (new instance key, for example a fresh install): on the new server, Settings → Licence
  "Move a licence to this server" (or `npm run cli -- licence-move <licence id>`) asks the portal; the licence's
  contact gets an email. Confirming shows an activation code once; enter it on the new server ("Activate" or
  `licence-activate`). The licence then belongs to the new server and the old one gets a revoked lease at its next
  heartbeat. Online licences only; four moves a year per customer (sandboxes do not count), after that ask the vendor.
- States: `active`; `grace` after expiry, for the licence's grace days (14 by default); `restricted` after that, or
  when the licence is missing, for another server, not started, past its updates period, beyond its organisation
  count, or when the server clock is more than 72 hours before the clock floor (fix NTP).
- Clock floor: the later of the newest licence issue time and a high-water mark kept in the database. The mark
  follows the database clock but moves up at most 2 hours per hour of real time, so a clock that jumps ahead by mistake
  moves the floor only a little and the organisation keeps working once NTP fixes it. The restricted notice shows the
  floor and the server time. If the floor itself is wrong (a long forward jump), ask the vendor for a licence version
  with `clock_reset_at`; installing it sets the mark to that signed time. Only a higher version of the installed
  server licence carries it, and never a time later than its issue time.
- Owners and HR admins see a banner in grace and restricted; a sandbox licence shows "Not for production" to everyone.
- A restricted organisation is read only. Pages, exports and downloads keep working; every other change answers 402
  "Your licence does not allow changes. Ask the owner to renew it." (a form returns to its page with that message).
  Still allowed: installing a licence, sign-in and sign-out, account security, reading notifications, leaving a chat,
  attendance punches (web, kiosk, devices), completing an exit, disabling a member, revoking API keys, device keys,
  kiosks, calendar feeds and webhooks, SCIM deactivate and delete, chat exports and payslip passwords. SCIM create and
  reactivate, kiosk pairing, e-signing, careers applications and accepting invitations are refused, so an owner joins
  a restricted organisation only after its licence is installed (CLI or platform page).
- The app and worker cache each organisation's licence state for 60 seconds. A licence installed in Settings or on the
  platform page applies at once on that app server; one installed with the CLI reaches running processes within a
  minute.
- Seats: active employees plus active members without an employee record, across the server (per organisation on a
  hosted server). A hire, rehire, accepted invitation, SCIM create, reactivation or unlink that goes past the licence
  answers 402 "Your licence covers N people."; inviting a member checks the same count, but a new organisation's
  owner invitation is sent even when seats are full. Exits and disabling free a seat. The hourly lifecycle also counts
  seats; when more people are active than the licence covers (for example after a direct database import), owners
  see a seats notice and the organisation shows grace for 14 days. Nobody is removed. Adding people stays refused
  until the count is back under the licence. The count runs again when a licence is installed or an organisation is
  reactivated, and otherwise the notice clears on the next hourly run.
- Organisations: `create-tenant` and the platform page refuse a new organisation, or switching a suspended one back
  on, past `max_tenants` and on a server with no valid licence, so install the licence before the first
  `create-tenant`. A hosted licence has no cap.
- Features: without `api` the REST API answers 403 `not_licensed`; without `scim` SCIM answers 403; without
  `webhooks` no deliveries are queued and queued ones fail; without `sso` company sign-in is off and SSO enforcement
  is skipped, so members sign in with passwords; without `ai_platform` the platform AI plan is unavailable.
  Attendance device punches are part of attendance, not the API. With no licence at all the organisation is read only
  as above, and features are not switched off on top of that.
- Upgrades: `migrate` refuses to run a build released after a perpetual licence's updates date ("This version is
  newer than your licence covers."). Keep the previous image, or pass the renewal with `migrate --licence`.
- Suites: payroll (with salary, compensation and loans), recruitment, performance, projects (with timesheets and
  work plans), expenses, assets, helpdesk, travel, meals and learning (with skills). A role keeps its grants, but a
  permission of a suite the licence leaves out is ignored: its menus go away and its pages, self-service ones like
  payslips included, answer 404. Owners can still hand out roles that carry such grants. Everything else is core and
  always licensed. When a renewal (a newer version of the same licence) drops a suite, its pages, reads and reports
  keep working so old records stay reachable; changes stop.
- If the installation identity does not match its key, the app fails closed: only core permissions work and every
  suite, module and feature is off until the identity is restored.
- Modules: a module the licence leaves out is off whatever Settings → Modules says, and shows "Not in your plan"
  there. Its stored choice is kept, so it comes back as it was when the licence includes it again.
- Background jobs: for a restricted organisation the hourly lifecycle still runs exits, attendance, leave accrual,
  meals, referral rewards, swaps, chat, file text and retention, but skips reminders, celebrations, learning,
  attrition, meal bills and webhooks. Queued meal bill and webhook jobs are dropped. Its mail is limited to security
  mail: sign-in and password mail, invitations, and access, leaver and kiosk notices. Dropped jobs and skipped steps
  are logged as warnings.
- The supported production build is the Docker image. Its build runs `npm run release:prepare`, which removes the test
  key hook, and `npm run check:release`, which fails if any test key material is left. `npm run build` refuses to run
  until the hook is removed; tests use `npm run build:e2e`. `TEST_MODE`, the fixture route and `db:seed` work only
  with the test key preload that the dev and test scripts load.

## Licence portal

The licence portal is for vendor staff, not customers. It runs from the same image as a separate deployment with
`APP_ROLE=portal`, on its own host and its own database. It serves only `/portal/**`, and the app answers 404 there.

- Configuration: `APP_ROLE=portal`, `PORTAL_DATABASE_URL` (a database of its own; the portal needs no Redis or S3),
  `PORTAL_ENC_KEYS` (same `kid:base64(32 bytes)` format as `APP_ENC_KEYS`, a separate key), `ORIGIN` and `PORT`.
  Confirmation emails need `PORTAL_URL` (the portal's public address, https in production), `PORTAL_SMTP_URL` and
  `PORTAL_MAIL_FROM`; without them the confirmation button answers that mail is not set up. Run `npx tsx src/cli.ts portal-migrate` before the first start and after each upgrade.
- Signing keys: `PORTAL_LICENCE_KEYS=p1:/run/secrets/licence-p1.pem` names one or two licence private keys as
  `kid:path`, mounted as files and never baked into the image. Each kid must be a licence key the release trusts and
  each file must match it, or the portal refuses to sign. The host must run NTP: the portal refuses to sign when its
  clock is more than a minute away from the database clock, because `issued_at` feeds every install's clock floor.
- Key rotation: ship a release that trusts the new kid, then list both keys (`p1:...,p2:...`). Every licence is
  signed with both, so old and new installs accept it. Drop the old key once every install runs that release.
  Restart the portal after changing the key files.
- First admin: `PORTAL_URL=https://portal.example.com npx tsx src/cli.ts portal-staff-add --email you@vendor.com
  --name "Your Name" --roles admin` prints a setup link. It works once, for 24 hours.
- Setup: the link asks for a password (at least 10 characters) and a code from an authenticator app, then shows ten
  recovery codes once. Two-factor sign-in is required for every staff member.
- Sign in: email and password, then a 6-digit code or a recovery code. A code works once. Five wrong passwords or
  codes lock the account for 15 minutes; a locked account still answers "Wrong email or password." unless the
  password is right. One address gets 20 sign-in steps a minute across all accounts. Sessions last 12 hours.
- Roles: `issuer` issues trials, subscriptions and sandboxes; `approver` is the second person for perpetual, offline
  and large licences; `admin` manages staff and reads the audit log.
- Customers and licences (issuers): add the customer, then "Issue a licence" with the install's request code
  (Settings → Licence or `licence-info`; the portal checks the instance id against its key and shows the install's
  seats, organisations and release). Online trials, subscriptions and sandboxes of up to 500 seats are signed at
  once. Offline, perpetual, more than 500 seats and a clock reset wait for an approver other than the requester,
  who approves and signs, or rejects. A perpetual licence whose updates period ends before the install's release is
  refused, and a sandbox needs a signed subscription or perpetual licence and gets at most its current seats. An
  install holds one live licence: renew or change it, or revoke it before issuing another. A licence that would
  already be expired is refused.
- Renew or change: on the licence page, "Issue new version" keeps the licence id and install and bumps the version.
  A request code there must come from the same install. One version can wait for approval at a time. "Reset the
  install's clock floor" sets `clock_reset_at` to the signing time (instance licences only).
- Downloads: signed versions download as `licence-<id>-v<n>.hrmsl`; send the file to the customer, who installs it
  under Settings → Licence or with `licence-install`. Each signature (with the document hash and kids) and download
  is audited. One person signs at most 30 licences an hour.
- Revoke: stops new versions, approvals, downloads and activations, and rejects a waiting version. An offline
  install keeps its file until it expires; an online install keeps its lease until the lease ends. Signed versions
  and revoked licences cannot be changed or deleted in the database.
- Online activation: `PORTAL_LEASE_KEYS=e1:/run/secrets/lease-e1.pem` names one or two lease keys (lease class,
  same rules as licence keys). On the page of a signed online licence, "Create activation code" shows a code once;
  it works once within 7 days, for the install the licence is bound to. The app calls
  `POST /portal/api/v1/activate`, signed with the install's key; the portal checks the code, the licence (online,
  signed, not revoked) and the install, then signs a lease (sequence numbers rise per licence) and returns it with
  the latest licence version. A newer activation replaces the older one. One address gets 10 attempts a minute.
  Each code and activation is audited, and the page lists codes as not used yet, active, replaced or expired.
- Heartbeat: `POST /portal/api/v1/heartbeat` (signed like activation, 120 a minute per address) trades the install's
  one-use token for a new lease and token; a repeated request ID gets the same answer. A spent token from the same
  install marks a clone (`licence.clone_suspected`, audited); promotion is audited as `licence.clone_promoted`.
  A primary heartbeat from a new address returns `rebind_required` with a grace end fixed at the first sighting plus
  14 days (`licence.address_changed`); the page shows "New address … not confirmed".
- Confirmations: set the customer's contact email on the Customers page (issuers). On the licence page, "Email the
  contact to confirm the new address" or "…to confirm a restore" sends a one-time link, valid 72 hours, that only
  the newest email for that activation can use. The contact opens `/portal/confirm/<token>` without signing in and
  presses Confirm (20 a minute per address). A confirmed address becomes the activation's address; a confirmed
  restore promotes the suspected copy at its next heartbeat. A link for an address the server has since left is
  refused, and so is any link once the licence is revoked or the contact changes. A failed send keeps the earlier
  link working. Sends and confirmations are audited (`licence.confirmation_sent`, `licence.confirmed`).
- Moves: `POST /portal/api/v1/move` (signed by the new install, 10 a minute per address, one email an hour per
  licence) emails the contact a 72-hour link. Confirming creates a new licence bound to the new install with the
  latest signed terms unchanged (`moved_from` points to the old one, signed without staff, requester "the licence
  contact"), revokes the old licence and creates its activation code. More than four moves in 365 days per customer
  (sandboxes excluded) are refused (`move_limit`): issue a new licence from the new request code and revoke the old
  one instead. Both the request and the confirmation refuse an expired licence (`licence_expired`) and a new install
  that already has a live licence (`install_has_licence`). A later request does not cancel an earlier link; the first
  link confirmed moves the licence and the others stop working. Changing the customer's contact cancels open links.
- Portal restored from a backup: tokens are signed with a key derived from `PORTAL_ENC_KEYS`, so after a database
  restore the portal accepts a token it no longer has when the signature checks, the token is under 30 days old and
  newer than every token it remembers. It is accepted once (`licence.token_restored`) and lease sequence numbers
  continue above the install's last one. If a stale copy of the server came first, a newer token issued before the
  restore still wins and the stale copy is then treated as a copy. Keep `PORTAL_ENC_KEYS` (and retired keys) with the backup's secrets.
  Activation rows show last seen and seats. `PORTAL_REVOKED_KIDS=p0,e0` lists retired signing key IDs (up to 16)
  that every lease carries; installs stop trusting them.
- Staff (admins): add staff with roles and send them the setup link yourself; "Reset access" clears the password,
  authenticator and sessions and gives a new setup link; "Disable" ends their sessions and voids an unused setup
  link. You cannot disable yourself, and one active admin always stays. An admin can reset anyone, so the second
  person for licences is only as independent as the admins: keep admins few and read the audit log.
- Audit: every staff change, setup, sign-in, lockout and licence step writes an append-only audit row. Each row holds
  the hash of the one before and an HMAC made with `PORTAL_ENC_KEYS`, which never sits in the database, so an edit
  made directly in the database breaks the chain even when the hashes are recomputed. "Check the audit chain" on the
  audit page and `npx tsx src/cli.ts portal-audit-verify` (exit code 1 when broken) check it. Updates, deletes and
  truncates are refused. Keep retired keys in `PORTAL_ENC_KEYS`, or old rows no longer verify.

## Company sign-in (SSO)

An organisation's owner sets this up under Settings → Company sign-in. What they need from you and from their IT:

- The redirect address shown on that page, `${APP_URL}/sso/callback`. Register it in the Google Cloud OAuth client
  (Web application) or the Entra app registration (Web platform, ID tokens not needed; a client secret is). `APP_URL`
  must be the address people really use, over https.
- A DNS TXT record on each email domain, on the domain itself (`example.com`, not a subdomain), with the value shown
  on the page (`hrms-sso-verify=...`). "Check" looks it up from the app server, so the server needs outbound DNS.
- Redis: in-progress sign-ins live there for 10 minutes. With Redis down, company sign-in says it is unavailable and
  password sign-in keeps working.
- Outbound https to `accounts.google.com`/`oauth2.googleapis.com` or `login.microsoftonline.com`.

When company sign-in is required, the owner is never forced through it; turning "Require" on needs the owner's own
2FA, so the way back in is password plus 2FA. If the provider breaks, the owner signs in
with their password and turns "Require" off. Someone who joined through company sign-in has no password; they can
set one with "Forgot your password?". Unlinking under Account → Security, removing their membership or disabling the
user stops their company sign-in.

Provisioning (SCIM) uses the token from the same page and the base URL `${APP_URL}/api/scim/v2`; in Entra use
"Bearer token" as the secret token, in Okta "HTTP Header". A token is limited to 600 requests a minute, and an
address that sends 30 bad tokens in an hour is turned away for that hour. If the identity provider deactivates
someone by mistake, reactivating them there turns them back on; if HR disabled them, HR turns them back on under
Members. A leaked token: Replace or Revoke it on the page; the old one stops at once. Turning company sign-in off
does not stop provisioning; revoke the token for that.

## 1:1s and feedback

Turn on "1:1s and feedback" in Settings, Modules. A 1:1 can only be scheduled between an employee and their current
manager. People with `performance.manage` see 1:1s and their agenda and actions for the people in their scope; private
notes are only ever returned to their author and are excluded from the audit log. Feedback marked "manager and HR only"
is shown to people with `performance.review` or `performance.manage` over the subject, never to the subject. When an
ex-employee's access expires, their private notes, feedback requests and the feedback about them are deleted, and
feedback they gave shows as "Former employee". A 1:1 belongs to the employee: when their manager changes, the new
manager takes over their past 1:1s and open actions, and the old manager loses access. Feedback, feedback requests and
1:1 items are audited by row only, so their text never reaches the audit log.

## Skills and internal jobs

Turn on "Skills and internal jobs" in Settings, Modules. HR admins hold `skill.manage` for the catalogue; line managers
and department heads hold `skill.validate` for their team or department, and nobody can validate their own skill.
Removing a skill from the catalogue removes it from every employee and opening. On an opening, "Show on the internal
job board" lists it on Internal jobs while it is open; the description accepts a safe Markdown subset (bold, italic,
headings, lists and http(s) links; any HTML is shown as text). An internal applicant is a candidate with source
"internal" linked to their employee record; hiring them moves them to Hired without creating a second employee, so
update their department, designation and manager on their profile afterwards. Hiring a referred candidate from an
opening with a referral bonus creates a pending reward due on the join date plus "Referral bonus qualifying period"
(Settings, People). The nightly lifecycle job moves a pending reward to due once that date passes while the hire is
working, and voids it if the hire has left. Rewards are salary data: only the referrer and people with salary access
see them, and only `salary.update` can mark one paid or void it; nothing is added to payroll, so pay it in the next run
yourself.

## Knowledge base

Learn, Knowledge base (module `knowledge`, on by default). People with `kb.manage` (HR admin by default) add folders
(name, who can open it: everyone, a department and its sub-departments, or a branch) up to 4 levels deep and at most
200 in total, rename a folder or change who can open it, and delete a folder only when it is empty. A folder's parent
cannot be changed. A folder is open to a person only when it and every folder above it are open to them; drafts and
every folder are visible to managers. Articles have a title, a markdown body (at most 50,000 characters, rendered by
the in-house safe renderer: no HTML, no images, http(s) links only) and draft or published status, and can be moved
between folders. The top level also lists the active policies. Search looks in titles and text of the articles the
person can open and in active policy titles and summaries (2 to 80 characters, 50 results). The global search
provider `article` uses the same rules. The audit log keeps the title and status of articles but never the text. A
department or branch used by a folder cannot be deleted until the folder is changed.

## Learning

Turn on "Learning" in Settings, Modules. `course.manage` (HR admin) builds, publishes and assigns courses;
`course.report` (HR admin everywhere, department heads for their department, line managers for their team) sees the
training report at Learning, Training report, and can check a certificate code there. A course publishes only with at
least one lesson, questions on every quiz and a file on every file lesson; removing a lesson or question that a
published course needs is refused, and quiz or file lessons can be added only while the course is a draft. Removing a
lesson marks anyone who has now done every remaining lesson as passed. Quiz options are typed one per line with `*`
before each correct one; a question with more than one correct option needs all of them picked, and scores round down.
Course managers see the answer key on the course page, so a manager taking their own course sees it too. When someone
runs out of attempts (also when HR lowers the limit below what they used) the course shows them as "Out of attempts"
and HR can allow another try, which resets the unpassed quizzes only. A person is on a course once per cycle: the first
assignment that reaches them sets the due date, a later one only adds people not yet on it, and an assignment taking
over a passed self-enrolment sets its renewal date without a new notification. The days to finish must be shorter than
the renewal period. The daily lifecycle step `learning` (counter `learning_day`, once per tenant day) enrols people who
now match an assignment, opens a renewal cycle `due_in_days` before a passed course expires (the last certificate stays
downloadable meanwhile), and sends the 7 and 1 day reminders; a missed day does not resend them. Removing an assignment
deletes enrolments nobody started and keeps the rest as optional, without further renewals. Certificate codes are
derived from the server key ring (`keyedMac`), so they cannot be forged without it; a code is checked only inside its
own tenant and shows as expired after its renewal date. Archiving a course stops new progress but keeps passed
certificates downloadable.

## E-signature

Turn on "E-signature" in Settings, Modules. `signature.manage` (HR admin) creates requests at Signatures: a title, a PDF
up to 10 MB (checked by its header) and 1 to 90 days to sign, counted from when it is sent. Signers are added while the request
is a draft, up to 10, each email once; staff must have an active login. People sign strictly in the order added, and
only the current signer is invited: staff by notification and email, outside people by an email link to
`/sign/<token>`. Staff sign on the request page after confirming their password (10 minute window, the same one API keys
use). Outside signers ask for a 6 digit code by email; a code lasts 10 minutes, each signer gets at most 3 codes and 5
tries in total, a new code never resets the tries, and after 5 wrong tries the link is locked, so cancel and send a new
request. Wrong links count against the address (20 an hour), and each link allows 60 requests an hour. A link stops
working when the request is cancelled, declined, completed or expired, the module is off or the organisation is
suspended. Expiry is checked when someone opens or acts on the request; nothing runs on a schedule and no reminders go
out. "Resend invite" sends the current signer a fresh link (the old one stops working). A decline (with an optional
reason) ends the request and tells its creator. When the last signer signs, the certificate of completion is built
with each signer's details and the consent text they agreed to, stored as `<original key>-certificate`, its SHA-256 is
saved, and the creator is told. Cancelling closes every link, including the document link of someone who already
signed. Every step is in the audit log with actor kind `signature` (sent, invite_resent, code_sent, code_failed,
signed, declined, completed, cancelled); names, emails, IP addresses, browser details and typed names are kept out of
the audit log. For an offer letter (needs `recruitment.manage` to create and to send) pick the pending offer: the
candidate, who must have an email, is added first and cannot be removed, sending refuses an expired offer, and the
offer is marked accepted as soon as the candidate signs, through the normal offer rules, even if a later signer
declines. When HR accepts, declines or withdraws the offer on the offer page, its open signature request is
cancelled. Purging a candidate also deletes their offer's signature request and both files. The legal level is a
simple electronic signature with an audit trail, not a qualified one.

## Pay reviews

Finance, Pay reviews. `comp.manage` (restricted; payroll officer by default, never HR admin, who cannot read salaries)
starts a review with a name, the date the new salaries start and an optional guideline raise (0.01 to 100%), sets each
department's monthly budget, applies and closes it. Budgets and amounts are shown only to a `comp.manage` holder who can
also read every salary; a budget's use is the sum of proposed gross minus current gross, without changes finance
rejected, red when over (going over is allowed), and people without a department show as "No department".
`comp.propose` (line manager for their team, department head for their department) saves a raise of 0.01 to 100% with
a reason for anyone in scope who has a salary, except themselves. Anyone without `salary.read` for that person sees only
the percentage, never the amounts. The list shows 500 people; search by name for the rest. The proposed salary scales
BASIC and fixed earning lines by the raise, keeps `pct_basic` lines (they follow BASIC), leaves fixed deductions alone,
and solves BASIC so the gross lands on the target; the stored gross is the one the lines add up to.

"Apply proposals" needs `salary.update` as well and runs in one transaction: each proposal becomes a pending salary
change from the review's start date, made by the person applying, with the reason `<review>: <reason>`; finance
approves it in the usual place with the usual self-approval rule. A proposal is skipped and listed when it is the
applier's own raise, the person has left, already has a change waiting, joined after the start date, has a salary that
changed since the proposal (save it again), or has a salary starting on or after the review date. Skipped proposals
stay proposed, so apply again after fixing them. Applied proposals cannot be edited until finance rejects the change;
then the proposal can be saved again and re-applied. A closed review cannot be changed. Budgets and proposals are
readable in the database only with the salary flag, which `comp.propose` and `comp.manage` set, so an employee never
reads their own proposal. Increment letters are not generated; issue them from Letters after approval.

## Retention risk

Admin, Retention risk (module `analytics`, off by default). Viewing needs `analytics.read` (restricted, owner only by
default) plus `salary.read` and `performance.read` for everyone; anyone short of that gets 403. Scores live in
`attrition_scores`, readable in the database only with the salary flag, so no employee can read their own. The hourly
job rescores each tenant once a day (counter `attrition_day`), and opening the page does the same if today has not been
scored yet; it replaces every row, so a score always reflects that day's data. Employees who have left or not yet joined
are skipped. Factors and weights (capped at 100): on notice (status notice, or a resignation waiting for a decision that
was made after they joined) 40, no approved pay change in more than 18 months since the last one or the join date 20,
last finished review below 300 20, no finished review in the two most recent closed cycles that started after they
joined 10, more absent days in the last 90 than the median of people with the same manager 15, a manager change in the
last 6 months 15, under 1 year of service 15 or 1 to 2 years 10. High is 60 and above, medium 30 and above. Departments
and teams of fewer than 3 people show only their size, so the summary never gives away one person's score. Opening the
people list (500 at most, by department) writes an `attrition.people` entry to the audit log. The forecast per
department is today's headcount plus open openings times the fill rate (hires in the last 12 months over the headcount
of openings created in that time, at most 100%) minus today's headcount times the attrition rate of the last 12 months.
Surveys are not used.

## Travel and per diem

Off by default; turn on "Travel and per diem" in Settings, Modules. My work, Travel. `travel.request` (every employee)
asks for a trip: purpose (1 to 200), country and optional city (1 to 60), leave and return dates (2000 to 2099, not
in the past, return on or after leave), estimated cost and an optional advance no larger than the cost. The request
goes to the same approver chain as leave: the manager, else the department head, else anyone with `travel.approve` or
`travel.manage` for all; `travel.approve` is seeded to line managers (team) and department heads (department), and
nobody decides their own trip unless single-admin approval is on. Only a waiting trip can be cancelled.

Approving a trip with an advance creates a salary advance (one instalment, from the month of the return date or the
current month if later, reason `Travel advance: <purpose>`) waiting in Loans for `loan.approve`; the trip is approved
only if that works, so a person with a loan or advance already waiting cannot have an advance trip approved until
finance decides it. `travel.manage` (HR admin) adds and removes per diem rates: one per country, or per country and
city, case and spaces ignored, at most 500, amounts entered in the company currency (convert foreign rates yourself).
Per diem guidance is the city rate, else the country rate, times the days including both travel days. A claim can be
linked to the claimant's own approved trip while the module is on; settlement is the sum of linked claims that are not
rejected or cancelled minus the advance, unless finance rejected or cancelled it. `travel.read` (HR admin, finance)
lists everyone's decided trips in scope with the same figures. Per diem is guidance only; nothing is paid
automatically.

## Forms, checklists and tasks

Off by default; turn on "Forms and checklists" in Settings, Modules. My work, Forms. `form.manage` (HR admin) creates a
form (title 1 to 120, description up to 1000) and adds up to 30 questions while it is a draft: text (up to 2000
characters), number (up to 10 digits and 4 decimals), date, one choice or several choices (2 to 20 choices of up to 100
characters), yes or no, photo (PNG, JPEG or WEBP), file (PDF or image) or read and confirm; at most 5 photo or file
questions. A draft with at least one question can be published, after which its questions are fixed; only a draft can
be deleted, and a published form can be archived, which hides it from everyone who has to fill it.

A published form is assigned to everyone, a department and its sub-departments, a branch, or one person who has not
left, once, every day or every week on a chosen weekday, from a start date that is not in the past to an optional end
date, at most 50 live (not yet ended) assignments per form. A once assignment is filled once; a daily one once per day;
a weekly one once per week, counted from the chosen weekday, with the start date opening the first part week. Each
person sends a form once per period, even when several assignments reach them. A yes or no question is answered with
Yes or No; when required, one of them must be picked. Ending an assignment nobody has sent yet that starts today or later
deletes it; otherwise it ends yesterday (or on its start day), so it stops being due at once and the answers stay. Files
share the 10 MB and 5 file limit of other attachments. The location is only sent when the person taps "Add my location".

The hourly lifecycle job sends the reminder in the company time zone at the chosen hour to everyone who has not sent the
current period, once per person and form: daily forms every day, once forms on each of their first 7 days, and weekly
forms on the weekday and on the start date (category `forms`). Answers
are read on the form page by `form.manage` and `form.read` within scope (department heads: department, line managers:
team, HR admin: all); attached files open for the person who sent them and for those readers.

Tasks: anyone can give a task (title up to 200, details up to 2000, optional due date not in the past) to themselves or
to someone in their `employee.read` scope who has not left; the assignee is notified (category `tasks`). The assignee or
the creator marks it done or reopens it, only the creator deletes it, and done tasks drop off after 30 days.

## Home dashboard

The organisation home page (`/t/<slug>`) shows the day's cards and, below them, charts grouped as You, Your team,
People, Attendance and leave, Hiring, Money and Projects. Windows are fixed: 14 days for own hours, the leave year
for own leave, today and 8 weeks for the team, 12 months for headcount and payroll, 30 days for attendance, the
current month for leave, expenses and meals, 90 days for hiring and 4 weeks for utilisation. Detailed filters stay
on the Reports page. A chart shows only with its permission (`attendance.punch`, `leave.request`, `leave.approve`
with `attendance.read`, or the matching `report.*`), so a suite the licence leaves out hides its charts. Rows follow
the same scope as the report; payroll months are built in the payroll report's own context, so groups under 5
people stay hidden for viewers below company scope. Chart.js loads only in the browser, when a chart is shown.

## Me page

Workspace, Me, for every member. Details shows the linked employee record (name, code, work email, phone, department,
designation, branch, manager, join date, status) and, for members with `employee.read`, links to the full profile, where edits and change requests follow
the existing rules; a member with no employee record sees a note instead. Payslips repeats the paid payslip list.
My requests lists the latest 20 of each of the person's own leave requests, attendance requests, expense claims, loans
and advances, and help desk tickets, plus trips and form submissions while those modules are on, newest first, each
linking to its module page; a group only shows when the member holds a permission that opens that page. Activity lists the person's own `audit_log` rows, 50 a page, newest first (an unknown or stale page link starts
again from the newest): the time in the company time zone, a
label for the table and the operation or event. Values are never read. Only user-facing tables are listed: leave,
attendance and expense requests, loans, trips, tickets and replies, form submissions, tasks, change requests, kudos,
announcement comments, files, policies and acknowledgements, letters, documents, signatures and employee records.
Survey, suggestion, salary and payroll tables never appear. The `audit_log_actor_idx` index (tenant, actor, time, id)
serves the page; nothing on it writes.

## Careers page

Turn on "Careers page" in Settings, Modules, then set "Who can see it" on an opening to "Public careers page" (or "Job
board and careers page" with the talent module on). The link is `/careers/<tenant slug>/<careers link>`; a blank link is
made from the title (with `-2`, `-3` added when it is taken, and `job` for a title with no Latin letters), a link typed
by hand must be free, and an opening that leaves the careers page drops its link. Only open openings are listed; put an
opening on hold or close it to take it down at once. The page is anonymous: limits are five applications per IP per
opening an hour, 200 per opening and 1000 per tenant a day (Redis keys `rl:careers_ip`, `rl:careers_opening`,
`rl:careers_tenant`; delete a key to lift a limit early). Bot submissions (honeypot filled, form sent in under 3 seconds
or with a missing, forged or day-old token) and repeat emails get the normal thank-you page and store nothing. CVs are
checked for a PDF header only; they are not scanned for malware, so open them with care. Only their text layer is read
for search: a scanned CV is never sent to OCR, so visitors cannot spend the AI budget. The IP limit needs the real
client address, so set `ADDRESS_HEADER` behind a proxy or every visitor shares one bucket. Nothing is emailed to the
address an applicant types. Applicants are kept under the candidate retention setting (People) and purged with other
candidates; the page names the legal name and address from Settings as the contact for deletion requests, so delete the
candidate by hand when one arrives.

## Kudos and comments

HR admins hold `kudos.moderate` and `announcement.manage`, which let them hide kudos and comments; hidden items stay
visible to moderators, marked hidden, and can be shown again. Company values for kudos are edited on the Kudos page.
Comments and reactions are allowed only while the announcement is live and only for its audience; a comment that
mentions someone outside the audience is refused. When an ex-employee's access expires, the same run that removes
survey data anonymises their kudos and comments and deletes their reactions, mentions and received kudos.

## Chat

Off by default; turn on "Chat" in Settings, Modules. Communicate, Chat. Every active member can use it; `chat.moderate`
(HR admin and owner) receives reports. Synced channels (department, branch, open project, joining month) are rebuilt
set-based by the hourly job and whenever a chat page opens, at most once every 30 seconds per tenant (Redis key
`chat-sync`). Between rebuilds every read, write, file download and search checks the person's current department,
branch, project or joining month, so moving someone takes their access away at once; being added shows up on the next
rebuild. A deleted department or branch, or a closed project, archives its channel: it becomes read only for the
people in it at that moment and reopens if the project reopens. Joining-month channels hold that month's joiners plus
active owners and HR admins, and are archived 90 days after the month ends. Members whose membership or user is no
longer active are removed from every conversation; a direct message with them stays readable but read only, and both
people are back in it once access returns. `chat_messages` is excluded from the audit log; reports write `chat.report`
with the channel, the message id and its first 200 characters, and a person reports a message once. Channel names
cannot hold line breaks, tabs or invisible characters, and messages cannot hold control or text-direction characters.
Limits: 30 messages a minute, 10 new conversations and 10 reports an hour per person; a conversation page lists at
most 500 people. When ex-employee access expires, the same run removes the person from every conversation, clears
their authorship (shown as "Former employee") and strips them from mentions.

Threads are one level deep (`chat_messages.parent_id`); a reply needs a live parent in the same conversation that the
person can see, and the parent's author is notified unless mentioned. Reactions (`chat_reactions`, excluded from the
audit log) toggle one of 8 fixed emoji, 60 a minute per person. Authors edit for 15 minutes; the first text is kept in
`original_body`. Removing sets `deleted_at` and `deleted_by_user_id` and keeps the text for export; a removal by
someone other than the author writes `chat.remove`. Channel admins (not in direct messages) and `chat.moderate` holders
remove messages in channels they can read. Reports live in `chat_reports` (one per person and message, audited); the
queue at Chat, Reports shows the first 500 characters of each reported message and its conversation name, never the
rest of a direct message or private channel. Removing or dismissing resolves every open report on that message
(`chat.dismiss` for dismissals), and an author removing their own message resolves them too.

Compliance export (Chat, Compliance export) needs `chat.export` with scope all, which is restricted and held only by
the owner role by default; grant it to a second person through a custom role so requests can be approved. A request
holds a reason (10 to 500 characters), 1 to 50 people (any membership status) and a period of up to 366 days in the
organisation's time zone; 5 requests an hour per person. Another holder approves or rejects it within 7 days; nobody
can approve their own. Only the requester downloads the CSV, for 7 days after approval: every message the people
wrote in the period in any conversation, with the channel, reply parent, edit and removal times, the current text and
the first text, at most 50,000 rows. Requests and decisions are audited rows in `chat_exports`, and each download
writes `chat.export` with the row count. Messages whose author was cleared by the ex-employee run are not exported.

Record discussions are `chat_channels` rows of kind `record` with exactly one of `ticket_id`, `project_id`,
`candidate_id` or `expense_claim_id` set (a check enforces it) and a cascading foreign key, so deleting the record,
including the candidate purge, deletes the discussion. They have no members, so they never appear in the chat list,
chat pages, search or the live stream. Each record type decides who may read and write from the record's own access:
tickets use helpdesk visibility minus the requester, projects use `project.read`, candidates need `recruitment.read`
and hide the discussion from a candidate who is staff, and expense claims allow the claimant plus `expense.approve` or
`expense.pay` scope over the claimant. The page shows the latest 50 messages; posting shares the 30 a minute chat
limit. A post notifies the 10 most recent other writers plus the ticket assignee or the claimant, after checking each
of them against the record's rules again, so people who lost access are skipped. Authors remove their own messages;
`chat.moderate` holders (scope all) who can open the record remove anyone's, which writes `chat.remove`. Approvers and
payers keep access to a claim's discussion after it is decided. The compliance export includes these messages, with
the record key (for example `expense:<id>`) as the channel name.

Live updates use Server-Sent Events at `GET /t/<slug>/chat/stream`. An event carries only the channel id and the message
time (as the event id); the page then reloads its data through the normal permission checks. Streams hold no database
connection: each app process keeps one Redis subscriber on the `<REDIS_PREFIX>:live` channel and fans events out to its
streams. A message reaches the people seated in the channel; creating, joining, leaving or adding people to a channel
updates open streams at once, and moves made by the HR sync show up within 20 seconds. Every 20 seconds one query per
process checks each stream's session, user, membership and organisation, and one query per organisation checks the
module and refreshes channel lists; streams that fail are ended. Signing out, password change, membership disable, exit
and organisation suspend publish a close message that ends the affected streams at once; a two-factor change does not.
Every stream gets an event id when it opens. A reconnect sends `Last-Event-ID` and gets the channels with messages from
30 seconds before that id (at most 24 hours back); a reconnecting Redis subscriber ends its streams so they reconnect
and replay. A client that stops reading is cut off once 100 events wait for it. Each person may hold 5 streams (Redis
key `chat-streams:<membership>`, kept for 60 seconds), a sixth gets 429. Responses send `cache-control: no-store` and
`x-accel-buffering: no`, and the browser waits a random 2 to 10 seconds before reconnecting. Proxies in front of the app
must not buffer or time out this path within 30 seconds. Streams are left out of `hrms_http_request_duration_seconds`
and are closed on SIGTERM.

## Surveys

Anonymous answers cannot be traced back to a person, even with database access: there is no person, time or
response id on `survey_answers`, and `survey_participation` and `survey_answers` are excluded from the audit log.
After each anonymous answer the participation rows of that survey are rewritten in random order, so row versions
do not pair a person with an answer; the old row versions stay on disk until autovacuum removes them. Errors while
saving answers are logged without the answer values. Do not add a join, a trigger or a log line that links the
two. A survey cannot be edited once saved; delete it and
create it again. Results of an anonymous survey stay hidden until it closes and has at least its group size of
answers. Suggestions show to HR only once five are waiting. When an ex-employee's access expires, their
participation rows and named answers are deleted; anonymous answers stay. Deleting a department or branch deletes
the surveys sent to it.

## Health and monitoring

- `GET /healthz`: process is up.
- `GET /readyz`: Postgres, Redis and MinIO reachable (503 otherwise). Use this for load balancer checks.
- `GET /metrics`: Prometheus metrics, `Authorization: Bearer $METRICS_TOKEN`.
- Logs are JSON (pino) on stdout. Postgres logs statements slower than 500 ms.

## Scheduled work

The worker registers one hourly job (minute 5). For each active tenant it, in order: completes exits whose last day
has passed and ends expired ex-employee access, accrues leave, recomputes attendance days, prepares and locks meal
days, retries stuck meal bill emails, purges candidate data past retention, queues webhook deliveries stuck for
more than 10 minutes again, deletes deliveries older than 30 days, rescores retention risk once a day and brings chat
channels in step with HR data. Each step picks up whatever is due, so a missed hour is caught up by the next one.

## Deploy

1. Build the image.
2. Run `migrate` to completion (migrations are forward only; take a backup first).
3. Roll `app` and `worker`. Both stop cleanly on SIGTERM.

Behind a reverse proxy, set `ADDRESS_HEADER=X-Forwarded-For` and `XFF_DEPTH` to the number of proxies in front of the
app. Without them every request appears to come from the proxy, so all clients share one login and reset rate-limit
bucket. Never set them when the app is reachable directly, or clients can choose their own address.

If Redis is down, sign-in, password reset and 2FA refuse requests rather than run without limits. Saves and downloads
keep working with limits counted in each app process's memory and log `redis rate limit unavailable; counting in memory`,
so with several app processes a user can briefly get that many times the normal allowance.
The attendance kiosk also refuses PINs while Redis is down, because its lockouts live there. Staff can still punch
from their phones. Kiosk PINs are keyed with `APP_ENC_KEYS`; keep retired keys in the ring after a rotation or every
kiosk PIN made with them stops matching and has to be set again.

API keys (`/api/v1`) are limited to 600 requests a minute each, and an address that sends 30 bad keys in an hour is
refused for an hour; with Redis down both limits are counted in each app process's memory. That per-address limit is
another reason to set `ADDRESS_HEADER` behind a proxy. To cut off an integration at once, revoke its key under
Settings → API keys; changing the creator's password or disabling them also stops every key they made.

Attendance devices post to `/api/v1/punches` with their own key, limited to 60 requests a minute each, and bad keys
count toward the same 30-an-hour address limit as API keys; a working device key keeps working from a blocked
address, so one reader with an old key does not stop the others behind the same router. To cut off a lost or stolen reader, switch it off under
Settings → Attendance devices; to replace its key, make a new key there and enter it on the reader. Punches older
than 31 days are refused, so a reader that was offline longer needs its punches imported by CSV. Check "Punches to
check" on that page after each payroll approval.

Webhooks go out from the worker's `webhooks` queue. The worker must be able to reach the internet on port 443; it
refuses private and loopback addresses on purpose, so an endpoint on your own network will not work. A delivery that
fails is tried again after 1 minute, 5 and 30 minutes, then 2, 6, 12 and 24 hours. An endpoint that fails 50 times in
a row turns itself off and notifies everyone with `api.manage`; fix the receiver, then turn it back on under
Settings → Webhooks. The signing secret is encrypted with `APP_ENC_KEYS`, so keep retired keys in the ring after a
rotation.

## Backup and restore

```bash
docker compose exec -T postgres pg_dump -U hrms_owner -Fc hrms > hrms-$(date +%F).dump
docker compose exec -T postgres pg_restore -U hrms_owner -d hrms --clean --if-exists < hrms-YYYY-MM-DD.dump
mc mirror local/hrms ./hrms-files      # MinIO bucket (configure `mc alias set local ...` first)
```

Back up Postgres and the MinIO bucket together; files are referenced by key from the database. Redis holds only queues, counters, a
session cache and in-progress sign-ins: losing it drops unsent mail jobs and half-finished logins, never records.

Restoring production onto the same server (old server gone): restore the database and bucket with the same
`APP_ENC_KEYS`, run `migrate`, start the app. The installation keeps its identity and licences. An online licence's
next heartbeat sends an older token, so the portal treats it as a copy for up to 48 hours (see Licence); ask the
vendor for a restore confirmation email to take over at once.

Restoring onto a new server or a fresh database: the identity changes (fresh database) or stays (restored database,
new machine). With a new identity use "Move a licence to this server" (see Licence); with a kept identity and a new
`APP_URL`, confirm the new address.

Staging refresh (a copy of production for testing): restore the production dump into the staging database with
production's `APP_ENC_KEYS` (encrypted fields and the identity key need them), then, before the staging app or worker
starts (a running process keeps the old identity until restarted):

```bash
npm run cli -- licence-info                                            # note the instance id (still production's)
npm run cli -- licence-rebind --new-identity --confirm <that instance id>
```

This gives the copy its own key pair, removes the copied licences and the online lease (so staging never presents
production's token), and prints the new request code. Ask the vendor for a `sandbox` licence for that code and install
it. Production keeps working; sandbox licences never count against moves. Running it on production by mistake takes
production off its licence until the vendor moves it back, which is why it needs the current id.

## Rotating secrets

- Encryption key: prepend a new `kid:key` to `APP_ENC_KEYS` and restart. Keep the old key in the list until nothing
  encrypted with it remains; the installation identity key stays encrypted with the key that was active at the first
  `migrate`.
- Database passwords: change `HRMS_APP_DB_PASSWORD` / `HRMS_AUTH_DB_PASSWORD`, run `migrate`, restart app and worker.

## Tests

```bash
npm test                 # unit
npm run test:int         # integration, against the local Postgres/Redis/MinIO
npm run test:e2e         # Playwright; builds the app and starts a worker
```

## Troubleshooting

| Symptom                              | Check                                                                    |
| ------------------------------------ | ------------------------------------------------------------------------ |
| Startup fails "Invalid environment"  | The message names the variable.                                          |
| `/readyz` 503                        | The JSON body says which dependency is down.                             |
| No emails                            | Worker running? Mailpit (dev) or SMTP reachable? Failed jobs in Redis.   |
| User sees "permission" errors        | Their roles under Users; role grants under Roles.                        |
| 429 responses                        | Rate limit hit; limits are the `RL_*` variables.                         |
