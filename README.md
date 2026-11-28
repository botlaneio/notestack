# NoteStack
The frontend for NoteStack, a Vedanta Ventures study-material store for English-medium Karnataka SSLC Class 10 Mathematics, Science and Social Science.

## Stack
- Next.js 16.4.6, App Router, React 19
- TypeScript app shell, metadata and catalogue model; migrated storefront component in JSX
- Meta Astryx core + Neutral theme 0.7.16, themed for NoteStack
- CSS, original SVG subject-pack artwork, downloadable sample PDFs

## Development
Node >=20.9.0 and npm are required.

```sh
npm install
npm run dev
```

Open http://localhost:3000. `npm run build` creates the normal Next.js production application; `npm start` serves it. `npm run build:static` exports the current frontend to `out/` for static hosting. The export is only for the current frontend: server routes, authentication and payment integrations will need a Next.js runtime when added.

## Checks
```sh
npm test
npm run typecheck
npm run build
```

## Project structure
- `src/app/`: server-rendered routes, layouts, metadata, Astryx providers and global CSS
- `src/components/`: storefront interactions and shared brand component
- `src/data/`: catalogue and sample content, ready to replace with a content source
- `src/lib/`: catalogue model and cart pricing/validation
- `public/notestack/`: brand and subject-pack SVGs
- `public/samples/`: free sample PDFs
- `tests/`: cart validation and bundle-pricing tests

## Current scope
This is the actual prelaunch storefront frontend. Search, subject filters, saved packs, product details, interactive sample notes, downloads and a persistent bag are implemented. Browser state loads after hydration to avoid server/client markup mismatches.

Orders are not yet open. The simulated checkout, fake order success and demo library have been removed. `/checkout` is an ordering-information page until real checkout is connected. No payment, login, purchase history or paid-file access backend has been implemented. Pricing, final pack contents and delivery format are still business decisions. Content has been reviewed and approved by a teacher.

Cloudflare hosting is configured for `notestack.shop`; DNS activation is pending the registrar nameserver change. The existing Sites deployment is separate. Browser QA is unavailable in this environment; build, typechecking and data/business-rule checks are used.

## Accounts and sign-in
Students can create an account, sign in, sign out and manage their devices. The account service is a Cloudflare Worker (`cloudflare/src/`) in front of the static site; only `/api/*` requests reach it.

- Storage: Cloudflare D1 database `notestack-accounts`, created on first deploy. Tables are created automatically on the first request (`SCHEMA` in `cloudflare/src/auth.ts`).
- Passwords: PBKDF2-SHA256, 100,000 iterations, per-user salt. Plain passwords are never stored or logged.
- Sessions: a random 256-bit token in an `HttpOnly`, `Secure`, `SameSite=Lax` cookie (`ns_session`), stored only as a SHA-256 hash, valid 30 days.
- Sharing limit: each account can be signed in on 2 devices (`MAX_DEVICES`). A third sign-in signs out the least recently used device, which is told why. Students can see and remove devices on `/account/`. Lesson pages show the signed-in student's name and email.
- Abuse protection: 8 failed sign-ins for an email within 15 minutes locks that email for 15 minutes. State-changing requests must be same-origin JSON.
- Owned subjects: the `entitlements` table maps users to products: `mathematics`, `science`, `social-science`, or `core-collection` (all three). `/api/auth/session` returns the subjects a student owns, with the full pack expanded, and `/account/` shows each owned subject as its own book linking to its lessons. Razorpay payments insert rows here with source `razorpay` (see Payments below). To grant a pack by hand, run this in the Cloudflare dashboard D1 console for `notestack-accounts`: `INSERT INTO entitlements (user_id, product_id, source, created_at) SELECT id, 'core-collection', 'manual', unixepoch()*1000 FROM users WHERE email = 'student@example.com';`
- Password reset: `/forgot-password/` emails a one-time link (valid 30 minutes, newest link only, at most 3 per hour) through Resend. `/reset-password/` sets the new password, signs out every device and signs in the current one. The response never reveals whether an email has an account. Needs the `RESEND_API_KEY` secret (`cd cloudflare && npx cf workers secrets update RESEND_API_KEY`); without it the page says reset is unavailable. The sender is `EMAIL_FROM` in `cloudflare/cloudflare.config.ts`.
- Lesson lock: the Worker checks every `/learn/<subject>/<chapter>/` request. Students who own the subject (or the full pack) get the page; everyone else is sent to `/unlock/`. Each subject's chapter list and first chapter stay free (`FREE_CHAPTERS` in `cloudflare/src/auth.ts`). Lesson text is also inside the site's JavaScript files, so this stops sharing and casual access but not someone digging through those files.
- House account: emails in `ADMIN_EMAILS` (`cloudflare/cloudflare.config.ts`, currently admin@botlane.io) open every subject, have no device limit, and can use `/admin/` to find students, unlock or remove packs, and sign them out. Admin powers need the email to be confirmed. Unlocking a pack emails the student.
- Email confirmation: sign-up emails a confirmation link (`/verify-email/`, valid 48 hours, at most 3 per hour). The account page asks unconfirmed students to confirm and can resend the link. A password reset also confirms the email.
- Change password: on `/account/`. Needs the current password and signs out every other device.
- Progress: lesson pages record the last chapter opened and let students mark a chapter done. `/account/` shows "Continue where you left off" and chapters done per subject. Saved per account, so it follows the student across devices.
- Flashcards: every chapter has a deck at `/learn/<subject>/<chapter>/flashcards/`, generated at build time from the chapter's guided lesson (`src/lib/flashcards.ts`: summary points become key-idea cards, checkpoints become question cards). The lesson lock covers these pages, so the first deck in each subject is free. `/flashcards/` lists every deck with titles and counts only. Card text reaches the browser only through its chapter page; `tests/flashcards.test.mjs` fails if a browser component imports the deck module. "Know it / still learning" saves in the browser and, when signed in, to the account (`flashcard_progress` table, `GET/POST /api/flashcards`).
- Past board papers: the official KSEAB SSLC papers (English medium, version A) for 2022, 2024 and 2025 live in `src/lib/board-papers/*.json`, one file per paper, with every question, OR choice, marks, a chapter tag (`ch`) and a worked answer (`sol`). KSEAB has not published 2023 or 2026, so those years are left out on purpose; do not fill them from other sites. Questions on topics outside the current syllabus carry `syllabusNote` (shown only in the full paper); topics that are not course chapters have `ch: null` and a `topic`. Each chapter has an "Asked in board exams" tab at `/learn/<subject>/<chapter>/board/`, and each paper is a timed mock test at `/learn/<subject>/board-papers/<paper>/` (multiple choice marked automatically, written answers self-marked, saved in the browser). Both sit under the lesson lock: chapter questions follow the chapter (first chapter free) and full papers need the subject. `/board-papers/` lists papers and per-chapter counts only. `tests/board-papers.test.mjs` checks the marks add up, the tags are real chapters, and that no browser component imports the paper data.
- Not yet: phone OTP and account deletion.

API: `POST /api/auth/sign-up`, `POST /api/auth/sign-in`, `POST /api/auth/sign-out`, `POST /api/auth/forgot-password`, `POST /api/auth/reset-password`, `POST /api/auth/verify-email`, `POST /api/auth/resend-verification`, `POST /api/auth/change-password`, `GET /api/auth/session`, `DELETE /api/auth/devices/:id`, `POST /api/progress`, and for admins `GET /api/admin/users?q=`, `POST /api/admin/grant`, `POST /api/admin/revoke`, `POST /api/admin/sign-out`. Payments: `POST /api/payments/order`, `POST /api/payments/verify`, `POST /api/payments/failed`, `GET /api/payments/history`, and `POST /api/payments/razorpay-webhook` (server to server).

## Payments (Razorpay)
Students pay on `/checkout/` (from the bag, or `/checkout/?items=science` from a locked chapter). Code: `cloudflare/src/payments.ts` (server), `src/lib/payments-client.ts` and `src/components/checkout-view.tsx` (browser).

1. The browser sends only which subjects it wants. The Worker drops subjects the student already owns, prices the rest (`PRICES_INR`: ₹399 each, all three = `core-collection` at ₹999) and creates a Razorpay order for that amount. An unpaid order for the same packs is reused for 30 minutes.
2. Razorpay Checkout opens with that order. On success the browser sends the payment ID and signature to `/api/payments/verify`, which checks the HMAC-SHA256 signature with `RAZORPAY_KEY_SECRET` and unlocks the packs.
3. Backup path: the `payment.captured` / `order.paid` webhook at `/api/payments/razorpay-webhook` checks `X-Razorpay-Signature` against the raw body with `RAZORPAY_WEBHOOK_SECRET`, checks the amount and currency against the order, and unlocks the same way. This covers students who close the tab right after paying.
4. Unlocking is idempotent: grants are `INSERT OR IGNORE` into `entitlements` (source `razorpay`, reference = payment ID) and only the first confirmation flips the order to `paid` and emails the receipt. Duplicate callbacks and webhook retries change nothing.
5. Failed and cancelled attempts are noted on the order (`last_error`); the student can retry the same order.

Tables (created automatically with the rest of `SCHEMA`): `payment_orders` (one row per order: products, amount in paise, status `created`/`paid`, payment ID, how it was confirmed) and `payment_events` (every verified webhook and its outcome). Look up a student's payments in the D1 console: `SELECT * FROM payment_orders WHERE user_id = (SELECT id FROM users WHERE email = 'student@example.com');`

Secrets (never in code): `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`. Set each with `cd cloudflare; npx cf workers secrets update <NAME>`. Without the keys, checkout says payment is not open yet. Webhook: Razorpay Dashboard > Webhooks > Add, URL `https://notestack.shop/api/payments/razorpay-webhook`, events `payment.captured`, `order.paid`, `payment.failed`, and the same secret as `RAZORPAY_WEBHOOK_SECRET`. Test with test-mode keys (`rzp_test_…`) first; test mode has its own webhook list. For local testing put the three values in `cloudflare/.dev.vars` (git-ignored) and use the Worker preview below, not `npm run dev`.

Stacksy (voice study buddy): a floating Flashcard Friend with a mic badge in the bottom-right corner of every page (except `/admin/` and `/checkout/`). Students tap it and talk; tapping again hangs up, and a small button mutes the mic. Stacksy is an ElevenLabs voice agent ("Stacksy – NoteStack study buddy", Alisha voice, Gemini model, 10-minute calls) set up in the ElevenLabs dashboard; its id is `STACKSY_AGENT_ID` in `cloudflare/cloudflare.config.ts`. The browser calls `POST /api/stacksy/voice`; the Worker (`cloudflare/src/stacksy.ts`) checks the daily limit and returns a one-call token, so the ElevenLabs key never reaches the browser. Needs the `ELEVENLABS_API_KEY` secret (`cd cloudflare; npx cf workers secrets update ELEVENLABS_API_KEY`); without it Stacksy says it is resting. Stacksy can open pages during a call with its `navigate_to_page` tool (`src/lib/stacksy-pages.ts` decides which pages exist and which chapters the student can open), and because it lives in the root layout the call keeps going across pages. Daily limits (D1 table `stacksy_usage`): 2 calls for visitors (per network address), 6 for signed-in students, 20 for students who own a subject, unlimited for admins. Failed calls are not counted. In plain `npm run dev` the button shows, but calls need the Worker.

Stacksy's blackboard: when a student says they don't understand or asks Stacksy to explain, he opens a classroom chalkboard over the page (`src/components/stacksy/stacksy-board.tsx`) and writes each step in chalk just before he says it, with simple chalk diagrams (right triangle, triangle, circle, number line, fraction bar, parallel lines). He does this through three ElevenLabs client tools, `blackboard_open`, `blackboard_write` and `blackboard_close`, which are set up on the agent; `src/lib/stacksy-board.ts` cleans what he writes. The board stays open after the call so the student can read it, and the X button or Escape closes it (Stacksy is told when the student closes it).

Local testing of accounts needs the Worker, not `npm run dev`: run `npm run build:cloudflare`, then `npx vite preview --config cloudflare/vite.config.ts` and open the printed URL. `npm run dev` still works for content pages; sign-in there reports that accounts are unavailable.


## Cloudflare deployment

Cloudflare Workers Static Assets serves the Next.js static export, and the Worker in `cloudflare/src/worker.ts` handles `/api/*` (accounts). No payment backend exists yet.

```sh
npm ci
npm run build:cloudflare
npm run deploy:cloudflare
```

The Cloudflare Vite build copies `out/` without transforming Next's output. Configuration lives in `cloudflare/`; `cf deploy --prebuilt` deploys the validated build. Local deployment requires `cf auth login` or `CLOUDFLARE_API_TOKEN`. Never commit credentials.

Workers Builds is connected to `botlaneio/notestack`, with production builds on `main`. Build command: `npm run build:cloudflare`; deploy command: `npm run deploy:cloudflare`. It uses the existing account build token.

The Cloudflare zone is on the Free plan. At Hostinger, change the domain's nameservers to `eoin.ns.cloudflare.com` and `nova.ns.cloudflare.com` after ensuring any existing mail/verification DNS records are copied. The Cloudflare zone initially contained no records; the Worker custom domain is configured automatically. Nameserver changes and certificate activation can take time.

When server routes, real authentication or payments are added, revisit the static export hosting choice.


## Guided Maths chapters
`/learn/maths/` lists fourteen interactive guided chapters linked from the homepage. The existing `/learn/maths/real-numbers/` URL and saved progress remain supported.

- Real Numbers: 30 guided checks, a prime-factor explorer, all 21 textbook exercise subparts, 5 additional written theorem/example tasks, an independent chapter check and a source coverage map.
- Polynomials: 18 guided checks, graph zeroes and quadratic/cubic coefficient relationships.
- Pair of Linear Equations in Two Variables: 19 guided checks, three graph cases, substitution and elimination.
- Quadratic Equations: 19 guided checks, factorisation and discriminant/root exploration.
- Arithmetic Progressions: 21 guided checks, a sequence builder, nth terms and sums.
- Triangles: 21 guided checks, similar figures, BPT and its converse, similarity criteria and a parallel-cut explorer.
- Coordinate Geometry: 21 guided checks, distances, internal division, midpoint and two coordinate explorers.

Every chapter has worked explanations, two hints per check, retries, simpler wording and a revision recap. Content coverage was checked against the user-supplied KTBS Maths Part 1 and Part 2 2026–27 PDFs; explanations and practice are original and teacher-approved. The PDF is not included in the published assets.

Progress saves separately per chapter in one browser. It is not account-based or synced across devices. The shared lesson player preserves the Chapter 1 storage key and validates restored state against each chapter’s question set.


### Real Numbers source coverage
The `/learn/maths/real-numbers/` workspace now has guided learning, `/practice/`, `/check/` and `/coverage/` modes. All Chapter 1 sections, theorem statements, seven worked examples and 21 exercise subparts are explicitly mapped in `docs/research/REAL-NUMBERS-COMPLETE-COVERAGE.md`. Calculations are checked; proof drafts are saved and explicitly self-reviewed against models, not automatically graded as correct. Legacy guided progress is migrated by question ID, and inserting new checkpoints does not grant completion of the new material. Chapters 2–7 now use the same four-mode workspace; see `docs/research/CHAPTERS-2-7-COMPLETE-COVERAGE.md` for the per-item inventory and assessment boundaries.

### Chapters 2–7 expanded practice
All six chapters include `/practice/`, `/coverage/` and `/check/` routes, mapping 257 exercise subparts and 67 foundation/worked-example activities, plus 42 fresh independent tasks. Fractions and square roots are accepted in typed answers. Written work and graph construction remain explicit self-review rather than automatic proof grading. Construction points, drafts and answers save separately for each chapter and mode.

### Chapters 8–10: Part 2
Introduction to Trigonometry (25 guided checks), Some Applications of Trigonometry (18), and Circles (20) now have the same four-mode workspace. The source map includes 84 exercise subparts, 31 worked-example/foundation activities and 21 independent tasks. New explorers cover angle-dependent ratios, elevation with eye height, and tangent counts/contact geometry. See `docs/research/CHAPTERS-8-10-COMPLETE-COVERAGE.md` for every source item, domain restrictions and assessment boundaries. Chapters 11 onward are outside this update.

### Chapters 11–12: mensuration batch
Areas Related to Circles (18 guided checks) and Surface Areas and Volumes (22) have the same four-mode workspace, mapping all source questions into 37 exercise activities, plus 15 worked-example/foundation activities and 14 independent tasks. New explorers compare sector/segment complements and joined/separate composite boundaries. See `docs/research/CHAPTERS-11-12-COMPLETE-COVERAGE.md` for constants, rounding, boundary conventions and the complete source map. Statistics and Probability remain outside this batch.

### Chapters 13–14: complete curriculum
Statistics and Probability each include 25 guided checks, with 79 source exercise activities, 27 example/foundation activities and 14 independent tasks across the pair. Accessible source tables, live frequency calculations, ordered dice/coin sample spaces and a finite-trial simulator extend the same four-mode workspace. See `docs/research/CHAPTERS-13-14-COMPLETE-COVERAGE.md` for the complete inventory, explicit rounding/model assumptions and assessment boundaries. All Chapters 1–14 are now represented; written work still requires teacher verification.
