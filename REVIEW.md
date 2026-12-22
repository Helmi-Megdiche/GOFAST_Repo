# FastGo review rules

How FastGo PRs are reviewed. Every mistake a review finds becomes a rule here, so each review checks more than the last one. The author reads this file before pushing. The reviewer checks every rule that applies to the diff.

Rule IDs start with `RV-` so they never clash with the cahier's rules (R101 and so on).

## The loop

The author is Claude Code (Sonnet 5.6, `claude-sonnet-5-6`), the junior engineer. The reviewer is the Claude session Helmi brings the output to (Opus 5.6, `claude-opus-5-6`), the supervisor. Helmi carries the messages and merges.

- Every branch opens a **draft PR at its first push**, and CI runs on it. No branch is pushed without a PR. The **PR description is the Report** (section C), updated in place each round. There is no separate Report comment.
- The reviewer's verdict comment starts with one fixed line: `Verdict: final @<full head SHA> tier:high`. Use `changes` instead of `final` when findings remain, and `low` instead of `high` for low risk. A final is for that SHA only: it is void after any new push, and it counts only with green CI on that SHA. The PR leaves draft only after a valid final.
- Length caps: Report 250 words, verdict 300 words, a verdict with no Blocking 60 words (paths of files read only). Blocking and Should fix are never cut: the cap gives way. Minor findings take one line each.
- Stacks are at most 2 deep. Contract changes (`packages/contract`) merge first, as small additive slices, separate from the code that uses them. `schema.d.ts` is regenerated after merging main, never merged by hand.
- Migration numbers: a new file takes a number above the highest on main. A unit test in `apps/api` (`migration numbers: ...`) now enforces it.
- The supervisor's findings and instructions bind the author. If the author disagrees, it says so in its reply with evidence (file, line, command output) and waits. It does not skip a finding or fix it another way on its own. Helmi settles a disagreement.
- The supervisor may read and change the local copy (`C:\dev\FastGo_Repo`) until the project ends. Before each task the author runs `git status` and does not overwrite or discard a change it did not make.

**One round** is one review of the pushed code, then one author reply with fixes.

**The cap is 3 rounds per PR.** Changed by Helmi on 19 Nov 2026 to save time (A, B, C below).

### A. Only Blocking opens a new round

- **Round 1:** full review of the PR against `docs/spec/regles.md`, the plan and this file.
- **Blocking** findings must be fixed and open the next round.
- **Should fix:** fixed in the same reply if it takes under about 30 minutes. Otherwise the lead opens a GitHub issue with the label `follow-up`, linked from the PR, and it does not hold the merge. Helmi can still ask for one to block.
- **Minor:** fixed with other fixes or listed in the PR. Never a reason for a round.
- **No Blocking finding in a round:** the lead posts (the fresh reviewer, for PRs built in the lead's sessions, see B) `Verdict: final @<full head SHA> tier:<high|low>` as the first line of that same comment and lists the quick Should fix and Minor items. The author fixes them in a push before the PR leaves draft (a new push voids the final, so the lead confirms with a new final line). The lead checks them when it checks CI, with no new round.
- **Rounds 2 and 3:** check the Blocking fixes and what they touched. A new area is opened only for a Blocking finding.
- **After round 3:** the reviewer checks only the round 3 fixes and reports to Helmi, with no new prompt for the author. Helmi decides whether to merge, open a follow-up ticket or allow another round.

### B. Review effort by risk

- **High risk:** money, order or parcel states, sign-in, rights, personal data, the API contract, DB grants or migrations. Round 1 is a deep review by a fresh Opus reviewer (a session that neither planned nor built the PR). The author session requests it as soon as CI is green on the head, 4 working hours after the Report at the latest. Rounds 2 and 3 go to a fresh reviewer too, never to the session that built or supervises the work: it gets the diff since round 1, the round 1 findings and the callers the fix touched. It is a Sonnet reviewer by default, and an Opus reviewer when a round 1 Blocking finding was in money, order or parcel states, rights, sign-in or personal data. A reviewer's verdict never counts as the human approval on GitHub. (Helmi, 15 Dec 2026.) Who gives final: for PRs built in Ala's or Helmi's own sessions, the lead (the Claude session that supervises, see the loop above) posts the `Verdict: final` line once the fresh reviewer's verdict on that SHA has no Blocking finding. For PRs built in the lead's sessions, from the day the `main` ruleset is switched on, nobody who ran those sessions gives final: the fresh reviewer posts the verdict line, and the human owner's approval on GitHub completes it. Until that day the lead gives final on every PR (Helmi, 14 Dec 2026).
- **Low risk:** UI, text, docs, config, new tests only. One light review by the lead or a Sonnet reviewer. With no Blocking finding, the lead posts final straight away (for PRs built in the lead's sessions, see the rule above).
- **When unsure, treat it as high risk.**
- **The tier starts from the file paths** (#245 E, decided by the lead on 22 Dec 2026). `.github/scripts/changes.sh` prints `high=true|false`, shown in the summary of the "Changed files" job. One high path makes the PR high; an unknown path is high; editing or deleting an existing test is high. The low list is in that script: a back-office screen goes on it only when it shows no money and no personal data and holds no role check, and that edit is itself high. Anyone may raise a tier (a low path can still carry a high risk, such as a legal text or an amount in a catalog). Nobody may lower it. It is information, not a required check. The verdict line carries the tier used.
- **Merging while main's run is still going** is allowed only for screens and texts with no contract, migration, money, rights, sign-in or CI change, with the PR's own checks green at the head and a valid final (Helmi, 22 Dec 2026). Every other PR waits for a green main. A red main stops every merge.

### C. Self-check before every Report

Before pushing, the author goes through every rule in this file that applies to the diff. The Report (the PR description) then starts with:

1. The head commit (full SHA).
2. The real counts of lint, typecheck, unit and integration tests run on that commit, and anything not run (RV-09).
3. A table with one row per rule that applies: rule, pass or fail, how it was checked (command, test name or file and line).

A Report without this block is sent back without using a round. The Report stays under 250 words. A rule marked pass that the review shows failing is a Blocking finding.

The count starts at the first review after this file was added. Questions from the author, such as a choice between two designs, do not use a round.

## Findings

| Level      | Meaning                                                                                                                                       | Effect                                                                                        |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Blocking   | Wrong behaviour, a broken rule from `regles.md`, a security or personal data problem, a red check, or a self-check row marked pass that fails | Fixed before merge. Opens the next round                                                      |
| Should fix | Works today, but will cause a bug or mislead the next PR                                                                                      | Fixed now if under about 30 minutes, else a `follow-up` issue. Never opens a round on its own |
| Minor      | Small cleanup                                                                                                                                 | Fixed with other fixes, or listed in the PR. Never opens a round                              |

Each finding gives the file and line, how to reproduce it, and the expected result. The reviewer reproduces a finding before reporting it, and does not rely on the author's summary.

## Adding a rule

For each mistake found, in the same round:

1. First try to catch the mistake with a test or a lint rule. Add a new RV rule only when neither can catch the mistake, using the next `RV-` number (step 3 covers merging into an existing rule). Every Blocking finding still ends as a test, a lint rule or a rule. (Helmi, 15 Dec 2026.)
2. Say what to check and how, so the check can actually fail. Name the mistake that caused the rule. Keep it to 2 or 3 lines.
3. If an existing rule already covers the mistake, add the new case to its source line and sharpen the check. Do not add a duplicate.

Writing a rule never delays posting the review. Rules are changed or removed only with Helmi's approval. A rule describes a kind of mistake, so it must be useful beyond the one bug. A fact about one screen belongs in the plan or the PR.

## Rules

### State and business logic

**RV-01. A guard must still hold after the subject moves on.**
For each check on a current state, replay the action with the subject moved to every state it can reach before that action.
Source: PR 0, `noParcelTaken` tested `status === "taken"`. A parcel that was scanned and then moved on made the pickup finish refuse, so the mission stayed open and the order could stay `in_transit`.

**RV-02. Code that matches the plan can still be wrong.**
Test each plan rule and each ruling against the purpose it serves, with real sequences of actions: one parcel, then several parcels at different steps. Read every event written, not only the final state. A test that asserts the result the code gives today proves nothing about the ruling. If the plan is wrong, correct the plan and send the change to Helmi.
Source: PR 0, the `noParcelTaken` bug came from the plan's own wording, and the code followed it. PR 0 round 1: `picked_up → lost` held for one parcel, but with 3 parcels, P1 taken then lost while P2 and P3 were still `to_collect` wrote `picked_up → in_transit → lost`, and the test asserted the `in_transit` event. PR A round 1: the timeline read each failure's reason from the parcel row, so a parcel that failed twice showed the second reason twice. Data shown per event is read from the event.

**RV-03. Declared tables must list every move the code can make.**
Compare the transition tables with the moves that derivation and cascades can produce, and report any pair the table does not list. A derived state must never move backward. Keep a test that walks the parcel table through many sequences on a 2 or 3 parcel order and checks every order event against the order table.
Source: PR 0, `picked_up → lost` was produced by derivation but missing from the order table. PR 0 round 2: the fix for a loss during pickup made a loss after `in_transit` write `in_transit → picked_up`.

**RV-04. Effects meant for internal use must not be reachable directly.**
For each public function, try the inputs that only a cascade should send. They must be refused with nothing changed and no event written.
Source: PR 0, a direct mission end with `endReason` left the order `assigned` with no active mission. PR 0 round 3 check: `recomputeOrder` throws on an unlisted move after the parcel row and its event were already written. Every refusal or throw comes before the first write.

**RV-05. Recheck every earlier choice when its inputs change, and again on submit.**
Change an earlier step, then try to continue and to submit with the old choice. An acceptance (a fee, a price, a box whose text names an amount) carries what was shown, and the server compares it with what applies now; a boolean "accepted" is not enough when more than one thing can be accepted.
Source: PR #5, a service the address no longer offered could still be ordered, end to end. PR A round 1: `acceptedFee: true` sent from a "may apply" dialog cancelled with a certain fee after the driver arrived; the R607 box stayed ticked after the quote, and so its amount, changed.

**RV-14. Every state has a place on each screen that groups states.**
For each list, tile or filter built from a set of states, list the states and check that each one lands where the user expects it, and that none is in no group at all.
Source: PR A round 1, C01 showed "in progress" and "last deliveries" from two state lists, and `pickup_failed` was in neither.

**RV-17. A setting that belongs to a person is keyed by the person, not the account.**
Test it with two members of the same company: a change by one must not reach the other.
Source: PR B round 1, a team member's language choice was saved on the company account and changed the admin's language at sign-in (R902).

**RV-18. After an action that erases personal data, search every stored key for the erased values.**
Use data written through the real flows, not only fixtures, and a scan of every key, never a hand-picked list of tables. Copies kept for technical reasons (fingerprints, idempotency keys, caches, counters) count: either store no readable copy (a hash) or show that they expire.
Source: PR B round 1, closing an account left the sender's name and phone in the order and idempotency fingerprints, which only fixture-based tests missed.

**RV-19. An authorisation check reads the stored account (kind, role, status), never only the fields the client session carries.**
Call the function directly with a session whose fields were changed (a merchant row with a customer session) and with a session of another person: it must refuse and write nothing.
Source: PR B round 1, `closeAccount` closed a merchant row when given a session that said `customer`.

**RV-20. When an account gets a terminal state, every writer scoped by its id refuses it.**
List the writers (search for `accountId` in lib/data), and test each one against a closed account, with nothing written.
Source: PR B round 1, an address could still be saved, and an order or claim created, with the session of a closed account.

**RV-21. RLS writes: a customer or merchant never gets table-level UPDATE or INSERT on a table with status, money, owner or tracking columns.**
Use column grants plus WITH CHECK, or a definer function, and test every protected column as that role: the write is refused (or changes 0 rows) and a read-back shows the data unchanged. A policy that hides a row makes UPDATE a silent no-op, so "no error" proves nothing.
Source: PR 3 round 1, `orders_update` gave the owner table-level UPDATE (status, total, owner), parcels could change after confirmation, and a merchant could insert an order as `confirmed` or a `delivered` status event.

**RV-22. Nothing that cannot be undone happens before the last check, and the database is never the first check.**
For each write path, list the steps that cannot be undone (a phone proof or code spent, an attempt counter moved, an SMS or email sent, a call to TTN or another provider) and every refusal the client's input can reach, including database CHECK, unique, foreign key and trigger errors. Each database check the input can reach has a service check that runs first and answers as the cahier table says: 400 `VALIDATION_FAILED` with the field, or 422 `RULE_REFUSED`. The database check stays as the last line (T56). A step that cannot be undone and is a database write runs in the same transaction as the main write, so a late refusal rolls it back; any other such step comes after the commit. Test each database check with the smallest input that breaks it: the answer is 400 or 422, the proof still works, no SMS is sent, no row is written. A database error that still reaches the client is a 500 `INTERNAL_ERROR` with a `trace_id` and no table or constraint name in the message. This extends RV-04 to the database.
Source: #22 PR 4b-2a round 1, a pickup slot that passed the contract hit a database CHECK (23514) and gave a 500 after the phone proof was spent; a pickup window that had already ended was accepted.

**RV-23. A check on a column that can be NULL says what NULL does.**
In SQL, a CHECK whose result is NULL passes, a policy or WHERE whose result is NULL refuses or drops the row. For every CHECK, policy, trigger condition or WHERE that reads a nullable column, write the NULL case on purpose (`is not distinct from`, `is null or ...`, `is not null and ...`, or make the column `not null`), and add a test that inserts or updates with that column NULL and expects the intended result.
Source: #22 PR 4b-2b round 1, the fee CHECK used `=` on a nullable column, so a row with the fee NULL passed it.

**RV-24. A cleanup removes only what belongs to its target.**
For each delete, show what else the same file, group or path can hold, and test with a second person or item next to the target.
Source: #14 PR 3 round 1, offboard.sh removed a whole sudoers file to remove one user.

**RV-25. An action fired once per event must not let an older event undo a newer one.**
Check: replay two events out of order (the newer first, then the older) and show the older one refused, with nothing changed. Include the same event twice (it must not count as older).
Source: #14 PR 4 round 1, a later-finishing CI run of an older commit could deploy over a newer one.

**RV-26. A filter that skips tests must see every path a change touches and every file a test reads.**
List renames as both paths (`git diff --no-renames`), treat a quoted or unreadable path as "run everything", and keep a tripwire test that fails when a test reads a file the filter would skip. The tripwire checks the flag of the job that runs the reader (`api` for `apps/api`), not only `code`. Twins: put a skip rule back in front, drop the flag from `ci.yml`.
Source: #114 round 1, moving `apps/api/a.ts` to `docs/` listed only `docs/a.ts`, and a PR touching only `docs/spec/*`, `infra/data/*` or `AR-REVIEW.md` skipped tests that read those files.

**RV-27. A new required setting reaches every place that starts the process.**
Search for an existing required variable (for example `AUTH_SECRET`) in compose files, env examples, deploy scripts and the server README, and add the new one next to it in each place. Boot the process from each env file; a green CI does not prove this. An example value of a secret is the one fake value the code refuses in production, in every example file.
Source: #25 round 1, `TOTP_KEY` was required at boot but missing from the compose `api` service, and the new database role was missing from the staging setup steps.

**RV-28. A real adapter must not show a mock default as a fact.**
For each value a screen derives (an option, a fee, a link, a name), list its inputs and check that the real source carries each one. If one is missing, the screen hides the element or shows a neutral state. Test the derived value against the mock for the same facts.
Source: #20 PR 20-c round 1. The cancel option was computed with no mission (free after the driver arrived), the slip link was `""`, and the 422 handler guessed `applies`.

### Money and values

**RV-06. Test money parsing at the edges in each language.**
Cover leading zeros, thousands groups and separators in fr, ar and en. Results must be integers in millimes.
Source: PR #5, `0 500` in fr was read as 500 TND.

**RV-15. An amount shown in more than one place comes from one reader.**
When two screens show the same total (an amount due, a balance, a count), both call the same function. Search for every place that shows it and compare the values on one fixture account.
Source: PR C round 1, C01 "À régler" read the return balance only, while C04 summed the unpaid invoices: 0 on C01, 29 DT on C04 for the same account.

**RV-07. A value not in the cahier must be easy to find.**
It goes in `packages/domain/src/order/constants.ts` with a comment giving its source or `unsourced`, in section 9 of the plan and in the questions for FastGo. Search the diff for numbers written directly in the code.
Source: PR 0, the handover code length of 4 digits was hard-coded in `orders.ts`. It comes from the D1 mockup only. PR #73 round 1: a limit repeated as a literal in new catalog text.

### Tests

**RV-08. A test with a fixed date must also fix the clock.**
Run the unit suite with the system date moved at least 30 days ahead. It must stay green.
Source: PR 0, `draft.test.ts` fixed its start date but read the real clock, so `main` went red once the 24 h expiry passed.

**RV-09. A count is only true for the commit and the hour it was run.**
Run the checks yourself on the head commit, and report the commit, the counts and anything not run.
Source: PR 0, 530 passing was reported in the morning, and 529 of 530 passed on the same commit that afternoon.

**RV-10. E2e tests wait for the state they read.**
Never read a computed value without waiting for it. Repeat each new or changed spec, up to 20 times for one that was flaky.
Source: PR #5, a test read the W14 price without waiting and failed 7 times out of 10. PR B round 1: the contact 5 MB test chose a file on a client form before hydration and went red once the header bundle grew. Every e2e action on a client form waits for hydration first. #173: `abuse.spec.ts` clicked sign-in before React was attached, so under load the plain form was submitted. Open a form with `openForm` (or wait for `formHydrated`) from `e2e/helpers.ts`, never with a local copy.

### Code and documents

**RV-11. When behaviour changes, reread what describes it.**
Search for the changed name in comments, tests and plan text.
Source: PR 0, the `StatusEvent.fromStatus` comment still described mission creation only after order and parcel creation events were added. PR 0 round 1: the fixture user Walid H. had the id `usr-yasmine-user`. PR C round 1: invoices arrived and the C01 "À régler" tile still read only the return balance. PR #73 round 1: comments and the PR text said the spec had no file type rule while reponses-gofast.md line 59 gives it for all attachments.

### The review itself

**RV-12. A check must be able to fail.**
Before trusting a command as evidence, run it on a case known to be bad, or read its output line by line.
When a rule applies to each item of a list, the test loops over the list; one sample item is not a test.
Source: PR 0 review, a line-ending check with `grep "\r$"` matched lines ending in the letter `r`, so its result meant nothing. It was thrown away and not reported. PR #73 round 1: the driver mock tests checked a wrong type only on `licence` and a missing document only on `cin`, so a loop that stopped early would pass. CI e2e speed-up: the W16 test expected no cancel button with `toHaveCount(0)`, which passed only because it ran before the order loaded at 350 ms. A "nothing is shown" check must wait for the loaded state first. Main red after #77: profile.spec.ts compared two screens before the countdown had rendered. A helper that triggers async work waits for its result, not just for the next element. #20 PR 20-d round 1: a twin that hangs is not a failing twin; a fake that can loop has a call cap. A "no mock data" check looked for seed keys that two of the screens never write.

**RV-13. Text is never assembled from pieces in code.**
Search the diff for literal words, punctuation or spacing between JSX expressions (`:`, `/`, `-`, `de`). The whole line is one catalog key with parameters. Render the page in ar and en and read the line.
Source: PR 0 round 1, the public tracking parcel line wrote `{t("parcel")} 1 :` with a French space and colon, shown as is in ar and en.

**RV-16. A required mark must also be heard.**
Where the control is not a native input (a file picker, a group), the required state is in the accessible name or in a described text taken from the catalog, and a test reads it from the accessibility tree.
Source: PR #73, the six document groups showed only an aria-hidden star.

**RV-34. A new spec file is checked against every Playwright config.**
(Numbered RV-17/RV-18 before #145.)
Run each config's `--list` and confirm the file runs only where it should.
Source: #20 PR 4a round 1, auth-api.spec.ts would have run in the mock shards.

**RV-35. A "did it work?" check after a lost answer asks the server and matches the subject.**
(Numbered RV-17/RV-18 before #145.)
Never fall back to a local copy, and compare the id or phone the request was about. Same for every write: a double submit guard where a second call with a used proof turns success into failure.
Source: #20 PR 4a round 1, Change A returned the stale copy; the reset form sent two requests.

**RV-29. In e2e, a control that changes back by itself is clicked with `click()`, never `check()` or `uncheck()`.**
A failed save or an optimistic undo puts the box back before Playwright reads it, and `check()` throws "did not change its state" when it did not change. Click, then assert the error and `not.toBeChecked()`. Plain form boxes (CGV, terms) keep `check()`.
Source: #127, `profile-api.spec.ts` "20-d: a failed notification save puts the toggle back" failed 2 of 30 runs with 4 workers.

**RV-30. A test that says "no mock data shows" seeds the mock store in the exact shape the reader reads, and its twin is the adapter forced to mock: the test must fail then.**
An array seed read as an empty table (`readTable` returns `{}` for an array), so the guard could never fail whichever adapter ran. Seed keyed objects, then force the adapter to mock once and see the test fail on the mock row.
Source: #20 20-e round 1 B1, `address-book-api.spec.ts` seeded `fg.mock.addresses` as an array and "an empty book shows the empty states" passed with the adapter forced to mock.

**RV-31. The client drops a server-side proof or token only when the server says it is spent or invalid.**
A refusal checked before the server spends it (expired quote, changed price, slot) keeps it.
Source: 125-w S1, a 410 made the customer pay one more SMS.

**RV-32. A sentinel value from the data layer is tested on the screen, not only in the adapter.**
When an adapter returns a marker in place of data (`CLOSED_ACCOUNT_NAME`, an empty value), every component that renders that field maps it, and one e2e or component test checks the visible text. A lookup by a natural key (`?tracking=`) checks that the returned row carries that key.
Source: #137 round 1. W16 rendered `i18n:account.closedName` raw, and `idOf` took `items[0]` without comparing the tracking number.

**RV-33. When data becomes hidden or locked, every screen already showing it reacts too, not only the next read.**
Test the screen where the event happens (the step that got the 401, the open tab), and check the data is no longer visible there.
Source: #143 round 1, a 401 locked the order draft in storage while W15 kept showing names and phones.

**RV-36. A redirect that must keep the way back is tested on the first code path that redirects, not the one you expect.**
Find it by reverting your fix: if the test still passes, another path redirects first.
Source: #141, `require-session.tsx` redirected before `use-loader.ts`.

**RV-37. A dialog that shows money opens with the newest offer the app knows (page read or the last `feeRequired`), never a copy taken before a server answer changed it.**
Test: refuse once, close the dialog, open it again, and check the amount and what the next request sends.
Source: #151 round 1, after a 422 and "Garder la commande" the dialog said "free" again while the server wanted a fee.

**RV-38. A quote match compares every value the server takes from the quote rather than from the order body.**
Both délégations, the declared value, the parcels and the service. Change each one after a quote, then try to continue and to submit: a new quote comes first.
Source: #158 round 1, the delivery délégation was not compared, and the API delivers to the quote's zone.

**RV-39. A new idempotency key only after proof that no order exists for the old one.**
Where no lookup route exists, the only proof is a replay of the same key and bytes, refused after the server has looked the key up. Test `KEY_REUSED`, a local mismatch and a refusal answered before the key (400, 403): each keeps the key.
Source: #158 round 1, on the API any refusal after a lost answer made a new key, and `findOrderByKey` always answers null there.

**RV-40. An edit made with a shell command changes only the bytes it means to change.**
After `sed`, `printf`, `echo` or a script writes a file, check the invisible bytes it touched (`cat -A`, `git diff --stat` shows `Bin` for a file git now sees as binary). Write control characters as escapes (`\r`, `\u0000`), never as raw bytes.
Source: GH-122, commit `06a4636`, a raw NUL byte made git see `me.service.ts` and its test as binary.

**RV-41. An e2e test signs in once per page.**
A loop over values that signs in each time opens a new page (or a new test per value), because the last page's own requests can abort the next `goto`.
Source: #173, the `?next=` loop in `auth-api.spec.ts` reused one page, and the account page's refresh after sign-in aborted the next `goto` (4 of 30 runs failed).

**RV-42. An element with an accessible name exists only while it has content.**
A component that can render nothing also owns its labelled wrapper (`section` with `aria-label`, region, landmark). Test the hidden case with `toHaveCount(0)` on the wrapper, not `toBeEmpty()`.
Source: #178 round 1, the C01 install banner returned null inside the installed app and left an empty named region announced on every visit.

**RV-43. A dev-only or test-only build never writes where the shipped build is read, and a check proves the shipped build lacks it.**
Give the test build its own output folder, then build for production and search its files for the dev-only code or text. Make that check fail once by breaking the gate.
Source: driver D0 round 1 (#49), the Playwright build with the device enrolment screen wrote to `dist/`, the folder Capacitor ships, and no test ran with the flag off.

**RV-44. An item hidden for a reason comes back when the reason ends.**
For every "do not show again" set or flag, list why an item enters it. Only a final answer (done, read) keeps it out; a pause (off duty, tab hidden, no network) does not. Test: hide it for the pause, end the pause, and check it shows again.
Source: driver D1 round 1 (#49), an offer closed by going off duty stayed in the closed set, so after going back on duty the driver never saw it and it expired.

**RV-45. A secret the client holds is never an id anyone else sees.**
A device id, a token or a link code that proves possession is not the resource id, not in a staff list, not in a URL that gets logged, and is stored only as a hash. Limits on a guess (PIN, code) count per account, per device and per IP, so one value tried across many accounts is caught.
Source: driver contract round 1 (#49), `Device.id` was the phone's own `device_id`, listed to staff, while wrong PINs were limited per driver only.
