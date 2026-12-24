/**
 * Generated from packages/contract/openapi.yaml by `pnpm --filter @fastgo/contract generate`.
 * Do not edit: change the YAML, then regenerate.
 */

export interface paths {
    "/v1/accounting-balance": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * The trial balance of a period (screen A24)
         * @description XA10 (GES-05, DR02). Every account of the ledger with its opening balance, its debits and credits over the period and its closing balance, from the entries of `getAccountingJournal` (same provisional rules). Same refusals: 400 VALIDATION_FAILED on `from` or `to` (`invalid`, `tooLong` above 366 days). The balances of a closed month are kept at its closing, so the opening does not reread the past.
         */
        get: operations["getAccountingBalance"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/accounting-export": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Export one kind of accounting record for a period, as CSV
         * @description INV6 (FIN-09, D5 of reponses-gofast.md "export comptable"). The file the accountant hands to the expert-comptable's software: one kind of record per file, every record of the period in one consistent read (no pages). The days are days in Africa/Tunis, both included. `invoices` by issue day (all invoices); `creditNotes` by issue day (issued ones only: a proposal or an approval is not an accounting document, R603, R803); `payments` by `paid_on`, and a canceled payment also by its `canceled_on` (the Africa/Tunis day of its cancel), so a cancel shows in the file of the period it happened in even when the payment was in an earlier file (once per file, with its day and reason, R608); `refunds` by `refunded_on`. Oldest first, then by number or id. The file is RFC 4180: UTF-8 with a byte order mark, comma separated, CRLF line ends, one header row of the column names below, a field quoted when it holds a comma, a quote or a line break, and a cell that starts with = + - @ tab or CR prefixed with an apostrophe (formula guard). Amounts are integer millimes (never a float, CLAUDE.md money rule), an empty cell is a value not known yet (VAT and stamp are copied from the invoice, never computed, and stay empty until the accountant's answer, reponses-gofast.md:30). Days are YYYY-MM-DD in Africa/Tunis. Columns, in this order. `invoices`: number, issued_on, buyer_name, buyer_tax_number, net_millimes, vat_millimes, stamp_millimes, total_millimes, due_millimes, status, el_fatoora_status, ttn_reference. `creditNotes`: number, issued_on, invoice_number, buyer_name, total_millimes, reason. `payments`: paid_on, invoice_number, buyer_name, method, reference, source, amount_millimes, status, canceled_on, cancel_reason. `refunds`: refunded_on, credit_note_number, invoice_number, buyer_name, method, reference, amount_millimes. PROVISIONAL (INV6, the cahier names no software, no chart of accounts (A24: "Plan comptable à valider avec l'expert-comptable", the journal screen is L2) and no format): generic CSV per kind, column names in English as stable identifiers, millimes only; accountant only (payments and refunds are the accountant's alone, DR26); a period of at most 366 days (a team value, GOFAST may change it). Refusals: 400 VALIDATION_FAILED on a missing or bad `kind`, `from` or `to`, `to` before `from` (`invalid` on `to`), or more than 366 days (`tooLong` on `to`).
         */
        get: operations["exportAccounting"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/accounting-journal": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * The accounting journals of a period (screen A24)
         * @description XA9 (GES-05, DR02). The balanced entries of the period, newest day first, whole entries on every page. Nothing is typed: each entry is worked out from a record the platform already keeps (an invoice, an issued credit note, a payment, its cancel, a refund, cash collected by a driver, a count, a COD payout), on that record's own day in Africa/Tunis. A canceled payment stays, and its cancel is a second entry on the day of the cancel (R608). The one exception is a driver's corrected cash amount: the collection is restated on its own day, and the payment it replaces gives no entry. An invoice of 0 gives no entry. A monthly draft (FIN-02) gives none until it is issued. The figures are for the four roles of DR02. The `reference` of a payment, its cancel and a refund is null for all but the accountant (DR26), and that of a count is null for the admin (DR27). PROVISIONAL (the cahier has one line for GES-05 and the mockup says "Plan comptable à valider avec l'expert-comptable"): the accounts and the posting rules; these four roles see the amount, the invoice and the buyer of each payment; a credit note is taken whole from `revenue` while no VAT is decided (reponses-gofast.md:30); a check is on `bank` the day it is paid; the `cashGap` of a count stays there, whatever was decided on the gap. Refusals: 400 VALIDATION_FAILED on a missing or bad `from` or `to`, `to` before `from` (`invalid` on `to`), more than 366 days (`tooLong` on `to`), or a bad `cursor` (`invalid`).
         */
        get: operations["getAccountingJournal"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/accounting-ledger": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * One account of the general ledger over a period (screen A24)
         * @description XA9 (GES-05, DR02). The lines of one account, oldest first, with the balance after each, the opening and closing balances and the totals of the period. The lines are those of `getAccountingJournal` (same entries, same provisional rules). Same refusals.
         */
        get: operations["getAccountingLedger"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/accounting-months": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * The month to close and the last closings (screen A24)
         * @description XA10 (GES-05, DR02). Up to which day the books are closed, the next month to close with what is still open in it ("Avant la clôture"), and the last 24 closings, newest first, with those that were reopened. While a month is closed, no record dated in it can be written: `createPayment`, `createRefund` and `transferCodPayout` answer 422 `monthClosed` on their day, `createCodPayout` 409 `monthClosed`.
         */
        get: operations["listAccountingMonths"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/accounting-months/{month}/close": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Close an accounting month (screen A24)
         * @description XA10 (GES-05). The accountant closes the oldest open month: its balances are kept, an audit entry is written, and from then on no record dated in it can be written. A later correction is a new entry in the open month: a canceled payment (R608) and a credit note (R603) are dated the day they are made. PROVISIONAL (the cahier sets none of these): who closes; months are closed in order; the bank is checked on the accountant's word; driver cash of the month that is not counted yet must be accepted, since its driver can then no longer correct it; invoices waiting for TTN do not stop the closing. Replay by state: a month already closed answers 200 with its closing, nothing is written. Refusals, with nothing written: 400 VALIDATION_FAILED on `month` or `bank_checked`; 422 RULE_REFUSED on `month`, reason `running` (the month is not over) or `notNext` (an older month is open, or the platform has no record that old), or on `open_cash_accepted`, reason `openCash`; 409 STATE_CONFLICT `busy` when records are being written at that moment: ask again.
         */
        post: operations["closeAccountingMonth"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/accounting-months/{month}/reopen": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Reopen the last closed accounting month (screen A24)
         * @description XA10 (GES-05). PROVISIONAL (the cahier does not say whether a closed month can be reopened): management reopens the last closed month, with a reason. The closing stays in the list with who reopened it, when and why, an audit entry is written, and the month is closed again with `closeAccountingMonth`. Refusals, with nothing written: 400 VALIDATION_FAILED on `month` or `reason` (blank); 409 STATE_CONFLICT on `month`, reason `notClosed` (also for a second call) or `notLast` (a later month is closed), or `busy` when records are being written at that moment: ask again.
         */
        post: operations["reopenAccountingMonth"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/accounts": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Sign up
         * @description Addition to the cahier. Creates the account and signs it in. The phone must have been verified for the purpose `signUp` (`phone_check_id`), which is checked first. A phone or e-mail that already has an account gives 422 RULE_REFUSED with the field `phone` or `email` and the reason `phoneTaken` or `emailTaken` (R101). A refused sign-up uses up its `phone_check_id`, and sign-up attempts are limited (429 TOO_MANY_ATTEMPTS, provisional value), so one verified phone cannot probe e-mails. **#181:** a customer sign-up with the phone of a light account (made by a guest order) takes that account: same orders, a password now, its old sessions ended. A merchant sign-up on such a phone is `phoneTaken`.
         */
        post: operations["createAccount"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/address-searches": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Places that match a typed address
         * @description Addition to the cahier. CMD-02: up to 5 places for the text a customer types, best first, from the search server of GOFAST (OpenStreetMap data, ODbL: a screen that shows them shows "© OpenStreetMap contributors"). A POST because the text is personal data and must not be in a URL; it is neither stored nor logged. It is a help and never a condition of an order: when the search server is off or does not answer in time the answer is 200 with `available` false. A place may be out of the served zones (`zone_id` null): only a zone check says whether an address is served (R201). Attempts are limited per IP (`TOO_MANY_ATTEMPTS`).
         */
        post: operations["createAddressSearch"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/alerts": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List the alerts addressed to the caller's role
         * @description RA7 (BO-01, R210, R303, R403, R404, R407). Addition to the cahier. Every alert the server raised for the role of the caller, newest first, kept after the moment it was sent on `/v1/live`, so a person who was signed out finds it here. A role reads its own alerts only (provisional): an alert that a rule sends to nobody of the role is not in the list, and a role no rule alerts gets an empty list. Cursor pagination, by time then id.
         */
        get: operations["listStaffAlerts"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/alerts/{id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        /**
         * Mark an alert handled, or open it again
         * @description RA7 (BO-01). Addition to the cahier. Anybody of the role the alert is for may do it; the alert is shared by the role, so it leaves the open list of every colleague (`alert.updated` on `/v1/live`). Marking changes nothing else: no order, parcel, mission or cash moves. Replay by state: an alert already in the asked state answers 200 as it is, with the first person and time, and nothing is written. Refusals: 404 (unknown, or an alert of another role), 409 STATE_CONFLICT with the field `handled` and the reason `settled` (opening again an alert that the server closed itself, because the thing it was about is over).
         */
        patch: operations["updateStaffAlert"];
        trace?: never;
    };
    "/v1/audit-events": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Read the audit log
         * @description ADM1 (R805, DR35). The sensitive actions, newest first, for Direction and Admin. The log cannot be changed: this route only reads, and no route writes, edits or deletes an entry by hand. Each entry carries `intact`, which is false when its content no longer matches its fingerprint. Cursor pagination, by time then id.
         */
        get: operations["listAuditEvents"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/audit-events/filters": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List what the audit log can be filtered by
         * @description ADM7 (DR35, screen A32, filters "Utilisateur" and "Type"). The staff accounts, drivers included (`kind` staff today), that did something in the period, by name then id, a null name last, and the codes of the actions and of the kinds of item found there, each one once, in alphabetical order. Customers and merchants are not listed; `actor_id` of `listAuditEvents` still accepts them. Management reads the log but not the accounts (DR33), so the names come from here. The period is at most 366 days (PROVISIONAL, a team value as in the accountant export): a longer one is a 400 (`tooLong` on `to`). The cahier names no route for it: the route is an addition and its roles are the row DR35.
         */
        get: operations["listAuditFilters"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/audit-events/integrity": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Check the whole audit log
         * @description ADM1 (R805, T49, DR35). Recomputes the fingerprint of every entry and the chain that links them, and says whether a direct change in the database (an entry edited, removed or put in another order) shows. An entry removed before its link was made, within about a minute, does not. `head` is the last link of the chain: keep a copy outside the platform to prove later that the end of the log was not cut. The cahier asks for the fingerprint but names no route: the route is an addition and its roles are the row DR35.
         */
        get: operations["getAuditIntegrity"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/captcha-challenges": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * A captcha challenge for a public form
         * @description Addition to the cahier (GH-27, FE-06). A new ALTCHA challenge (self-hosted proof of work, no third party, no cookie) for the contact form. Nothing is stored when it is made; the answer is checked by POST /v1/contact-requests. Attempts are limited per IP (`TOO_MANY_ATTEMPTS`). Never cached (`Cache-Control: no-store`).
         */
        get: operations["getCaptchaChallenge"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/cash-sessions": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List cash sessions
         * @description FIN-06, DR27, R304, R701-R705. Staff (management, operations, logistics, accountant, cashier) see every driver's session; a driver sees only their own (EX17), and `driver_id` is ignored for a driver. Newest first (by `opened_at`), cursor pagination. `late` keeps the `open` or `declared` sessions past their handover time (R304, D8); a `counted`, `gapPending`, `escalated` or `closed` session is never late. A driver has at most one `open` session: a collection goes to it, or opens one when there is none; once it is `declared`, new collections open a new session. `ceilings.*.held_millimes` sums the cash of all the driver's sessions not yet counted (`open` and `declared`). Money is in millimes. The totals are computed from the entries, never typed (R705).
         */
        get: operations["listCashSessions"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/cash-sessions/{id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Read a cash session with its entries
         * @description FIN-06, DR27, R304, R701-R705. The session and its entries. Another driver's session answers 404 for a driver (EX17). The total is computed from the entries and never typed (R705). A driver has at most one `open` session: a collection goes to it, or opens one when there is none; once it is `declared`, new collections open a new session. `ceilings.*.held_millimes` sums the cash of all the driver's sessions not yet counted (`open` and `declared`). `late` is true for an `open` or `declared` session past its handover time only (R304, D8).
         */
        get: operations["getCashSession"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/cash-sessions/{id}/confirm": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Agree or disagree with the count
         * @description FIN-06, R702, D8. The driver answers the cashier's count. Agreeing with a gap of 0 closes the session; any other answer makes it `gapPending`. The two digital receipts (one for the driver, one for the cashier, R702, D8, T27) are issued at this step in every case, whatever the gap and whatever the answer. Idempotent by key (R202). Not in the cahier's table (addition). Refusals, with nothing written: 409 STATE_CONFLICT, reason `notCounted` (the session is not `counted`); 422 RULE_REFUSED, reason `reasonRequired` on `reason` (`agree` is false and, after trimming, no reason is given). 409 KEY_REUSED when the key was used with other content. Another driver's session answers 404. A late answer: on a session settled without the driver (`settled_without_driver`) that they have not answered yet, the answer is kept and the receipts are issued, and the status and the decisions do not change. A second answer is 409 `notCounted`.
         */
        post: operations["confirmCashCount"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/cash-sessions/{id}/count": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Count the cash of a session
         * @description FIN-06, DR28, R705, D8. The cashier sends what they counted, and no expected amount: the server computes the total from the entries and the gap (counted minus expected). Idempotent by key (R202). Refusals, with nothing written: 409 STATE_CONFLICT, reason `notDeclared` (the driver has not declared the handover); 422 RULE_REFUSED, reason `reasonRequired` on `reason` (the gap is not 0 and, after trimming, no reason is given). 409 KEY_REUSED when the key was used with other content. The session becomes `counted` and waits for the driver (R702). The cashier sees the expected amount (DR27, A22) but cannot change it or validate the gap (R705).
         */
        post: operations["countCashSession"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/cash-sessions/{id}/handover": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Declare the cash handover
         * @description FIN-06, D8, R702. The driver says how much cash they hand over; the server keeps the amount and compares nothing yet. Idempotent by key (R202). Not in the cahier's table (addition). Refusals, with nothing written: 409 STATE_CONFLICT, reason `notOpen` (the session is not `open`); 422 RULE_REFUSED, reason `noCash` (the session has no collection, its total is 0). 409 KEY_REUSED when the key was used with other content. Another driver's session answers 404.
         */
        post: operations["declareCashHandover"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/cash-sessions/{id}/resolve": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Resolve a cash gap
         * @description FIN-06, DR29, R704, R705, CC2. The accountant or management settles a session in `gapPending` (or `escalated`) with a decision and a reason. Justified closes the session. Unjustified by the accountant makes it `escalated` (R704); unjustified by management closes it. The person who counted the cash cannot resolve it: 403 SAME_ACTOR, reason `countedBySelf` (R705, CC2). Idempotent by key (R202). Refusals, with nothing written: 409 STATE_CONFLICT, reason `notPending` (the session has no gap to resolve; an accountant on an `escalated` session also gets 409 `notPending`, only management decides it, R704); 422 RULE_REFUSED, reason `reasonRequired` on `reason` (blank after trimming). 409 KEY_REUSED when the key was used with other content. An unjustified decision by the accountant is also kept in `escalation`. A driver who never answers (Helmi, 23 Dec 2026; the cahier is silent): a `counted` session with a gap is settled the same way, by the same roles, with `without_driver_answer` true, once `driver_answer_due_at` is reached. It is then `settled_without_driver`, and the audit log keeps the reason. 409 STATE_CONFLICT with that flag: reason `awaitingDriver` (the driver may still answer), `driverAnswered` (the driver answered meanwhile, read the answer first), `notPending` (no gap, or already settled). Without the flag a `counted` session is `notPending`.
         */
        post: operations["resolveCashGap"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/cod-balance": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * The COD still to pay out, per company, for one Tuesday
         * @description MER9 (FIN-08, R707, D10, DR30). What A23 needs before "Préparer les virements": the companies for which `createCodPayout` with this `payout_on` would find something to pay, by the same rule (parcel delivered, COD collected above 0, cash session counted before that Tuesday 00:00 Africa/Tunis, parcel on no payout), and the figures of the screen. A company that already has a payout for that Tuesday is left out: its later parcels wait for the next one. A Tuesday to come is allowed and gives what is known so far. The amounts are before the deduction of overdue invoices, which only `createCodPayout` computes. A read, nothing is written or kept. The totals are of every company (or of `company_id`), not of the page. The cahier names no route for it: the route is an addition, read by the roles of DR30.
         */
        get: operations["getCodBalance"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/cod-payouts": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List COD payouts
         * @description MER4 (PRO-04, FIN-08, EX11, DR30). A merchant sees the payouts of its own company (EX11); the staff of the cahier's row see every company's (DR30: Direction, Opérations, Comptable, Admin). Newest `payout_on` first, then company name; cursor pagination. `company_id` is a staff filter: a merchant who sends it gets 400 VALIDATION_FAILED, reason `staffOnly`. The statement per parcel is `getCodPayout`.
         */
        get: operations["listCodPayouts"];
        put?: never;
        /**
         * Prepare the weekly COD payout of a company
         * @description MER4 (FIN-08, R707, R708, D10, DR30). The accountant prepares, on or after the Tuesday `payout_on`, the payout of one company. It takes every parcel of the company's orders that is delivered, whose COD the driver collected (more than 0) and whose cash session was counted by the cashier before `payout_on` in Africa/Tunis (the cash is really at FastGo), and that is on no other payout: a parcel is on one payout only, also under concurrent calls. Fees are deducted (`fees_millimes`, 0 for now, Helmi 21 Dec 2026). When the company's approved contract has `cod_offsets_overdue`, its invoices whose `due_on` is before `payout_on` and that still have a `due_millimes` are taken from what is left, oldest due date first, never more than what is left; each taken amount is a payment of that invoice (source `codPayout`, method `codOffset`, shown on A21 with the others), so the invoice's due and status follow (INV3). A payout whose net is 0 is born `offset`, otherwise `prepared`. The COD is the merchant's money: it makes no invoice, no invoice line and no revenue (R708). One payout per company and Tuesday: a parcel counted later waits for the next Tuesday. Idempotent by key (R202). Refusals, with nothing written: 400 VALIDATION_FAILED `notTuesday`; 404 when the company is unknown; 409 STATE_CONFLICT, reason `tooEarly` (the Tuesday is after today), `alreadyPrepared` (the company already has a payout for that Tuesday), `nothingToPay` (no parcel to pay) or `monthClosed` (an invoice would be deducted in a closed accounting month, XA10: the next Tuesday takes the same parcels); 409 KEY_REUSED when the key was used with other content. One company per call: the back office loops over the companies to prepare a Tuesday (A23 "Préparer les virements").
         */
        post: operations["createCodPayout"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/cod-payouts/{id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Read one COD payout with its statement per parcel
         * @description MER4 (PRO-04 "relevé", R707 "un relevé par colis", EX11, DR30). The payout, every parcel it pays and the overdue invoices it took. Same roles as `listCodPayouts`. PRO-04 "relevé téléchargeable": `getCodPayoutPdf` (MER7). A merchant reads only its own company's: another company's, like an unknown id, answers 404 (EX11).
         */
        get: operations["getCodPayout"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/cod-payouts/{id}/pdf": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Download the statement of one COD payout as a PDF
         * @description MER7 (PRO-04 "relevé téléchargeable", R707 "un relevé par colis", D10, EX11, DR30; screen P05). Same roles and scope as `getCodPayout`: another company's payout answers 404 like an unknown one (EX11). The file is made on each call from the stored payout, never stored: the company, the week, every parcel with its COD, fee and net, the overdue invoices taken, the totals and the transfer once recorded. The recipient's name is only in the merchant's file, never in the staff's (as `CodPayoutLine.recipient_name`). It is a statement, not an invoice (R708). The seller's legal mentions are visible placeholders until GOFAST gives them. `lang` picks the language of the labels (R901, French by default); Arabic is written right to left, numbers, amounts and codes left to right. PROVISIONAL (MER7, the cahier gives no layout): the layout of the invoice PDF, on as many pages as the parcels need; file name `cod-<payout_on>.pdf`.
         */
        get: operations["getCodPayoutPdf"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/cod-payouts/{id}/transfer": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Record the transfer of a COD payout
         * @description MER4 (FIN-08, D10 "virement bancaire ou postal", DR30). The accountant records that the net of a `prepared` payout was sent, with the transfer number and day; it becomes `transferred` and never changes again. Idempotent by key (R202). Refusals, with nothing written: 400 VALIDATION_FAILED `required` on `reference` (blank after trimming); 404 for an unknown payout; 409 STATE_CONFLICT, reason `notPrepared` (already `transferred`, or `offset`); 422 RULE_REFUSED `futureDate`, `beforePayout` or `monthClosed` (its accounting month is closed, XA10); 409 KEY_REUSED when the key was used with other content.
         */
        post: operations["transferCodPayout"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/companies": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List merchant companies
         * @description MER9 (BO-10 "fiche", DR12, PRO-01). The back-office picks the company of a new contract (`createContract`) here and opens its page (A11). Every company, active and closed, by legal name then id; cursor pagination. It holds no contact and no person: the full client page (addresses, history, suspension) is BO-10. The cahier names the `companies` table but no route: the route is an addition and its roles are the row DR12.
         */
        get: operations["listCompanies"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/companies/{id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Read one merchant company
         * @description MER9 (BO-10 "fiche", DR12). The head of the client page A11. A closed company is still read here; an unknown id answers 404. The rest of the page has its own reads, each with `company_id` and its own roles: `listContracts` and `getCreditBalance` (DR14; the balance of a closed company answers 404), `getCodBalance` (DR30, with a `payout_on`). Agent and Service client read this head only.
         */
        get: operations["getCompany"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/contact-requests": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Send the contact form (opens a ticket)
         * @description Addition to the cahier (GH-27, FE-06). Opens a ticket of category `contact` with the request text as its first message, and the file if one is sent. The answer's `reference` (T-NNNN) is the acknowledgement on screen; no SMS is sent. Checks, in this order, all before anything is stored: 400 VALIDATION_FAILED for the form and the file (the size limit is enforced while reading the upload); 429 TOO_MANY_ATTEMPTS, limited per IP (a first, wider count is made before the body is read, and the same answer comes at once when the api is already reading too many uploads: send again after `Retry-After`); 422 RULE_REFUSED (`captcha`, `failed`) for a captcha answer that is wrong, expired or used; 422 RULE_REFUSED (`tracking_code`, `trackingInvalid`); then, for a form with a file only, 503 PROVIDER_UNAVAILABLE with `file` `storageFull` when the files received in the last 24 hours reached their ceiling (PROVISIONAL; nothing written, the captcha answer can be sent again, and a form without a file is never refused). Then the file is stored and the ticket is written in one transaction; 503 PROVIDER_UNAVAILABLE when the file store is down (nothing written, the captcha answer can be sent again). The route is public: it never links the ticket to a session. `Idempotency-Key` (R202): the same key with the same form and file answers the first 201 again and opens no second ticket.
         */
        post: operations["createContactRequest"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/contracts": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List merchant contracts
         * @description MER1 (PRO-01, PRO-05, R104, R211). A merchant sees the contracts of its own company (beyond DR14, which lists staff only: it backs the merchant's authorized outstanding, PRO-05); staff see every company's (DR14 read: Direction, Opérations, Comptable, Admin). Newest first (`created_at`), cursor pagination. `company_id` is a staff filter: a merchant who sends it gets 400 VALIDATION_FAILED, reason `staffOnly`. The cahier names the `contracts` table and R104 but no route: the route is an addition; its roles follow DR14 (read), DR15 (prepare) and DR16 (approve).
         */
        get: operations["listContracts"];
        put?: never;
        /**
         * Prepare a merchant contract (draft)
         * @description MER1 (R104, DR15). Operations or Admin prepares a contract for a company; it is `draft` and changes nothing until operations approves it (`approveContract`). A company may hold several drafts. Idempotent by key (R202). Refusals, with nothing written: 404 when the company is unknown or closed. 409 KEY_REUSED when the key was used with other content; 409 STATE_CONFLICT only while a call with the same key is still running (see Idempotency-Key). The price grid of a contract (R206) is GES-01, not this route.
         */
        post: operations["createContract"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/contracts/{id}/approve": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Approve a draft contract (R104)
         * @description MER1 (R104, CMD-05). Operations approves a `draft` contract; it becomes `approved` and the company's previous `approved` contract, if any, becomes `ended` in the same transaction. The contract takes effect at approval (provisional, MER1): the versions with an effective date and the contract's price grid (GES-01, R206) come with the price lists, not this route. From then on the company's members may pay on account (`createOrder`, payment `account`). R104 names the head of operations only: Admin cannot approve. DR16 and CC1 to CC4 ask no second person for a contract, so the one who prepared it may approve it, also when the credit ceiling differs from the previous contract (Helmi, 22 Dec 2026). Idempotent by key (R202). Refusals, with nothing written: 404 when the contract is unknown; 409 STATE_CONFLICT, reason `notDraft` (already approved or ended), or reason `companyClosed` (the company was closed after the draft); 409 KEY_REUSED when the key was used with other content.
         */
        post: operations["approveContract"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/credit-balance": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * The outstanding balance of a merchant company and whether it may still pay on account
         * @description MER3 (PRO-05 "encours autorisé", R211, T41). The outstanding balance (encours) is what the company's orders paid on account still owe: `open_orders_millimes` (orders on account not ended yet, at their accepted total) + `unbilled_millimes` (the lines of the company's monthly drafts not yet issued: freight, cancel and return fees of ended orders) + `invoiced_due_millimes` (what its issued monthly invoices still owe after credit notes and payments). Payment on account stops (R211) while a monthly invoice is unpaid after its `due_on` (`invoiceOverdue`), and an order on account is refused when the balance plus its total would pass the contract's `credit_limit_millimes` (`creditLimitExceeded`, see `createOrder`); orders already made are not touched. A merchant reads its own company's (PRO-05) and must not send `company_id` (400 VALIDATION_FAILED `staffOnly`); staff send it (400 `required` without it) and an unknown or closed company answers 404. The cahier names the rule but no route: the route is an addition, read by the roles of DR14. PROVISIONAL (MER3, cahier silent on what counts): the three parts above, tax included like the limit (MER1); an invoice is late from the day after its `due_on` (Africa/Tunis); the limit is passed when balance + order total is above it (equal passes).
         */
        get: operations["getCreditBalance"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/credit-notes": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List credit notes
         * @description Addition to the cahier (INV5, FIN-04, R803, DR25, A19, A20). The back-office shows the proposals waiting for approval or issue (R803) and the credit notes of one invoice. Same staff as `GET /v1/invoices` (Direction, Opérations, Service client, Comptable and Admin); a customer answers 403. PROVISIONAL (INV5): DR22-DR24 name only the writing steps, so the readers are those of DR25 (the invoice row). Newest proposal first, cursor pagination. `invoice_id` keeps the credit notes of one invoice; `status` is repeatable.
         */
        get: operations["listCreditNotes"];
        put?: never;
        /**
         * Propose a credit note on an invoice (first step)
         * @description INV2 (FIN-04, R602, R803, DR22). Customer service proposes a credit note that corrects an issued invoice; the invoice never changes. The credit note is `proposed`, has no number yet, and must be approved by operations, then issued by the accountant, three different people (CC1). Idempotent by key (R202). Refusals, with nothing written: 404 when the invoice is unknown; 422 RULE_REFUSED, reason `reasonRequired` on `reason` (blank after trimming) or `exceedsInvoice` on `total_millimes` (more than the invoice's total less every other credit note of that invoice, proposed, approved or issued). With `ticket_ref` (BOR3, A16), three more 422: `ticketInvalid` on `ticket_ref` (unknown claim, or a contact request), `invoiceNotOfOrder` on `invoice_id` (the invoice has no line of the claim's order) and `exceedsClaimCap` on `total_millimes` (R802: the credit notes proposed from the claims of one order never exceed its declared value, or 100 DT when none was declared; `exceedsInvoice` still applies and is answered first); and 409 STATE_CONFLICT `archived` on `ticket_ref` (an archived claim is read-only, R804). A resolved claim that is not archived is accepted. 409 KEY_REUSED when the key was used with other content; 409 STATE_CONFLICT `busy` on `request`: ask again with the same key (see Idempotency-Key).
         */
        post: operations["proposeCreditNote"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/credit-notes/{id}/approve": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Approve a proposed credit note (second step)
         * @description INV2 (R803, DR23, CC1). Operations approves a `proposed` credit note; it becomes `approved` and still has no number. Never the person who proposed it: 403 SAME_ACTOR, reason `proposedBySelf`, before the state and before anything is written (CC1). Idempotent by key (R202). Refusals, with nothing written: 409 STATE_CONFLICT, reason `notProposed` (the credit note is already approved or issued). 409 KEY_REUSED when the key was used with other content.
         */
        post: operations["approveCreditNote"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/credit-notes/{id}/issue": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Issue an approved credit note (third step)
         * @description INV2 (R602, R603, R803, DR24, CC1). The accountant issues an `approved` credit note: it takes the next number AV-AAAA-NNNNNNN of the year of `issued_at` in Africa/Tunis, with no gap (R603), and becomes `issued`; an issued credit note never changes. Never the person who approved or proposed it: 403 SAME_ACTOR, reason `approvedBySelf` or `proposedBySelf`, before the state and before anything is written (CC1; refusing the proposer too goes beyond CC1, after R803's three people). Idempotent by key (R202). Refusals, with nothing written: 409 STATE_CONFLICT, reason `notApproved` (the credit note is still proposed, or already issued). 409 KEY_REUSED when the key was used with other content. TTN (R604) is not sent here.
         */
        post: operations["issueCreditNote"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/credit-notes/{id}/pdf": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Download one issued credit note as a PDF
         * @description INV7 (ESP-05 "avoirs", R602, R603). Addition to the cahier. Only an `issued` credit note is a document (it has its AV number); a proposed or approved one answers 404 like an unknown one, for every role. Customers read the credit notes of their own invoices (scope of `getInvoice`, EX09); the staff roles of `getInvoice` read all. The PDF shows the credit note's number and day, the invoice it corrects (number and day), the buyer as written on that invoice and the amount credited, tax included. The internal reason is not printed (it is staff text). VAT and stamp are not split (INV2: one amount, reponses-gofast.md:30). Seller mentions, `lang` and right to left as `getInvoicePdf`. PROVISIONAL (INV7): one A4 page, file name `<number>.pdf`.
         */
        get: operations["getCreditNotePdf"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/customer-records": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List the customers, private and merchant
         * @description BOR7 (BO-10, DR12, screen A10). One list: each merchant company is one record, and each private customer is one record. By name, then id; cursor pagination. A closed company is listed; a private customer whose account is closed is not, its identity is erased (R105). Staff and drivers are never listed. The cahier names no route: this one is an addition and its roles are the row DR12. The filters `overdue` and `to_approve`, the `finance` part of each record and `counts` follow the rows DR02 and DR14 (Direction, Opérations, Comptable, Admin): for Agent and Service client `finance` and `counts` are null, and these two filters answer 403 ACCESS_DENIED.
         */
        get: operations["listCustomerRecords"];
        put?: never;
        /**
         * Create a customer
         * @description BOR7 (BO-10, DR13, PRO-01). Agent, Opérations and Admin. `individual` creates a private customer; `merchant` creates the company and its first person (`contact_name`, `phone`, `email`), who is `admin` of the company. The account has no password and its phone is not verified: the person verifies the phone and chooses a password (sign-up with the same phone for a private customer, `createPasswordReset` for a merchant). Nothing is sent to them by this call, and there is no staff bypass of R102: a phone order still needs a verified phone. Payment on account needs a contract (R104, `createContract`). `contact_name` is required for a merchant (400 `required`); `contact_name` and `tax_number` are refused for a private customer (400 `invalid`). Refusals, with nothing written: 422 RULE_REFUSED with the field `phone` and the reason `phoneTaken`, or `email` and `emailTaken`, when any account has it (R101), which also stops a call sent twice. Written in the audit log (R805).
         */
        post: operations["createCustomerRecord"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/customer-records/{id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Read one customer
         * @description BOR7 (BO-10, DR12, screen A11). `id` is the company of a merchant or the account of a private customer, as in the list. A closed record is still read here; a closed private customer has no name, phone or e-mail (R105). An unknown id, a staff account, a driver and the account of a merchant's member answer 404. The orders are `listOrders` with `customer_record_id` (DR03); the contracts, the credit and the COD of a company keep their own reads. `finance` is null for Agent and Service client, as in the list.
         */
        get: operations["getCustomerRecord"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        /**
         * Change a customer
         * @description BOR7 (BO-10, DR13). Agent, Opérations and Admin. Only the fields sent change. `name` is the legal name of a company or the name of a private customer. `tax_number` and `contact_name` are for a company only and answer 400 `invalid` for a private customer. `phone`, `email` and `contact_name` correct a typing error on the person: the private customer, or the first `admin` of the company (the one in `phone`). They stop once the person uses the account, which is then theirs (R102, EX12): `phone` and `contact_name` once the phone is verified or a password or a Google identity is set, `email` once a password or a Google identity is set (it signs them in). The answer is then 409 STATE_CONFLICT with that field and the reason `accountActive`; sending the value already held is no change. A company with no active `admin` answers 409 `noContact` on these fields. A closed record answers 409 with the field `id` and the reason `closed`, before any other reason. 422 `phoneTaken` and `emailTaken` as in `createCustomerRecord`. A change is written in the audit log (R805); a call that changes nothing answers 200 and writes nothing. A suspended customer can still be changed; suspension has its own routes (`suspendCustomerRecord`).
         */
        patch: operations["updateCustomerRecord"];
        trace?: never;
    };
    "/v1/customer-records/{id}/reopen": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Reopen a suspended customer
         * @description BOR8 (BO-10, DR13). Agent, Opérations and Admin. Ends the suspension of `suspendCustomerRecord`: the customer orders again under the usual rules. 409 STATE_CONFLICT with the field `id` and the reason `closed` for a closed record, or `notSuspended`, which also stops a call sent twice. Written in the audit log with the reason (R805).
         */
        post: operations["reopenCustomerRecord"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/customer-records/{id}/suspend": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Suspend a customer
         * @description BOR8 (BO-10 "suspension motivée", DR13). Agent, Opérations and Admin. `id` is the company of a merchant or the account of a private customer. From then on no order is placed for this customer, whoever sends it: `createOrder` signed in, as a guest with the phone's code, or by staff, and `createOrderImport` answer 422 RULE_REFUSED `accountSuspended`. PROVISIONAL, the cahier only says the suspension has a reason: the customer still signs in, follows and changes the orders already placed, and pays; those orders go on; a company is suspended as a whole, for all its people. Nothing is sent to the customer. A private customer may still close the account, which erases the identity (R105) and the suspension: the same phone then orders as a new customer. An unknown id answers 404 as `getCustomerRecord` does. 409 STATE_CONFLICT with the field `id` and the reason `closed` for a closed record, or `alreadySuspended`, which also stops a call sent twice. Written in the audit log with the reason (R805), which cannot be erased: the reason must hold no name or phone.
         */
        post: operations["suspendCustomerRecord"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/customers": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Find a customer account by phone
         * @description Addition to the cahier (BO-04, DR12). For the phone order: the agent gives the customer's E.164 phone and gets the account to use as `customer_id` of `createOrder`. One exact match or 404 NOT_FOUND. The list and the search of the customers are `listCustomerRecords` (DR12). Served by the API from P2 (#221). The phone order itself is `createOrder` with the staff roles and `customer_id`. Served from P2c (#221).
         *     Roles are limited to Agent, Opérations and Admin (DR04): its only caller is the phone order. Each lookup is written to the audit log. Lookups are limited (429 TOO_MANY_ATTEMPTS, provisional value), because the answer also says whether the phone is verified and is made for one call at a time. A closed account (R105), a staff account and a driver account all answer the same 404 NOT_FOUND as an unknown phone.
         */
        get: operations["findCustomer"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/dashboard": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * The back-office dashboard (screen A01)
         * @description BO-01, DR01, DR02. Read only: counters, late and failed orders, drivers, what to handle and the orders at risk, for one period. Addition to the cahier (the table has no dashboard route). `period` is `today` (default, the Tunis day so far), `7d` or `30d` (the last 7 or 30 Tunis days up to now). The interval is half-open, [`period_start`, `period_end`), and `period_end` is `generated_at`. Tunisia is UTC+1 all year; the contract uses the IANA zone Africa/Tunis. `counts.orders_created.previous` is, for `today`, the same weekday last week up to the same clock time, and for `7d` and `30d` the previous span of the same length ending at `period_start`. Times are UTC; `by_hour[].hour` is a Tunis hour (0 to 23). Whatever cannot be computed yet is null, and its field says why. `money` is in the answer only for management, operations and admin (DR02 within the roles of this route) and is absent for the others, never zero. No target (the mockup shows 90 % and 95 %) is returned: no spec file or setting gives one.
         */
        get: operations["getDashboard"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/devices": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List the enrolled devices
         * @description LIV-01. A driver sees their own devices; Logistique and Admin see all of them (the rights layer decides "own", and another driver's device never appears). Cursor pagination, ordered by `enrolled_at`, newest first. Devices that were removed are not listed. A phone is enrolled with `registerDriverPhone`. A device is listed by its server-made `id`; the phone's `device_id` is never returned.
         */
        get: operations["listDevices"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/devices/{id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        post?: never;
        /**
         * Remove a device
         * @description LIV-01. The device stops being known: `GET /v1/driver/devices/{device_id}` and `POST /v1/driver/sessions` answer 404 for it afterwards. A driver session is bound to its device: removing it ends every session of that device, and every driver route, `GET /v1/driver/session` included, then answers 401. `{id}` is the server's id of the device (`Device.id`), never the phone's `device_id`. A driver removes their own devices; Logistique and Admin remove any. Replay by state, after the "own" check: a device that is already removed answers 204 again, like the first call, and writes nothing; a driver who deletes another driver's removed device gets 404, not 204. A device that never existed, or that belongs to another driver (for a driver), answers 404.
         */
        delete: operations["deleteDevice"];
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/dispatch/assignments": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Offer a pickup or a waiting delivery to a driver
         * @description DR08, R4, BO-07. Creates one mission for an active driver account: the pickup of a `confirmed` order or, R501 and R503, the delivery of the parcels that wait (`at_depot` with an attempt left, or `taken` after a refused delivery offer). A delivery leaves when the driver accepts: its parcels go `in_transit` with a new delivery code, at once with `via: phone`. What follows is written for a pickup; for a delivery the order keeps its state until the departure. With `via: app` (the default) it is `proposed` and the order stays `confirmed` until the driver accepts (driver app). With `via: phone` the dispatcher called the driver, who accepted: the mission is created `accepted`, with `accepted_at` set to the assignment time, and the order goes `assigned` in the same step; the events carry the staff actor, `via: phone` and the optional `reason`. R303: a `proposed` mission ends at `expires_at` (the existing setting G-32, empty = no limit); the worker re-offers it to the next eligible driver (the offer ends after `mission_offer_seconds`) and alerts the logistics manager once per order at 3 refused or expired offers (`missionRefusals`; G-39, admin setting `mission_refusals_alert`, PROVISIONAL). Idempotent by key (R202). Refusals, with nothing written: 409 STATE_CONFLICT, reason `notAssignable` (R301: the order is not `confirmed`, and no parcel waits for a delivery) or `alreadyAssigned` (an active mission of the leg exists, also when two requests race); 422 RULE_REFUSED on `driver_id` with the reason `notADriver`, or one of the rules of the driver (R302, R304, R305), checked in this order: `offDuty` (not on duty), `notAvailable` (on duty, but neither a request nor a position within `driver_presence_seconds` (300 s, G-40): never `on_duty` alone), `zoneNotCovered` (the pickup délégation is not in the driver's profile), `insuranceExpired`, `inspectionExpired` (the dates of the profile are before today, or missing), then, only with `via: app`, `positionLost` (R305, iPhone) and `callOnly` (no device session able to receive an offer): a phone assignment is allowed for these two. Then `cashNotRemitted` and `cashCeiling` (R304, per leg: only for a mission that collects cash: on the pickup leg an order paid `cashPickup`, and for delivery missions COD or `cashDelivery`). The pickup driver delivers by default; the delivery waits in `GET /v1/dispatch/queue` for a new offer instead when it collects cash and R304 blocks the pickup driver at the end of the pickup, or when the parcel passes through the depot. The ceiling counts the cash the driver holds, the cash of the missions he already has, and this mission. D8: the logistics manager, and nobody else, may send `cash_approval` to make this one mission over the ceiling (403 for any other role); it is recorded in the audit log and never lifts another reason; 422 on `cash_approval` with the reason `cashApprovalOutdated` when the total is now above the one approved. The codes are those of `DispatchDriverReason`, the same as `GET /v1/dispatch/drivers`. The vehicle is not checked against the parcels (G-41).
         */
        post: operations["assignMission"];
        /**
         * Take a mission back from a driver
         * @description DR08, R4. The mission is named in the query (`mission_id`), as the cahier's table has no `{id}` in this route. A `proposed` mission finishes `withdrawn` and the order stays `confirmed`; an `accepted` or `arrived` one finishes `driverRemoved` and the order goes from `assigned` back to `confirmed`. Idempotent by key (R202). After an arrived driver is removed the cancel fee is free again (PROVISIONAL: the cahier does not say). Refusals, with nothing written: 409 STATE_CONFLICT, reason `staleFrom` (the mission is in another state) or `notUnassignable`. A mission of `kind: delivery` is taken back only while it is `proposed` (#443): it finishes `withdrawn`, the order keeps its state and waits in the dispatch queue again. Once the driver accepted, its parcels are `in_transit` and the cahier has no move back to the depot (regles.md, parcel states): `notUnassignable`, the driver reports the failed delivery.
         */
        delete: operations["unassignMission"];
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/dispatch/choices": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * What automatic dispatch decided for one order, and why
         * @description BO-15, R303. Addition to the cahier. DR08 roles (Logistique, Opérations, Admin), as `GET /v1/dispatch/drivers`. The choices of the order in `order_id`, both legs, newest first, at most 50, empty when the server made none. Any order state. Unknown order: 404. Each choice lists every driver who was active then, with the reason for each one passed over. Choices are deleted after 90 days (provisional), because a distance says where a driver was (D9).
         */
        get: operations["listDispatchChoices"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/dispatch/drivers": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * The drivers for one order, with the reason for each
         * @description Addition to the cahier (BO-06 asks for the reason of each choice; the table has no route for it). DR08 roles (Logistique, Opérations, Admin), not DR07: the answer carries the drivers' phones and DR19 refuses Agent. Every active driver account, judged for the order in `order_id` against R302 (available, zone, insurance, inspection), R304 (cash, once cash sessions exist) and R305 (position lost, call only). "Available" never rests on `on_duty` alone: the server reads the last request and the last position within `driver_presence_seconds` (300 s, G-40), DA2. The codes are those of `DispatchDriverReason`. The vehicle is shown, not checked against the parcels (G-41). Ranked as `DispatchDriverList` says. The same checks refuse `POST /v1/dispatch/assignments`, so what is `eligible` here (an app offer) is accepted there. An order that is not `confirmed` and has no delivery waiting answers 409 STATE_CONFLICT, reason `notAssignable`; an order that already has an active pickup mission or an active delivery mission answers 409 STATE_CONFLICT, reason `alreadyAssigned` (the same codes as `POST /v1/dispatch/assignments`). Unknown order: 404.
         */
        get: operations["listDispatchDrivers"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/dispatch/map": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * The drivers on duty and the rides in progress, for the map
         * @description BO-02, DR07 ("Voir la file du dispatch et la carte"). Addition to the cahier: its table has the queue and no route for the map. The latest position of every driver on duty and the two ends of every ride in progress. A driver who is off duty is never shown, and neither is a point taken before the current duty began (positions are personal data, R405, D9). Read again on `driver.position` and `mission.status` of `/v1/live`.
         */
        get: operations["getDispatchMap"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/dispatch/offers": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * The offers no driver has answered yet
         * @description BO-06, DR07 (BOR6, #443). Addition to the cahier: the `proposed` missions, oldest offer first, cursor pagination, so staff can take one back with `DELETE /v1/dispatch/assignments` (DR08).
         */
        get: operations["listDispatchOffers"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/dispatch/queue": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * The orders waiting for a driver
         * @description BO-06, DR07, R301, R501, R503. The orders that wait for a driver, the only ones that can be assigned: a pickup, or a delivery to make again (`leg`). Ordered by the start of the pickup slot (for a delivery: the window the recipient picked, else `waiting_since`), then by `waiting_since`. Filters `zone` (the délégation the driver must cover: the pickup one, or the recipient's for a delivery) and `service`; cursor pagination. The answer also carries the counts of the header (A06) and the alert threshold of R303 (G-39). Read only: the roles of the cahier's table.
         */
        get: operations["listDispatchQueue"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/dispatch/zones": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * The outlines of the active délégations, for the map
         * @description BO-02, DR07. Addition to the cahier: the background of the map, read from our own zones, so no address and no position goes to a map provider. `GET /v1/zones` has no outline and DR18 refuses it to Agent, who sees the map. The outlines change only when a zone does. They come from OpenStreetMap (ODbL): a screen that shows them shows "© OpenStreetMap contributors".
         */
        get: operations["listDispatchZones"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/document-links": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Find what a new document can be linked to
         * @description Addition to the cahier (GES-02, DR31), for `createDocument`: at most 10 orders, customers, drivers or vehicles for one kind, with a label. An order: its tracking number starts with `q`. A customer: the name contains `q`, or the phone is exactly `q` (a member's phone for a company), local (8 digits) or E.164; a closed private account is never here; for `contract`, merchant companies only, the closed ones left out. A driver: the name contains `q`. A vehicle: its plate (with or without spaces), its name or its driver contains `q`. The answer holds names, tracking numbers and plates only, never a phone. 403 for a kind the role may not add: `order_document` agent, logistics, customer_service, admin; `customer_document` agent, customer_service, accountant, admin; `contract` accountant, admin; `driver_document` logistics, admin, hr; `vehicle_document` logistics, admin. Management and operations get 403. PROVISIONAL: hr finds a driver by name here, to file a document (DR31), although the drivers list is closed to it (DR19). It opens no document: nothing is added, removed or erased, and no period (`keep_months`) applies.
         */
        get: operations["listDocumentLinks"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/documents": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List the documents the platform holds
         * @description Addition to the cahier (GES-02, DR31, screen A28). One list of the documents of five sources; nothing is stored twice. A role reads, and finds here, only these; the rest is absent from the list and answers 404 when opened or removed:
         *     - `invoice`, `credit_note` (issued only): management, operations, customer_service, accountant, admin (DR25). - `delivery_proof` (a photo or a signature of a proof the server accepted; an image of a refused proof is never here): operations, agent,
         *       customer_service, admin, as for `getTicketProofs`.
         *     - The papers of an accepted driver application (`source` `driver_application`, kinds `driver_document` and `vehicle_document`):
         *       management, operations, logistics, admin, never hr (DR19).
         *     - Uploads (`source` `upload`): `order_document` operations, agent, logistics, customer_service, admin (DR03); `customer_document`
         *       management, operations, agent, customer_service, accountant, admin (DR12); `contract` management, operations, accountant, admin (DR14);
         *       `driver_document` management, operations, logistics, admin, hr (DR19, DR36); `vehicle_document` management, operations, logistics,
         *       admin (DR19).
         *
         *     Who adds: `order_document` agent, logistics, customer_service, admin; `customer_document` agent, customer_service, accountant, admin; `contract` accountant, admin; `driver_document` logistics, admin, hr; `vehicle_document` logistics, admin. Management and operations add and remove nothing. Who removes an upload: admin any; hr any `driver_document`; the other roles that add a kind, their own uploads of it. The documents of the other sources are never added or removed here. Removing does not erase the file at once (`removeDocument`). Every opening (`getDocumentFile`), addition and removal is written in the audit log. `keep_months` null means no period is decided and nothing is erased; the periods of the uploads are settings (`createSettingChange`), all null at first. Closing a private account (`closeMe`, R105) erases its `customer_document` uploads at once, whatever the period. Newest first (`added_at`, then `id`), cursor pagination.
         *     PROVISIONAL (cahier silent): a role reads a kind only when it sees what the document is linked to; removing keeps the file until its period.
         */
        get: operations["listDocuments"];
        put?: never;
        /**
         * Add a document to an order, a customer, a driver or a vehicle
         * @description Addition to the cahier (GES-02, DR31). Staff add one file and link it: `order_document` to an order (agent, logistics, customer_service, admin); `customer_document` to a customer record, company or private (agent, customer_service, accountant, admin); `contract` to a merchant company (accountant, admin); `driver_document` to a driver (logistics, admin, hr); `vehicle_document` to a vehicle, in service or not (logistics, admin). One jpeg, png, webp or pdf (read from the first bytes), 5 MB at most. The answer comes after the scan (ClamAV). The order of the answers, the first that applies: 1. replay of the `Idempotency-Key`; 2. 400 VALIDATION_FAILED (`file`: `required`, `tooMany`, `tooLarge`, `badType`; `expires_on`: `invalid` for a kind without an expiry date); 3. 403 (account not active, or a role that may not add this kind); 422 RULE_REFUSED on `link_id`, `linkNotFound` (unknown, a closed private account, a closed company for `contract`, a driver who is not active); 4. the scan (422 `infected`, 503); 5. the store (503). Limited per IP and in the number of uploads read at once (429). No storage ceiling: staff only. The file is kept for the period of its kind; while that setting is null nothing is erased, except at the closing of a private account (R105). Written in the audit log (`document.added`, no file name and no person's name). PROVISIONAL: only `contract`, `driver_document` and `vehicle_document` take an expiry date.
         */
        post: operations["createDocument"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/documents/{id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        post?: never;
        /**
         * Remove an uploaded document
         * @description Addition to the cahier (GES-02, DR31). Uploads only (`source` `upload`). Admin removes any; hr any `driver_document`; agent, logistics, customer_service and accountant, their own uploads of a kind they may add. Management and operations get 403. The document leaves the list and can no longer be opened. The file is not erased by this call: it goes with the retention period of its kind, and stays while that period is null, except that closing a private account erases its `customer_document` uploads, removed ones included (R105). Written in the audit log once (`document.removed`, with no file name and no person's name). Sent again by someone who may remove it, the answer is 204 again and nothing is written; to a reader who may not, 403 as before. PROVISIONAL: the file is kept. 404 for a document that is unknown or that the role may not read; 403 for one the role reads but may not remove.
         */
        delete: operations["removeDocument"];
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/documents/{source}/{id}/file": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Open a document
         * @description Addition to the cahier (GES-02, DR31). The bytes, to be saved (`Content-Disposition: attachment`), never cached. `source` and `id` are those of the item of `listDocuments`. Who reads each kind is the same as there: `invoice` and `credit_note` management, operations, customer_service, accountant, admin; `delivery_proof` operations, agent, customer_service, admin (404 for an image of a proof the server refused); the papers of an accepted driver application management, operations, logistics, admin; the uploads `order_document` operations, agent, logistics, customer_service, admin; `customer_document` management, operations, agent, customer_service, accountant, admin; `contract` management, operations, accountant, admin; `driver_document` management, operations, logistics, admin, hr; `vehicle_document` management, operations, logistics, admin. The document is added and removed only as `listDocuments` says, and a removed upload can no longer be opened although its file is not erased yet (`removeDocument`). Every opening is written in the audit log (`document.read`, with the source and the kind, no file name and no person's name); a paper of a driver application keeps its own entry only (`getDriverApplicationDocument`), not two. 404 for a document that is unknown, that the role may not read, or that is removed or erased (`keep_months`: null means never erased by a period); 503 when the store is down.
         */
        get: operations["getDocumentFile"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/driver-application-uploads": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Start a driver application
         * @description Addition to the cahier (BO-11, FE-05). A solved captcha gives an upload token. Nothing personal is taken here. Order of the answers: 400; 429 (10 an hour per IP, PROVISIONAL); 422 RULE_REFUSED (`captcha`, `failed`). The token lasts 24 hours (PROVISIONAL).
         */
        post: operations["startDriverApplication"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/driver-application-uploads/documents": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Add one document to a driver application
         * @description Addition to the cahier (BO-11, FE-05). One file per request, 5 MB at most, jpeg, png, webp or pdf (read from the first bytes); it is scanned before it is stored. A kind sent again replaces the file (the old one is erased). Order of the answers: 400 on `file` (`required`, `tooMany`, `tooLarge`, `badType`); 422 `upload_token` `expired` (one answer for an unknown, expired or already sent token); 422 `file` `tooManyUploads` (30 files stored for one application, PROVISIONAL); 503 with `file` `storageFull` (the files of the applications nobody has decided reached their ceiling, PROVISIONAL; before the scan, send again later); 422 `file` `infected`; 503 when the scan or the store is down. A visitor may have 3 uploads at once (PROVISIONAL), and only so many are read at once for everyone: else 429 with Retry-After, so send them one after another.
         */
        post: operations["addDriverApplicationDocument"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/driver-applications": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List the driver applications
         * @description Addition to the cahier (BO-11, DR19; the table has no route for drivers). Newest first by submission. An application not sent yet is never listed.
         */
        get: operations["listDriverApplications"];
        put?: never;
        /**
         * Send a driver application
         * @description Addition to the cahier (BO-11, FE-05). Sends the application of this token once its six documents are stored. Order of the answers: 400; 429 (30 an hour per IP, PROVISIONAL); 422 `upload_token` `expired`; 422 `documents.<kind>` `missing`, one for each missing document. The same token sent again after success, while it lasts, answers the same reference and time; the body is then ignored and no second application is made. The answer never says anything about the phone (an account, another application). Retention (PROVISIONAL): not sent, erased by the first daily pass after 24 hours; refused, by the first daily pass after 30 days from the decision; never decided, by the first daily pass after 90 days from the sending.
         */
        post: operations["createDriverApplication"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/driver-applications/{id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Read one driver application
         * @description Addition to the cahier (BO-11, DR19). An application not sent yet is 404.
         */
        get: operations["getDriverApplication"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/driver-applications/{id}/accept": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Accept a driver application
         * @description Addition to the cahier (BO-11, DR19: Logistique and Admin). Creates the driver account (as `createDriver`) with the name of the application and its phone, or `phone` when given (the applicant's number may already be a customer's account), in one transaction; `openDriverPhoneRegistration` comes next. Order of the answers: 400; 429 (the same counter and limit as `createDriver`, PROVISIONAL); 404; 409 `status` `alreadyDecided`; 422 `phone` `phoneTaken`, with nothing written (the application stays received).
         */
        post: operations["acceptDriverApplication"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/driver-applications/{id}/documents/{kind}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Read a document of a driver application
         * @description Addition to the cahier (BO-11, DR19). The bytes, to be saved (`Content-Disposition: attachment`, the name is `<reference>-<kind>.<ext>`), never cached. Each opening is written in the audit log. 404 for an application not sent or a document it does not have; 503 when the store is down.
         */
        get: operations["getDriverApplicationDocument"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/driver-applications/{id}/refuse": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Refuse a driver application
         * @description Addition to the cahier (BO-11, DR19: Logistique and Admin). The reason is internal; the applicant is not told by the system. 404; 409 `status` `alreadyDecided`. The application is erased by the first daily pass after 30 days (PROVISIONAL).
         */
        post: operations["refuseDriverApplication"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/driver/devices/{device_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Read the first name behind a device
         * @description LIV-01, AL01. Public: the phone has no session yet and needs the driver's first name before the PIN, and the "unknown device" screen when the device is not known. Answers only `first_name` and `locked_until` (null when the driver is not locked); the `device_id` is never echoed. An unknown device and a revoked one give the same 404 NOT_FOUND, so the answer does not tell which. Attempts are limited per IP and per device (429 with `Retry-After`; server settings). The lookup is acceptable as a public route only because `device_id` is a random v4 UUID held by the phone alone. A phone becomes a known device with `registerDriverPhone` (team decision, #189).
         */
        get: operations["getDriverDevice"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/driver/duty": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Read the driver's availability
         * @description Addition to the cahier (LIV-02 is a feature of the spec with no route in the table). Only the signed-in driver's own. The end of a session does not change `on_duty`. Dispatch must not trust `on_duty` alone: it also checks when the driver was last seen and their last position.
         */
        get: operations["getDriverDuty"];
        /**
         * Go on or off duty
         * @description Addition to the cahier (LIV-02). Replay by state: setting the value the driver already has changes nothing, keeps `since` and answers 200. Going off duty while the driver has a mission in `accepted` or `arrived` is refused with nothing written: 409 STATE_CONFLICT with the field `on_duty` and the reason `activeMission`. The cahier does not say what happens then; this is a contract choice to confirm with GOFAST. Missions that are only `proposed` do not block it. Sending the position is not part of this route (see `POST /v1/positions`; dispatch reads the last position besides `on_duty`, R305).
         */
        put: operations["setDriverDuty"];
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/driver/registrations": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Enrol this phone with the SMS code and choose the PIN
         * @description LIV-01, team decision #189. Public: the first launch of the driver app. With the code sent to the driver's number, the phone that holds `device_id` becomes the driver's only phone and `pin` its PIN. It opens no session: the app then signs in with `createDriverSession`. The registration is used once. When the answer is lost, ask `getDriverDevice` first: 200 means this phone is enrolled (sending again would answer `deviceTaken`). The checks run in this order: the body (400; a PIN of another length than the server setting is 400 on `pin`, reason `invalid`, and the code is not spent), the limits (429), `device_id` (422 RULE_REFUSED, reason `deviceTaken`, when a phone in use already has it; the code is not spent), then the code. A right code is spent even when the enrolment then fails (409 `busy`, or two drivers registering the same `device_id` at the same moment): the driver asks for another code. A wrong code is 422 RULE_REFUSED with the field `code`, the reason `wrong`, `expired` or `noCode`, and `details.attempts_left`, the same whether or not a registration is open for that number. Too many wrong codes lock the number (429 with `Retry-After`), and 10 wrong codes in all (PROVISIONAL) close the registration: staff must open it again. The PIN, the code and `device_id` are never logged and never returned; the server keeps only a hash of the PIN and of `device_id`.
         */
        post: operations["registerDriverPhone"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/driver/registrations/code": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Send the first-launch code to a driver's phone
         * @description LIV-01, team decision #189. Public: the phone has no session yet. The driver types their number at the first launch of the app. The same answer whether or not a registration is open for that number; the SMS leaves only when one is. It goes through the outbox, in the language of `Accept-Language`. The code has the length, the life, the resend delay and the limits of `createPhoneCheck` (429 with `Retry-After`), but it is not a phone check: no other route accepts it.
         */
        post: operations["sendDriverRegistrationCode"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/driver/session": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Read the signed-in driver
         * @description LIV-01. Addition to the cahier. The app reads the signed-in driver after a restart, with the session cookie it still holds. Answers 401 AUTH_REQUIRED when there is no valid session, and also once the device of the session was removed (`DELETE /v1/devices/{id}` ends every session of that device). It carries no phone, no e-mail and no earnings. The sign-out is `DELETE /v1/sessions` (its roles already include `driver`).
         */
        get: operations["getDriverSession"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/driver/sessions": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Sign in as a driver with a known device and a PIN
         * @description LIV-01, cahier p.54. Signs in and answers the signed-in driver, with the session as a cookie or a token (see Transport below). The checks run in this order: the body (400), for the cookie transport an allowed `Origin` and a JSON body (403 ACCESS_DENIED, the website's rule for a session opener, #192; supervisor on #205, 13 Dec), the device (404 NOT_FOUND for a device that is unknown or revoked, the same answer for both), the limits and the lock (429), then the PIN. A wrong PIN is 401 AUTH_REQUIRED with `fields: [{ name: pin, reason: invalidCredentials }]` (a choice of this contract, like `POST /v1/sessions`). The number of attempts left is not sent (the error body keeps the cahier's shape): the phone shows a generic wrong-PIN message, then the 429 lock with `Retry-After`. A contract choice for the API owner to confirm. Attempts are limited per driver (the count of wrong PINs and the lock, kept by the server, never by the phone), per device and per IP (cahier tools row: per account and per IP); while locked every call answers 429 TOO_MANY_ATTEMPTS with `Retry-After`, even with the right PIN. Every limit and the length of the lock are server settings (G-31, unsourced, setting). The per-driver lock means anyone holding a device id can lock that driver out: accepted. The PIN is hashed (Argon2id, cahier tools row) and never logged. The session is bound to the device that signed in: removing the device (`DELETE /v1/devices/{id}`) ends it, and every driver route then answers 401. Sign-in issues a new session id (no fixation). The driver session lifetime is a server setting (the cahier does not give it). Transport (decided on Ala's review, 10 Dec): with `transport: bearer` (the Android app) the answer carries `session_token` and sets no cookie; otherwise (the iPhone PWA, our own origin) it sets the httpOnly, Secure, SameSite=Strict session cookie with the website's CSRF rule and `session_token` is null. Both are the same Redis session (see the `driverBearer` scheme). The sign-out is `DELETE /v1/sessions`. Every driver route answers with the standard `Date` header, the server clock the phone uses.
         */
        post: operations["createDriverSession"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/drivers": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List the driver accounts with the state of their papers
         * @description Addition to the cahier (BO-11; the table has no route for drivers). DR19: Direction, Opérations, Logistique and Admin read; every other role gets 403. Cursor pagination, ordered by `name`. Each row has the profile fields, the vehicle, `papers`, the state of the licence, the insurance and the technical inspection (`PaperState`: `ok`, `expired`, `missing`), and `renewals`, the papers ended or ending within 30 days. An insurance or an inspection that is `expired` or `missing` blocks assignment (R302), a licence does not. `phone` is shown to Direction and Opérations because DR19 gives them V on drivers (unlike dispatch-drivers, which is the DR08 working list). The row carries no device id; Logistique and Admin get devices from `GET /v1/devices`, and the phone's secret `device_id` is never returned (RV-45).
         */
        get: operations["listDrivers"];
        put?: never;
        /**
         * Create a driver account
         * @description Addition to the cahier (BO-11 "Livreurs : dossier", LIV-01; the table has no route for drivers). DR19: Logistique and Admin only. The account has no phone enrolled and cannot sign in: `openDriverPhoneRegistration` comes next, then the first launch of the app (team decision, #189). It has no profile either: the zones are set with `PATCH /v1/drivers/{id}/profile` and a vehicle is given with `createVehicle` or `updateVehicle` before any assignment (R302). Written in the audit log. Refusals, with nothing written: 422 RULE_REFUSED with the field `phone` and the reason `phoneTaken` when any account has that phone (R101), which also stops a call sent twice; 429 after 20 calls of `createDriver` and `openDriverPhoneRegistration` together by one person in a rolling hour (PROVISIONAL).
         */
        post: operations["createDriver"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/drivers/{id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Read one driver account with the state of their papers
         * @description Addition to the cahier (BO-11 driver profile screen; the table has no route for drivers). Returns the same row as one entry of `GET /v1/drivers`. DR19: Direction, Opérations, Logistique and Admin read; every other role gets 403. Unknown driver: 404.
         */
        get: operations["getDriver"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/drivers/{id}/cash": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Read the cash a driver holds and their recent gaps
         * @description Addition to the cahier (BO-11, screen A13). DR27, as `GET /v1/cash-sessions`: management, operations, logistics, accountant and cashier; every other role gets 403, Admin included. A driver reads their own cash in `GET /v1/cash-sessions` (EX17). Unknown driver: 404.
         */
        get: operations["getDriverCash"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/drivers/{id}/performance": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Read what a driver did over the last 30 days
         * @description Addition to the cahier (BO-11, screen A13; the table has no route for drivers). DR19: Direction, Opérations, Logistique and Admin read; every other role gets 403. Unknown driver: 404. The ratings (ESP-07) are counted here and listed by `getDriverRatings`. The earnings (LIV-11, GES-06) are L2 and not here.
         */
        get: operations["getDriverPerformance"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/drivers/{id}/phone-registration": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Let a driver register their phone
         * @description Addition to the cahier (LIV-01 "appareil reconnu"; team decision, #189: Logistique registers the phone in the back-office, an SMS code at the first launch, then the PIN; one phone per driver). DR19: Logistique and Admin only. For 72 hours (PROVISIONAL), one phone can be enrolled for this driver with the code sent to `phone` (`sendDriverRegistrationCode`, `registerDriverPhone`). No SMS leaves now. `phone` becomes the number of the driver when it differs (a new SIM card, a typing mistake). Calling again starts the 72 hours again and replaces the previous registration. Written in the audit log. Refusals, with nothing written: 404 for an unknown driver; 409 STATE_CONFLICT with the field `phone` and the reason `activePhone` while the driver has an enrolled phone: remove it first (`DELETE /v1/devices/{id}`, DR20); 422 RULE_REFUSED with the field `phone` and the reason `phoneTaken` when another account has that phone (R101); 429, see `createDriver`.
         */
        post: operations["openDriverPhoneRegistration"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/drivers/{id}/profile": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Read a driver's zones, licence and vehicle
         * @description Addition to the cahier (R302; the table has no route for drivers and vehicles). DR19: Direction and Opérations read, Logistique and Admin read and write; every other role gets 403. Unknown driver: 404.
         */
        get: operations["getDriverProfile"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        /**
         * Change a driver's zones and licence
         * @description Addition to the cahier (R302). DR19: Logistique and Admin only. Replay by state: sending values the profile already has changes nothing and answers 200. `zones` replaces the whole list; every id must be an active délégation, else 400 VALIDATION_FAILED on `zones`. The end of the licence is typed by staff. The vehicle and its papers change with `updateVehicle` (GES-03). Unknown driver: 404.
         */
        patch: operations["updateDriverProfile"];
        trace?: never;
    };
    "/v1/drivers/{id}/ratings": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Read the last ratings of a driver
         * @description Addition to the cahier (ESP-07, BO-11, screen A13): the 20 latest ratings of the last 30 days, newest first, with their quick words and comment. DR19, like the rest of the driver's page: Direction, Opérations, Logistique and Admin read; every other role gets 403. Unknown driver: 404. An item says whether the customer or the recipient rated, never their name. The average is in `getDriverPerformance`.
         */
        get: operations["getDriverRatings"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/failed-pickups": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List failed pickups by the state of their fee
         * @description BOR5 (R505, BO-09, DR09). A failed pickup is one pickup mission that ended with `pickupFailed`: an order that failed twice has two. Used by the incidents screen (A09) with `fee=pending`, the failed pickups that wait for a decision. One stays in this queue when the order got a new window or was canceled without the cancellation fee, until the fee is decided or can no longer be billed (see `POST /v1/failed-pickups/{id}/fee`). Newest failure first, cursor pagination. The photo is read with `GET /v1/photos/{id}`.
         */
        get: operations["listFailedPickups"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/failed-pickups/{id}/fee": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Charge or waive the fee of a failed pickup
         * @description BOR5 (R505, R601, T43, DR10). Staff decide if the customer made the pickup impossible. `charge`: the fee of the order (`fee_millimes` of the item) becomes a `travelFee` line of the order's invoice, or of the monthly draft for an order on account; a fee of 0 bills nothing. `waive`: nothing is charged. One decision for each failed pickup, final (PROVISIONAL, BOR5): a wrong charge is corrected with a credit note once invoiced (R602). The amount is the one in the price settings when the order was created (PROVISIONAL 5000, reponses-gofast.md R505), so it is the one the customer was told; an order older than this rule takes the amount of the settings when it was introduced. When it is billed: with the order's invoice when the order ends (a canceled order with only travel fees gets an invoice of those fees); at once when the order is already canceled with no invoice, dated at the decision, so an order on account goes to the draft of the month of the decision (the next open month when that one is issued). A canceled order with several failed pickups is billed when the last one is decided. PROVISIONAL (BOR5): a `lost` order has no invoice, so its charged fees are not billed; an order that ends with an undecided fee (delivered, returned, lost, or canceled with the cancellation fee) is not charged for it; staff who cancel a `pickup_failed` order with the fee `none` waive every pending fee of the order, and the fees already charged stand and are billed at that cancel. Replay by state: the same decision again answers 200 with nothing written. Refusals, with nothing written: 409 STATE_CONFLICT on `decision`, reason `alreadyDecided` (the other decision stands) or `notBillable` (the order ended without this fee).
         */
        post: operations["decidePickupFee"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/health": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * The process is up
         * @description Liveness of the process. It reads no database and needs no session. Its answer is an addition to the cahier (decision of 14 Nov 2026).
         */
        get: operations["getHealth"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/indicators": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * The basic indicators of a month (screen A30)
         * @description GES-04, DR02, R708. Volumes, revenue, receivables and COD to pay out, read in one consistent read. The volumes and the revenue are those of `month` (Africa/Tunis) and of the month before; the receivables and the COD are those of `generated_at`. Addition to the cahier (its table has no indicator route). The margin, the targets and the on-time rate of the mockup are not in GES-04 (cost and margin are GES-08, L2). PROVISIONAL (BOR10, the cahier sets none of these): an order counts in the month it was created, canceled included, as in the orders report; revenue is what the month billed before VAT and stamp, less the credit notes issued in it; a merchant's monthly billing counts in the month of its draft, not on the day the accountant issues it. While no VAT is decided (reponses-gofast.md:30) a credit note is taken whole. Refusals: 400 VALIDATION_FAILED on a missing or bad `month`, or a month that has not started (`future` on `month`).
         */
        get: operations["getIndicators"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/invoice-drafts": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List the monthly invoice drafts of merchants
         * @description MER2 (FIN-02, R601, D10). The monthly grouped invoice of a merchant before the accountant issues it: one draft per company and month (Africa/Tunis), filled by the platform as the company's orders paid on account end (R601: freight, return fee per returned parcel, cancellation fee), never by a request. Read by the staff who read invoices (DR25); a draft is not an invoice, so a merchant does not see it (PROVISIONAL, MER2) and gets 403. Oldest month first, then company name; cursor pagination.
         */
        get: operations["listInvoiceDrafts"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/invoice-drafts/{id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Read one monthly invoice draft with its lines
         * @description MER2 (FIN-02). What the accountant checks before issuing: the lines the invoice will carry and its totals. Same roles as `listInvoiceDrafts`; an unknown draft answers 404.
         */
        get: operations["getInvoiceDraft"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/invoice-drafts/{id}/issue": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Issue a monthly invoice draft (accountant's check)
         * @description MER2 (FIN-02 "avec contrôle du comptable", R602, R603, D10). The accountant issues an `open` draft once its month is over in Africa/Tunis: it becomes an invoice with the next number FAC-AAAA-NNNNNNN of the year of `issued_at` in Africa/Tunis, from the same counter as the per-order invoices, with no gap (R603). The invoice carries the draft's lines, the company's legal name, address and tax number of that day (R602), as `customer_id` the company's oldest member (PROVISIONAL, MER2), and `due_on`, the issue date in Africa/Tunis plus the `payment_terms_days` of the company's approved contract (or of its last approved one). From then on it is an invoice like any other: payments, credit notes, export, PDF and El Fatoora (R604). Idempotent by key (R202). Refusals, with nothing written: 404 when the draft is unknown; 409 STATE_CONFLICT, reason `alreadyIssued`, or reason `periodOpen` (the month is not over yet), or reason `noContract` (the company never had an approved contract), or reason `noBuyer` (the company has no member to name as `customer_id`); 409 KEY_REUSED when the key was used with other content. One draft per call: the back office loops over the drafts to issue a month (A19).
         */
        post: operations["issueInvoiceDraft"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/invoice-totals": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * The totals above the invoice list
         * @description RA17 (FIN-02, FIN-03, FIN-07, DR02, screen A19). Four figures over every invoice, whatever filter the list has. They are figures of the company, so DR02 decides who reads them, not DR25: customer service reads the invoices (`listInvoices`) but gets 403 here, like a customer. Totals only: no name and no number. `receivables` is the same figure as `getIndicators` gives. PROVISIONAL (RA17, the cahier names no figure): the month is the current one in Africa/Tunis and counts what was invoiced, tax included, without taking the credit notes off; the TTN counts are of invoices, not of credit notes.
         */
        get: operations["getInvoiceTotals"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/invoices": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List invoices
         * @description INV1 (FIN-01, ESP-05, DR25, EX09). A customer sees the invoices of their own account (a merchant: of the company's orders, whoever ordered); staff with a right on DR25 see all of them (Direction, Opérations, Service client and Admin read, Comptable manages). Newest first, cursor pagination. An invoice is created by the platform when an order ends (R601), never by a request, and is never changed after it is issued (R602). Orders paid on account are billed by the monthly invoice (FIN-02, MER2): it is listed here once the accountant has issued it, with `period` and `due_on`; before that it is a draft (`listInvoiceDrafts`). `customer_id` is a staff filter: a customer who sends it gets 400 VALIDATION_FAILED, reason `staffOnly`.
         */
        get: operations["listInvoices"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/invoices/{id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Read one invoice with its buyer and lines
         * @description Addition to the cahier (the back-office and the client space need the detail). Same roles and scope as `listInvoices`: another account's invoice answers 404 like an unknown one (EX09).
         */
        get: operations["getInvoice"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/invoices/{id}/pdf": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Download one invoice as a PDF
         * @description INV7 (ESP-05 "Factures, reçus et avoirs en PDF, avec statut de règlement"). Addition to the cahier (its route table names no PDF route). Same roles and scope as `getInvoice`: another account's invoice answers 404 like an unknown one (EX09). The file is made on each call from the stored invoice, never stored: the seller block, the buyer as written at issue (R602), the lines, the totals, the settlement status and what is still due, and the El Fatoora identifier and QR once TTN accepted the invoice (FIN-03). VAT and stamp are printed as stored, never computed: a value not given yet prints as the visible placeholder `[TVA]` or `[TIMBRE]` (reponses-gofast.md:30). The seller's legal mentions (address, tax number, trade register, legal text) are visible placeholders such as `[ADRESSE]` and `[MATRICULE]` until GOFAST gives them. `lang` picks the language of the labels (R901, French by default); Arabic is written right to left, and numbers, amounts and codes stay left to right. PROVISIONAL (INV7, the cahier gives no layout): one A4 page per invoice, laid out after the C05 and A20 mockups; file name `<number>.pdf`.
         */
        get: operations["getInvoicePdf"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/invoices/{id}/receipt": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Download the payment receipt of one invoice as a PDF
         * @description INV7 (ESP-05 "reçus", R608). Addition to the cahier. For the customer whose invoice it is (scope of `getInvoice`: another account's invoice answers 404 like an unknown one, EX09) and for the accountant. The other staff roles read the invoice, its status and what is due (DR25), but payment details stay the accountant's (the cahier gives `GET /v1/payments` to the Comptable only, DR26), so they get 403. The receipt lists every valid payment of the invoice, `manual` (entered by the accountant, R608) or `cashSession` (cash collected by the driver): day, mode, reference, amount; then the total paid, what is still due and the settlement status. A canceled payment is not on it. Made on each call, never stored, so it always shows the payments as they stand. Seller mentions, `lang` and right to left as `getInvoicePdf`. Refusal: 409 STATE_CONFLICT, reason `noPayment`, while the invoice has no valid payment. PROVISIONAL (INV7, the cahier says "reçus" and nothing more): one receipt per invoice listing its payments, with no number of its own; file name `receipt-<number>.pdf`.
         */
        get: operations["getInvoiceReceipt"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/loss-declarations/{id}/validate": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Validate a loss declaration (second step)
         * @description DR11: Operations only, and never the person who declared it: that one answers 403 with the code SAME_ACTOR (technique-api.md:65), before anything is written. The 403 is either ACCESS_DENIED (the role) or SAME_ACTOR (the declarer). The parcel becomes `lost` and the order derives its state. Replay by state: a declaration already validated by the caller answers 200 again with no new event. Refusals, with nothing written: 409 STATE_CONFLICT, reason `staleFrom` (the parcel is not in `from`), `notLostable` (the domain allows no move to `lost` from the parcel's state) or `alreadyValidated` (by someone else).
         */
        post: operations["validateLoss"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/me": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * The signed-in person and their account
         * @description Addition to the cahier (ESP-02).
         */
        get: operations["getMe"];
        put?: never;
        post?: never;
        /**
         * Close the account
         * @description Addition to the cahier. R105: the person's name, phone, e-mail and sign-in are erased, and so are their own saved addresses and recipients that no order uses. Orders keep their names and addresses, except the delivery instructions of the person's own orders, which are blanked; the accounting records stay. Orders created for a company and the company's saved addresses and recipients are not changed: they are company records. The stored responses of the person's own idempotent calls are purged (RV-18), and the documents staff filed on the person (`customer_document`, GES-02) are erased. Refused with 409 STATE_CONFLICT (field `orders`, reason `activeOrder`) while an order this person created is not final, and (field `amount_due`, reason `amountDue`) while the person owes an amount (today only the return balance, R605, GH-182), and (field `claims`, reason `openClaim`) while a claim this person opened is open or to_complete (GH-24, PROVISIONAL until G-26; a resolved claim does not block, and its messages are kept), and (field `role`, reason `lastAdmin`) while this person is the last `admin` of a company that still has other members (MER6, PROVISIONAL: they name another admin or remove the others first; the only person of a company can close). After it every writer scoped by the account refuses it and the sessions end. A second call answers 401.
         */
        delete: operations["closeMe"];
        options?: never;
        head?: never;
        /**
         * Change name, language or notifications
         * @description Addition to the cahier. R902: the language is saved for the person, not the account, and changes neither orders nor settings. The phone cannot be changed in L1.
         */
        patch: operations["updateMe"];
        trace?: never;
    };
    "/v1/me/addresses": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List the saved addresses
         * @description Addition to the cahier (CMD-02, C08). Only the account's own, with no limit on their number.
         */
        get: operations["listAddresses"];
        put?: never;
        /**
         * Save an address
         * @description Addition to the cahier. The text and the optional map pin are kept, never a zone, the address is checked again when it is used (R201).
         */
        post: operations["createAddress"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/me/addresses/{id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        post?: never;
        /**
         * Delete a saved address
         * @description Addition to the cahier. Another account's address answers 404.
         */
        delete: operations["deleteAddress"];
        options?: never;
        head?: never;
        /**
         * Change a saved address
         * @description Addition to the cahier. Another account's address answers 404.
         */
        patch: operations["updateAddress"];
        trace?: never;
    };
    "/v1/me/balance": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * What the signed-in private customer owes
         * @description Addition to the cahier (R605, GH-182, ESP-03), in millimes. `return_balance_millimes` is the return fees the customer still owes, one per returned parcel whose fee was not paid when it came back. `amount_due_millimes` is everything the customer owes: what is left on their own invoices, plus what no invoice carries yet: return fees, and the failed-pickup travel fees of canceled orders. It includes `return_balance_millimes`, so it is never lower. While `return_balance_millimes` is above 0, a new order paid in cash (`cashPickup` or `cashDelivery`) is refused with 422 RULE_REFUSED `returnFeeDue` (R605). While `amount_due_millimes` is above 0, closing the account is refused with 409 `amountDue` (R105). Paying online is not offered (L3): it is settled with GOFAST.
         */
        get: operations["getMyBalance"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/me/company": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * The merchant's own company
         * @description PRO-01 (screen "Mon entreprise"). The company of the signed-in merchant: legal name, tax number, state and when the account was opened. Every member reads it, `admin` and `user`. Read only. PROVISIONAL (cahier silent): the legal name and the tax number are changed by staff only (DR13 gives "modify a client" to staff, no EX row gives it to a merchant). The cahier names no route: the route is an addition.
         */
        get: operations["getMyCompany"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/me/email": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        /**
         * Add or change the e-mail of the account, with the code sent to it
         * @description Addition to the cahier (ESP-01, R101, R103, #213). A wrong code gives 422 RULE_REFUSED with the field `code`, the reason `wrong`, `expired` or `noCode`, and `details.attempts_left`; too many wrong codes give 429. After the right code the e-mail is stored as verified. An e-mail that another account only typed is taken from it. An e-mail that another account verified gives 422 with the field `email`, reason `emailTaken`: said only after the right code. The code is used once, whatever the outcome.
         */
        put: operations["setMyEmail"];
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/me/email-checks": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Send a code to the e-mail the person wants on their account
         * @description Addition to the cahier (ESP-01, R101, #213). The code goes to `email` through the outbox and works only for this person and this address. The same answer whether or not another account has the e-mail. Attempts are limited as for the phone (`TOO_MANY_ATTEMPTS` with `Retry-After`), per address, per person and per IP. Nothing changes on the account yet.
         */
        post: operations["createMyEmailCheck"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/me/merchant-dashboard": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * The merchant space home (screen P01) and the COD figures of P04
         * @description MER7 (PRO-04, PRO-05, EX11). The signed-in merchant's own company, read only: parcels in progress, the deliveries of the last 14 Tunis days, the delivery result and the reasons of the returns over the last 30 Tunis days, and the COD still on its way to the merchant. Every day is a day in Africa/Tunis and today is the last day of each span. The outstanding balance beside them on P01 is `getCreditBalance`, the payouts are `listCodPayouts`. A read, nothing is written or kept. The cahier names no route for this screen: the route is an addition. PROVISIONAL (MER7, cahier silent on what P01 counts): the definitions of the fields.
         */
        get: operations["getMerchantDashboard"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/me/pickup-points": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List the company's pickup points
         * @description MER6 (PRO-03, EX12, screen P06). The pickup points of the signed-in merchant's company that are not deleted, oldest first, with no limit on their number. Any member reads them. They are not in the address book (`listAddresses`). The route is an addition.
         */
        get: operations["listPickupPoints"];
        put?: never;
        /**
         * Add a pickup point
         * @description MER6 (PRO-03, EX12). Only an `admin` of the company; a `user` gets 403 ACCESS_DENIED. Only the text is kept, never a zone (R201).
         */
        post: operations["createPickupPoint"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/me/pickup-points/{id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        post?: never;
        /**
         * Delete a pickup point
         * @description MER6 (PRO-03, EX12). Only an `admin`; a `user` gets 403 ACCESS_DENIED. The point is archived, not erased; orders keep their address. Another company's point answers 404; deleting it again answers 204.
         */
        delete: operations["deletePickupPoint"];
        options?: never;
        head?: never;
        /**
         * Change a pickup point
         * @description MER6 (PRO-03, EX12). Only an `admin`; a `user` gets 403 ACCESS_DENIED. Another company's point, or a deleted one, answers 404. An order already placed keeps the address it was given.
         */
        patch: operations["updatePickupPoint"];
        trace?: never;
    };
    "/v1/me/push-subscriptions": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * What a browser needs to ask for notifications
         * @description Addition to the cahier (FE-13, screen IP02, #177). `public_key` is the server's public VAPID key, given to the browser when it subscribes. Null when notifications are off on this server: the website then offers none.
         */
        get: operations["getMyPushSettings"];
        put?: never;
        /**
         * Send this browser the notifications of the account's orders
         * @description Addition to the cahier (FE-13, screen IP02, #177). Stores the subscription the browser got from its push service. Three moments are notified, those of IP02: the driver leaves with the order, the driver arrives, the order is delivered. The SMS leave as before: a notification never replaces one. Sending the same `endpoint` again refreshes it; an endpoint another account held moves to this account (a shared phone). An `endpoint` that is not at a known push service gives 400 with the field `endpoint`, reason `unknownPushService`. An account keeps its ten latest browsers. 503 when notifications are off on this server.
         */
        post: operations["createMyPushSubscription"];
        /**
         * Stop the notifications of this browser
         * @description Addition to the cahier (FE-13, screen IP02, #177). The endpoint is a secret, so it is in the body, never in the address. The same answer when the account has no such subscription.
         */
        delete: operations["deleteMyPushSubscription"];
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/me/recipients": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List the saved recipients
         * @description Addition to the cahier (CMD-02, C08). Only the account's own, with no limit on their number.
         */
        get: operations["listRecipients"];
        put?: never;
        /**
         * Save a recipient
         * @description Addition to the cahier. Only the text is kept, never a zone, the address is checked again when it is used (R201).
         */
        post: operations["createRecipient"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/me/recipients/{id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        post?: never;
        /**
         * Delete a saved recipient
         * @description Addition to the cahier. Another account's recipient answers 404.
         */
        delete: operations["deleteRecipient"];
        options?: never;
        head?: never;
        /**
         * Change a saved recipient
         * @description Addition to the cahier. Another account's recipient answers 404.
         */
        patch: operations["updateRecipient"];
        trace?: never;
    };
    "/v1/me/team": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List the people of the merchant's company
         * @description MER6 (PRO-01, EX12, screen P07). Every current member of the signed-in merchant's company, oldest first; a removed member is not listed. Any member reads it. The cahier names `company_members` and EX12 but no route: the route is an addition.
         */
        get: operations["listTeamMembers"];
        put?: never;
        /**
         * Add a person to the company
         * @description MER6 (PRO-01, EX12). Only a member whose team role is `admin` adds people; a `user` gets 403 ACCESS_DENIED. It makes a merchant account for the person (phone not verified, no password) and adds it to the company with the role given; the person chooses a password with the reset flow on that phone (`createPasswordReset`) and then signs in as usual. No SMS or e-mail is sent by this route. PROVISIONAL (team choice, MER6: the cahier does not say how a person joins a company). A phone or e-mail that already has an account gives 422 RULE_REFUSED with the field `phone` or `email` and the reason `phoneTaken` or `emailTaken` (R101), nothing written. The exception is a person removed from this same company: inviting their phone again brings the membership back with the role given (their account, name, e-mail and password are kept; the `name` and `email` sent are ignored), so a wrong removal can be undone. An e-mail that belongs to that same removed person is not `emailTaken`. A person removed before they ever used the account (`removeTeamMember` erased it) is a new person: the invite makes a new account with the `name` and `email` sent. Invites are limited per company (429 TOO_MANY_ATTEMPTS with Retry-After; PROVISIONAL value 20 per company per rolling hour), so the route cannot be used to probe many phones or e-mails. Idempotent by key (R202): a replay is not counted again.
         */
        post: operations["inviteTeamMember"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/me/team/{account_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        post?: never;
        /**
         * Remove a person from the company
         * @description MER6 (PRO-01, EX12). Only an `admin`; a `user` gets 403 ACCESS_DENIED. The membership is ended, not erased (regles.md:219: no physical deletion), and the person's sessions end: their next requests answer 401 AUTH_REQUIRED and a new sign-in is refused like an unknown account, until an admin invites their phone again (`inviteTeamMember` brings the membership back). Orders they placed stay the company's. An invited person who never used the account (no password, no Google identity, phone not verified) also has their identity erased as in R105, so their phone and e-mail are free again (R101). Removing the last `admin` (oneself included) gives 409 STATE_CONFLICT with the field `role` and the reason `lastAdmin`. A person of another company answers 404; removing a removed member again answers 204.
         */
        delete: operations["removeTeamMember"];
        options?: never;
        head?: never;
        /**
         * Change the role of a team member
         * @description MER6 (PRO-01, EX12). Only an `admin` of the company; a `user` gets 403 ACCESS_DENIED. A person of another company, or a removed member, answers 404. The company keeps at least one `admin`: making the last one a `user` gives 409 STATE_CONFLICT with the field `role` and the reason `lastAdmin`. The new role counts from the person's next request.
         */
        patch: operations["updateTeamMember"];
        trace?: never;
    };
    "/v1/missions": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List the driver's missions
         * @description LIV-03, LIV-04. Only the signed-in driver's own live missions: `proposed` (not yet expired: an offer is still on at `expires_at` itself and over after it, as for accept and refuse; and whose order has not ended), `accepted` and `arrived`. No refused, expired or finished mission is listed (there is no history route in L1). Oldest `offered_at` first, cursor pagination. The answer carries `server_time` so the phone reads the countdown to `expires_at` (when it is set) on the server's clock (every driver route also answers with the standard `Date` header, the same clock, failures included).
         */
        get: operations["listMissions"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/missions/{id}/accept": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Accept a mission
         * @description LIV-03. No body. Replay by state, checked first: a mission already `accepted` by the same driver answers 200 again with no new event, even after `expires_at` and even if the driver went off duty since. Otherwise the refusals, in this order, all with nothing written: 409 STATE_CONFLICT with the field `status` and the reason `expired` (the mission is in status `expired`, or `expires_at` is set and the server's time is after it) or `notOffered` (the mission is in any other state than `proposed`); then 422 RULE_REFUSED `offDuty` (the driver is not on duty, see `PUT /v1/driver/duty`). Another driver's mission answers 404. Accepting a `delivery` mission is the departure toward the recipient: its parcels (`taken` or `at_depot`) go `in_transit` and the order goes to `in_transit` (En route) if still `picked_up`, in the same transaction. This departure trigger is a PROVISIONAL team choice (see `Mission`, "The delivery leg").
         */
        post: operations["acceptMission"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/missions/{id}/cash": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Enter the cash received on a mission
         * @description LIV-08, R703, AL12 (T27). Not in the cahier's table (addition). The driver says how much cash they received on a mission that collects cash, once the mission is `finished` with no end reason (the proof of the last parcel, the pickup of a `cashPickup` order, a delivery failed after some parcels were handed over). The finish has already recorded the mission's cash lines on the driver's `open` session as collected as expected (0052); this entry confirms them or corrects them, so it may arrive later from the phone's offline queue (LIV-10). `collected_millimes` null means "I received this amount" (AL12, the main button): nothing changes and the answer says what was recorded; it is still the one entry of the mission. A number (1 millime or more, 0 answers 400) is the whole amount received for the mission: the server spreads it over the mission's lines in this order, the freight first, then the COD of each parcel by parcel id, each line up to its expected amount, and adds what is left to the last line. The correction changes the collected amount and the reason of those lines only, while the session is `open` (the cash lines are otherwise append-only; only the cash definer may make this one change, 0054); the expected amounts never change (R705). Each line that then differs from its expected amount carries the reason (the code, or `other: <note>`) and raises a `cashCollectionGap` alert for the accountant (R703); the R701 and R304 alerts follow the new total held, when it crosses a level upward. A number equal to the expected total is the same as null. A `reason` or `reason_note` sent with null or with the expected total is ignored, and so is a `reason_note` with a reason other than `other`. A mission finished by someone other than its driver recorded no cash (0052): its entry answers 422 `noCash`, and the cash shows as a gap at the count. This route records the driver's amount only: the receipt to the client (LIV-08) is not part of it.
         *     The order of the answers, the first that applies, with nothing written on a refusal: the Idempotency-Key replay (same key and content: the first answer; other content: 409 KEY_REUSED); 400 VALIDATION_FAILED on the body's shape; 404 (another driver's mission or an unknown one, the same answer); 409 STATE_CONFLICT `notFinished` (the mission is not `finished`, or it finished with an end reason); 422 RULE_REFUSED `noCash` (the mission recorded no cash); 409 STATE_CONFLICT `alreadyEntered` (an entry, null or a number, was made with another key); 409 STATE_CONFLICT `notOpen` (the session holding the mission's lines is no longer `open`: the handover was declared, so a gap shows at the count); 422 RULE_REFUSED `reasonRequired` on `reason` (the amount differs from the expected total and no reason is given); 400 VALIDATION_FAILED `required` on `reason_note` (the reason is `other` and the note is blank after trimming).
         */
        post: operations["enterMissionCash"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/missions/{id}/events": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Report an event of a mission
         * @description Cahier, "Driver event" (R402). The body is the envelope `event_id`, `occurred_at`, `type`, plus the optional `client_sent_at` and `position`, and the fields of its type: `arrived` moves a mission from `accepted` to `arrived` (pickup or delivery); `pickedUp` (the parcels not scanned go to `canceled`, regles.md line 53), `pickupFailed` and `deliveryFailed` (P1c, LIV-05, LIV-06) need the mission `arrived`, `pickedUp` and `pickupFailed` on a `pickup` mission and `deliveryFailed` on a `delivery` mission (any other pair: 409 `illegalMove`). `deliveryFailed` needs each named parcel `in_transit` (it goes to `delivery_failed`); a parcel with a `rejected` or `agentRequired` proof is `in_transit`, so the driver may send it. The delivery proof is not an event of this route: it goes to `POST /v1/parcels/{id}/proofs`, and a delivery mission finishes when every parcel has a verified proof or a `deliveryFailed`. Event ids are scoped per driver. Replay by event: the same `event_id` with the same mission, `type` and `occurred_at` answers 200 with the current mission and changes nothing. The same `event_id` with another mission, `type` or `occurred_at` answers 409 STATE_CONFLICT with the field `event_id` and the reason `eventReused`, with nothing written (this route replays by event, not by key, so KEY_REUSED is not the code here). A move the mission thread refuses (docs/spec/regles.md line 57, the domain's `checkMissionMove`) answers 409 STATE_CONFLICT with the field `status` and the reason `illegalMove`, with nothing written, and records nothing: the same `event_id` can be sent again. `arrived_at` is the event's `occurred_at` when it is not before the acceptance of the mission and not later than the server's reception time plus a skew setting; otherwise 400 VALIDATION_FAILED on `occurred_at`, with nothing written. An `occurred_at` long before the reception is valid (an event kept offline, LIV-10). The server records its own reception time besides. `client_sent_at` is optional here; when it is sent and differs from the reception time by more than the skew, the phone's clock is untrusted: the event is kept with that mark (`clockUntrusted`, as on proofs) and is not refused. The driver's `position` on each change (regles.md line 55) is optional and kept with the change. Another driver's mission answers 404. The mission is found in any state, so the replay of an event still answers 200 after the mission moved on (for example `finished` by the customer's cancel). The order of the answers: 400 on the body (the shape: `occurred_at` not a time, ahead of the skew, or before the acceptance); 404; 409 `illegalMove` for a mission that can never arrive (`proposed`, `refused`, `expired`); the replay of the same event (200); 409 `eventReused` (the event id was used for another mission, `type` or `occurred_at`), before the state of the mission is looked at; 409 `illegalMove` for any other state than the one the type needs (`accepted` for `arrived`, `arrived` for the three others, or the wrong `kind`); then the time check of `occurred_at`; then, for the three new types, the 400s that need the database: a barcode that is not a parcel of the order (`parcels`, `unknownBarcode`), for `deliveryFailed` a parcel that is not of this mission (`parcels[i].parcel_id`, `unknownParcel`), a `photo_id` unknown, of another mission or already used, also earlier in the same body (`unknownPhoto`, `photoUsed`); then the 409 STATE_CONFLICT with the field `parcels[i].status` and the reason `illegalMove` for a parcel not in the state the type needs (a parcel already `handed_over`, say). These come after the replay and after the mission's own `illegalMove` for two reasons: a replay must answer 200 even when its photo is already used (the photo of a `pickupFailed` is always used by then), and a database answer before the 404 would leak another driver's order. The 400 on the body, first, is the shape only: for the three new types, also `reason_note` missing for `other` (`required`) and a parcel named twice. `unknownParcel` is not a shape 400: the database answers it, after the time check (the order of `deliveryFailed` in the database: `illegalMove`, replay, state, time, then `unknownParcel`, `unknownPhoto`, `photoUsed`, then the parcel state).
         *     A position far from the address does not refuse the event: it raises an alert (R403), and the answer does not say so; the distance is a parameter of the cahier, "Distance d'alerte à la remise", still "À fixer après le pilote" ([À FIXER], no value in the cahier; the delivery proofs of `POST /v1/parcels/{id}/proofs` use the server setting `proof_distance_alert_m`, PROVISIONAL team default 500 m, GOFAST decides). Repeated alerts for one driver go up to the operations manager (R404). On `deliveryFailed` the mission is `finished` once every parcel of the mission is settled (a verified proof, a `deliveryFailed` or an agent's decision); the phone wipes the `offline_check` of the answered parcels.
         */
        post: operations["createMissionEvent"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/missions/{id}/photos": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Upload the photo of a failure (R502)
         * @description Addition to the cahier (plan of #230; the cahier gives no route for the photo of a failed pickup or delivery, R502, LIV-06). The photo goes through the API, not by a presigned upload, because it must be scanned (ClamAV, #216) before anyone can read it: the answer comes after the scan, so every `photo_id` answered is clean and stored. One jpeg or png, 5 MB at most (GOFAST answers, "Pièces jointes", narrowed to the two image types the app takes; the 5-file limit does not apply, one file per request); another type or a larger file answers 400 VALIDATION_FAILED on `file` with the reason `invalidType` or `tooLarge`, a file the scan refuses 422 RULE_REFUSED on `file` with the reason `infected` (nothing is stored), and an unavailable scan or store 503 PROVIDER_UNAVAILABLE (send again). The `photo_id` is usable once: in a `pickupFailed` or `deliveryFailed` event of this mission (one photo per parcel), or as an image (photo or signature) of the delivery proof of a parcel of this delivery mission (`POST /v1/parcels/{id}/proofs`, LIV-07); see `PhotoId`. The order of the answers: 400 on the file; 404 for another driver's mission (the mission is found in any state); replay of the `Idempotency-Key` (the first 201 again, before any state check); then the state. Allowed while the mission is `accepted` or `arrived`. A photo that arrives after the order was cancelled, the mission `finished` or, for a pickup mission only, reassigned (a queued photo, LIV-10; a delivery mission is never reassigned in L1) answers 200 `MissionPhotoNotStored` (`stored` false, reason `missionEnded`), nothing stored, so the phone's queue drains. A mission never `accepted` (`proposed`, `refused`, `expired`) answers 409 STATE_CONFLICT with the field `status` and the reason `illegalMove`. A photo taken offline is kept on the phone and sent when the network returns (LIV-10; on iPhone, when the app is reopened, R407). `Idempotency-Key` (R202): the same key with the same file answers the first 201 again and stores no second photo.
         */
        post: operations["createMissionPhoto"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/missions/{id}/refuse": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Refuse a mission with a reason
         * @description LIV-03, the motivated refusal. Replay by state, checked first: a mission already `refused` by the same driver answers 200 again with no new event, even after `expires_at`. Otherwise the refusals, all with nothing written: 409 STATE_CONFLICT with the field `status` and the reason `expired` (the mission is in status `expired`, or `expires_at` is set and the server's time is after it) or `notOffered` (the mission is in any other state than `proposed`); 400 VALIDATION_FAILED on `reason` (empty, or outside the length settings, G-33). Refusing is allowed while the driver is off duty (a contract choice to confirm; accepting is refused off duty with `offDuty`). Another driver's mission answers 404.
         */
        post: operations["refuseMission"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/order-imports": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Import orders from a CSV or Excel file (PRO-02)
         * @description MER5 (PRO-02, T08, EX08). A merchant sends one CSV or Excel (.xlsx) file, one order per line, with the pickup and the service shared by every line. Each line goes through the same checks and the same price as `createOrder` (R206: the grid in force the day the order is created; a contract's own grid is GES-01 and not built, so today it is the standard grid). The good lines pass and every refused line is explained, column by column (T08); one bad line never stops the others. The answer is the report (`OrderImport`), also read later with `getOrderImport`. With `dry_run` `true` nothing is created: every line is checked and priced, the report says which lines would pass (`valid`) and the estimated total (screen P03); the merchant then sends the file again, without `dry_run`, to create the orders. Limits (GOFAST answers of 6 Nov, "Import"): 10 MB (10 485 760 bytes) and 1 000 lines at most, header not counted, empty lines skipped. The file is read and never stored. Idempotent by key (R202): the same key with the same file and fields answers the first 201 again and creates nothing more; each created order also keeps its own scope, so no line is ever created twice. The dry run and the real send differ in `dry_run`, so the real send needs a new key (the same key answers 409 KEY_REUSED). Refusals of the whole file, with nothing written: 400 VALIDATION_FAILED on `file` with the reason `required`, `invalidType` (neither CSV nor xlsx, read from the content), `tooLarge`, `tooManyLines` (details `max`), `empty` (no data line) or `unreadable` (a broken xlsx, a CSV that is not UTF-8); on `columns.<name>` with the reason `required` for each required column missing from the header; and the usual 400 on the text fields. 422 RULE_REFUSED on `pickup_zone_id` `outOfZone` (not an active délégation), on `pickup_start_at` `slotInvalid` (a window that ends before it starts or is already over), on `payment_mode` `contractRequired` (payment `account` without an approved contract, R104) or `invoiceOverdue` (payment `account` while a monthly invoice of the company is unpaid after its `due_on`, R211), on `account` `phoneNotVerified` (the account's phone, the sender of every order, is not verified, R102: no SMS proof is taken by the import) or `accountSuspended` (staff suspended the company, BO-10; the dry run too), and on `accepted_total_millimes` `quoteChanged` (RV-05: sent with the real send, it is not the `total_millimes` of the lines that pass; nothing is created, the merchant runs the dry run again), and on `accepted_retry_fee_millimes`, `accepted_return_fee_millimes` or `accepted_travel_fee_millimes` `quoteChanged` (R504, R505: sent with the real send, the fee is no longer the one of the dry run; same effect). A fee that changes while the file is being priced answers the same on its field, sent or not. Without these fields the orders take the fees in force, which the report names (`announced_fees`). After a call that created orders and never answered (R202), the same key never gets one of these 422: the answer is the 201 report, with the orders that exist as `created`; the lines that the refusal stops are `refused` with its reason on `order` (`slotInvalid`, `quoteChanged`). So a 422 always means that no order of this file exists under this key. 429 TOO_MANY_ATTEMPTS when the merchant user sent too many imports (dry runs included) in the window, with `Retry-After` (a technical cap, provisional: 30 per hour per user); counted before the lines of the file are read. Credit (R211, MER3): with payment `account`, the lines are counted in file order against the credit left (`getCreditBalance` `available_millimes`); a line whose price would pass it is refused with the line error `order` `creditLimitExceeded`, in the dry run too, and the lines after it are still counted. Each created order is checked again when it is written. PROVISIONAL (MER5, cahier silent): the column names, the shared fields below, one parcel per line, the city matched to a délégation by its name, payments `account` and `cashPickup` only, services `express` and `standard` only, the sender is the merchant's company and the account's phone. The cahier's table names POST and GET /{id} only: there is no list of imports.
         */
        post: operations["createOrderImport"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/order-imports/{id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Read the report of an import
         * @description MER5 (PRO-02, EX08). The report of one import, as `createOrderImport` answered it. Only the members of the company that made it read it: any other caller gets 404 NOT_FOUND (EX08: out of scope is 404), the same as an unknown id.
         */
        get: operations["getOrderImport"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orders": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List orders
         * @description A customer or merchant sees their own account's orders. Staff see all of them (Agent, Opérations, Admin; read only for Logistique and Service client). Newest first, cursor pagination.
         *     The staff filters `q`, `service`, `zone`, `driver_id`, `customer_record_id`, `unassigned` and `late` (BO-03) are for staff only. From P2 (#221), a customer or merchant who sends one gets 400 VALIDATION_FAILED, reason `staffOnly` on that field.
         */
        get: operations["listOrders"];
        put?: never;
        /**
         * Place an order
         * @description Idempotent (R202). The server refuses a quote that expired (410 QUOTE_EXPIRED), a total that is not the quote's (RV-05), a phone that is not verified, a payment on account without a validated contract (R104) and more parcels than the settings allow. An unknown `quote_id` answers 404 NOT_FOUND; an unverified phone answers 422 RULE_REFUSED `phoneRequired` (field `phone_check_id`). The 422 reasons are `quoteChanged` (the grid or `accepted_total_millimes` moved, RV-05; on `sender.slot`, the pickup slot does not start at the `pickup_start_at` of the quote, or the quote has none and this slot carries a night surcharge, ADM4), `phoneRequired`, `contractRequired` (payment `account` from an account that is not a member of a company with an `approved` contract, R104, MER1), `addressMismatch` (an address is not the quoted one), `tooManyParcels`, `freightPayerRequired` (`cashDelivery` without the R607 acceptance), `returnFeeDue` (field `payment_mode`: a private customer with an unpaid return balance orders in cash, R605; checked before the phone proof is spent, and again when the order is written), `invoiceOverdue` and `creditLimitExceeded` (field `payment_mode`, payment `account`, R211, MER3: a monthly invoice of the company is still unpaid after its `due_on`, or the outstanding balance of `getCreditBalance` plus this order's total would pass the contract's `credit_limit_millimes` (the balance's own state is `creditLimitReached`); checked before the phone proof is spent, and again when the order is written, under a lock per company so two orders at once cannot both pass the limit), `accountSuspended` (BO-10, BOR8: staff suspended this customer; field `account`, or `customer_id` in a phone order; for a guest only after the right code; checked before the phone proof is spent, and again when the order is written), `promoInvalid` (field `promo_code`, CMD-10: the code of the quote was stopped, a limit was reached or the company got a contract; its dates are held with the quote (R205); for a guest only after the right code, because the limit per customer is first known there; checked before the phone proof is spent, and again when the order is written; provisional, XA2) and `slotInvalid` (field `service.slot` or `sender.slot`: `scheduled` with no slot, a slot for another service, a window that ends before it starts, a delivery slot or a pickup window already over; checked before the phone proof is spent), and `invalid` on `phone_check_id` for a spent or wrong proof (for a guest, `accountExists` is on `sender.phone`, below). Cash on delivery (`parcel.cod_millimes`, PRO-04): an array whose length is not the number of parcels is 400 VALIDATION_FAILED `length` on `parcel.cod_millimes`; an amount above 0 from an account that is not a merchant is 422 RULE_REFUSED `codMerchantOnly`; `codAboveCeiling` (team decision #189: the cahier only sets the ceiling per driver, R304; refusing the order is our addition) when the cash the driver collects on the order is above the B2B cash ceiling, an admin setting (`cash_ceiling_b2b_millimes` in the pricing settings; provisional 1 000 DT, GOFAST answer of 6 Nov), counted as the COD total plus the order total when the payment is `cashDelivery` or `cashPickup`; both 422 name the field `parcel.cod_millimes`. All of these are checked before the phone proof is spent and before anything is written. The COD amounts are part of the body, so a replay with other amounts is KEY_REUSED. A guest is never a merchant: any COD amount is `codMerchantOnly`, and a cash order of a light account that owes a return fee is `returnFeeDue`; both are answered before the proof is spent. A proof for `sender.phone` lets the order through; the account is marked verified only when that phone is the account's phone. Writes the order, its parcels and the tracking SMS in the outbox in one transaction. The cahier's role list for the route family also names staff.
         *     **Guest (CMD-03, #181, addition):** with no session, the request needs `phone_check_id` (purpose `order`) and an allowed `Origin`. Every refusal of the body comes first; then a phone that has a full account answers 422 RULE_REFUSED `accountExists` on `sender.phone` (the phone is the problem, not the proof) and the proof stays usable (R101: nothing before the right code tells whether a phone has an account). A proof for another phone is `invalid` and is not used up. Otherwise the proof is spent, a light account (no password) is found or made for `sender.phone`, the order is created as it, and the 201 sets the session cookie. Signing up later with the same phone, or the password reset, gives that account a password and keeps its orders. R202: a request that carries `phone_check_id` is idempotent per proof, signed in or not, so the retry of a guest order after its cookie arrived (the same key and body) answers the first order again, with no session set. A guest request with no `phone_check_id` is not kept under any key (422 `phoneRequired`). A light account that owes a return fee gets 422 `returnFeeDue` (R605) and a guest is never a merchant (`codMerchantOnly`): both before the proof is spent. One race stays: if a sign-up takes the light account between the check and the spend, the order is refused `accountExists` with the proof already spent, and the client asks for a new code.
         *     Phone order (BO-04, DR04). Agent, Opérations and Admin create an order on behalf of an existing customer account: `customer_id` is required for them (found with `findCustomer`) and a customer or merchant who sends it gets 400 VALIDATION_FAILED `staffOnly` on that field (a guest too). The order belongs to that customer, its `channel` is `phone` and the staff member is the `actor` of its events. An unknown id, a closed account (R105), a staff account and a driver account all answer the same 404 NOT_FOUND. R102 applies to the customer's phone: when the account's phone is not verified the answer is 422 RULE_REFUSED `phoneNotVerified` (field `customer_id`); there is no staff bypass, and staff do not send `phone_check_id` for the customer. The quote flow keeps the same `quote_id` and validity rules as the customer flow (R204-R206: 410 QUOTE_EXPIRED, `quoteChanged`), and staff send the same `customer_id` to `createQuote`: the order is priced again on the grid of its own account, so a quote made on another grid (no `customer_id`, or before a merchant signed in) is refused with `quoteChanged` when the price or the start of the grid differs. Staff choose among the payment modes the customer's account may use: cash, and the merchant account only for a merchant with a validated contract (R104), else 422 `contractRequired`, and within its credit (R211), else 422 `invoiceOverdue` or `creditLimitExceeded`. In a phone order `sender.phone` must be the customer account's phone (R102), else 422 RULE_REFUSED `phoneRequired` on `sender.phone`, because staff cannot bring an SMS proof for another phone. Every phone order is journaled in the audit log (R805: the staff member, the order and the customer, no phone number, no name). Served from P2c (#221).
         */
        post: operations["createOrder"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orders/{id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Read one order
         * @description An order of another account answers 404, not 403 (regles.md:153).
         */
        get: operations["getOrder"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        /**
         * Change an order before pickup, with a new price
         * @description BO-04 ("modification avant enlèvement avec recalcul du prix"), DR06 (Ops, Agt, Log, Adm). Only the fields sent change; the others keep their stored value. Editable while the order is `received` or `confirmed` (PROVISIONAL: a `pickup_failed` order goes back to `confirmed` with `rescheduleOrder` first, which owns the new pickup window of that case). The price: when a price input changes (`service.code`, `parcel.type`, `parcel.parcels`, `parcel.fragile`, `parcel.packaging`, `parcel.declared_value_millimes`, or the zone of an address), it is computed again from the whole order as it would be after the change, with the grid in force on the day the order was created (R206) and the settings of today, line by line (R204). When no price input changes, the stored lines and total stay as they are, but for the night surcharge below. The surcharges (ADM4, R207, PROVISIONAL: the cahier does not say) are the exception to "the settings of today": the order keeps the `rain` and `demand` it was created with, and gains none. `night` follows the pickup slot: a new `sender.slot` that starts in the night hours adds it while it is on, one that starts outside them removes it, and an order that has it keeps its amount in another night slot. Only the `surcharge` line and the total then move. `surcharges` names them all before the change is accepted. CMD-10 (provisional, XA2): the order keeps its promo code. When the price is computed again, so is the discount, with the terms of that code, even when it has ended or was stopped since. Two steps on the same route: with `accepted_total_millimes: null` nothing is written and the answer (`applied: false`) shows the new price and the fields that would change; sent again with that total, the change is written (`applied: true`). Replay by state: while the order is editable, a body with a total that changes nothing answers 200 `applied: true` with `changed` empty and writes nothing (with a null total: `applied: false`, `changed` empty). What never changes here (PROVISIONAL, the cahier does not list the fields): the customer, the sender's phone (R102), the payment mode and the freight payer, the COD amounts (frozen at creation) and the number of parcels (their codes may be on labels already). The status does not change either: a `confirmed` order whose new address has no pin keeps its status and shows `address_unconfirmed: true`. When `service.code` changes away from `scheduled`, the stored delivery slot is cleared. A written change goes in the audit log (R805) with the names of the fields and both totals, never their values. A new recipient phone (R406, personal data): every link of the order sent before stops working (404, as an unknown link), the position the recipient shared is erased, and the recipient SMS of the creation goes to the new phone with a new link. `recipient.sms_locale` is the agent's choice of language (R903): it replaces the stored one, also a language the recipient picked on the link, and is listed in `changed` when it differs. Refusals, with nothing written: 409 STATE_CONFLICT on `status`, reason `notEditable` (any other status), or `missionOpen` (a pickup mission is proposed, accepted or arrived: Logistique, Opérations or Admin take it back first with `unassignMission`; PROVISIONAL); 422 RULE_REFUSED `quoteChanged` on `accepted_total_millimes` (not the total computed now), `outOfZone` or `addressUnconfirmed` on `sender.address` or `recipient.address` (R201), `slotInvalid` on `sender.slot` or `service.slot` (the rule of the slots of the create), `parcelCountChanged` on `parcel.parcels`, `tooHeavy` on `parcel.parcels.<i>.weight_g` (as the quote), and the cash ceiling reason of the create on `accepted_total_millimes` when the new price takes the cash of the order over the ceiling (`codAboveCeiling`), and, for an order paid on `account` whose new total is higher, the reasons of the payment on account on `accepted_total_millimes` (R104, R211, MER3): the increase alone is checked, `contractRequired`, `invoiceOverdue` or `creditLimitExceeded` (the increase passes what is left of the limit), also with a null total. The answer does not depend on the staff role that edits. A change that does not raise the total is never refused for credit (PROVISIONAL, cahier silent on edits).
         */
        patch: operations["editOrder"];
        trace?: never;
    };
    "/v1/orders/{id}/cancel": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Cancel an order
         * @description R212. Free before the driver arrived, with a fee after, and after the pickup a claim instead. Replay by state: an order that is already canceled answers 200 again with no new event. Refusals, all with nothing written: 422 RULE_REFUSED `feeRequired` when `accepted_fee` is not the fee that applies now, or `accepted_fee_millimes` is not its amount (missing with `applies`, sent with `none`, or another number); 409 STATE_CONFLICT with the field `status` and the reason `claimOnly` (after the pickup) or `notCancellable` (a final state).
         */
        post: operations["cancelOrder"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orders/{id}/confirm": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Confirm an order that waits for an agent
         * @description R209, D8. The system confirms an order by itself only for a verified customer under the amount set in the settings; an agent confirms the others. Replay by state: an order that is already confirmed answers 200 again with no new event. An order that is not waiting for confirmation (for example canceled) answers 409 STATE_CONFLICT with the field `status` and the reason `notWaitingForConfirmation`.
         */
        post: operations["confirmOrder"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orders/{id}/proofs": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Read the proofs of delivery of an order (sender)
         * @description CLX2 (SUI-05 "Preuve de livraison consultable par l'expéditeur"; LIV-07 code, signature, photo). Addition to the cahier (its route table names no read of a proof). The proof that delivered each parcel of the caller's own order: one item per parcel handed over, in parcel order. Same scope as `getOrder` for the two sender roles: an individual reads the orders of the account, a merchant the orders of the company; an order of another account answers 404 like an unknown one (regles.md:178). An order with no parcel handed over yet answers 200 with an empty list. Only a proof the server accepted is here: a proof it refused (R401, R402) is never in this answer. The answer never holds the code itself, the position, the driver or the validator, and an R403 alert stays with the staff. PROVISIONAL (cahier silent): the sender sees the recipient's signature and the photo as the driver took them. The recipient link (R406) and the public tracking (R405) do not carry the proof.
         */
        get: operations["getOrderProofs"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orders/{id}/rating": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Read the rating of a delivery (customer)
         * @description ESP-07 (level 2, mockups AC14 and AC15). Addition to the cahier (its route table names no rating). Says whether the caller can rate the delivery of their own order, and what they gave. Same scope as `getOrder` for the two customer roles: an individual reads the orders of the account, a merchant those of the company; another account's order answers 404 like an unknown one. While `state` is `open` it gives the driver's first name (AC15), nothing else about them. It never shows the stars the recipient gave through their link: only that the delivery is already rated (`rated_by`).
         */
        get: operations["getOrderRating"];
        /**
         * Rate the delivery of an order (customer)
         * @description ESP-07 (level 2, mockup AC15): one to five stars, quick words and an optional comment about the delivery. One rating per delivery, from the customer who ordered or from the recipient (`updateRecipientLink`), whoever answers first; it is never changed afterwards. It counts for the driver of the last hand-over of the order. Staff read it on the driver's page (`getDriverRatings`); the driver never sees who rated. PROVISIONAL (cahier silent): one rating for the two, no change afterwards, and 30 days to rate after the order ends. Replay by state: the same stars, words and comment as the caller's stored rating answer 200 with nothing written. Refusals, 409 STATE_CONFLICT on `stars`, nothing written: `notDelivered` (the order has not ended with a parcel handed over), `alreadyRated` (another rating is stored, by the customer or the recipient), `ratingClosed` (the delay is over).
         */
        put: operations["rateOrder"];
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orders/{id}/reschedule": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Give a failed pickup a new window
         * @description B2, DR10, R7. An order in `pickup_failed` goes back to `confirmed` with a new pickup window, and waits for a new assignment. The window is checked by the one rule of the slots (the same as when an order is created), with the delivery slot stored on the order and the server clock: it must end after it starts, not be over, and for a `scheduled` order start before its delivery slot ends. Replay by state: an order already `confirmed` with this window answers 200 again with no new event. Refusals, with nothing written: 422 RULE_REFUSED, reason `slotInvalid` on `slot`, or on `service.slot` when the stored delivery slot of a `scheduled` order is already over (the order needs a new delivery slot, which this route does not change: staff cancel instead); 409 STATE_CONFLICT, reason `staleFrom` (the order is not in `from`).
         */
        post: operations["rescheduleOrder"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orders/{id}/slip": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Download the order slip as a PDF
         * @description CLX1 (CMD-06 "bon de commande PDF"; W16 and C03, the "Bon de commande" button). Addition to the cahier (its route table names no slip route). Same roles and scope as `getOrder`: an order of another account answers 404 like an unknown one (regles.md:153). The file is made on each call from the order as it is now, never stored: a slip downloaded after an edit (BO-04) shows the new values, and the slip of a canceled order says so. It holds the tracking number, the date, the state, the sender and the recipient (name, phone, address), the offer, the pickup window, the parcels, the price line by line (R204), the total, the payment mode, and the cash on delivery when there is one (never part of the total, R708). The delivery window of a scheduled order is not on it: the order read does not carry its start. The parcel count and the weight include every parcel of the order. It is not an invoice and says so. LIV-05 BO-08: it shows the barcode (Code 128, the same as the parcel labels) of every parcel that is not canceled and has one, with "n / total" when there are several; no such section when there is none. A name, phone or address erased with the account (R105) is left out. `lang` picks the language of the labels (R901, French by default); Arabic is written right to left, and numbers, amounts and codes stay left to right. PROVISIONAL (the cahier gives no layout): one A4 page for one or two parcels (more with more parcels or an unusually long text), laid out like the invoice (INV7), the barcodes after the totals, two to a line; available in every state of the order; file name `<tracking number>.pdf`.
         */
        get: operations["getOrderSlip"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orders/{id}/weight-price": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Accept or refuse the price of a parcel heavier than declared
         * @description R208 (reponses-gofast.md: above the tolerance, the merchant accepts the new price before the delivery), RA9. A member of the company that owns the order answers the open `weight_price` of the order. `accept`: the order takes the new total and lines, the invoice follows, and the delivery can be offered. `refuse`: the price stays, the delivery stays on hold and staff decide; a refused price can still be accepted while it is open. The fees the order announced (new attempt, return, travel) never move. Silence charges nothing: the parcels wait. Replay by state: the answer already given to the same total answers 200 again, with nothing written. Refusals, with nothing written: 422 RULE_REFUSED `quoteChanged` on `total_millimes` when it is not the total that waits now (staff weighed again, RV-05: read the order again); 409 STATE_CONFLICT on `decision`, reason `notWaiting` (no price waits: none was asked, it was accepted, the weight was corrected, the heavy parcels went back, or the order is over) or, for `accept`, `deliveryRunning` (a driver is on the delivery of the order's other parcels and was told what to collect: accept once it is over). An order of another company is 404.
         */
        post: operations["answerWeightPrice"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/parcel-labels": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Print the parcel labels of one or more orders as a PDF
         * @description MER8 (PRO-06 "Étiquettes A6 ou thermiques avec code-barres", screen P09) and BO-08 ("un code-barres par colis"). Addition to the cahier (its route table names no label route). One A6 page per parcel: the recipient's name, the phone with its middle digits hidden as on P09, the address line, the landmark when there is one, the city, and the parcel's own barcode (one per parcel) with its text under it. No amount is printed. The orders come in the order sent, their parcels by number; "n / total" counts the parcels of the order that are not canceled. The file is made on each call and never stored. A merchant prints the orders of their own company, and only the parcels still to be picked up (`to_collect`). PROVISIONAL (the cahier is silent): the staff roles of DR10 (operations, agent, logistics, admin) print any order, and every parcel still on its way to the recipient (`to_collect`, `taken`, `at_depot`, `in_transit`, `delivery_failed`); never `returning`, because the label names the recipient, nor `canceled`, `handed_over`, `returned` or `lost`; one A6 page per parcel. The other parcels, and a parcel stored without a barcode, are left out. `parcel_id` prints that parcel alone, with the same "n / total"; it must belong to one of the orders sent. Refusals: 400 when `order_id` is missing, repeated with the same id or sent more than 50 times; an order that is unknown or (for a merchant) of another account, or a `parcel_id` of none of the orders sent, answers 404 for the whole request; 409 STATE_CONFLICT (field `order_id`, reason `noParcelToLabel`) when no parcel is left to print. Thermal labels are L2 (decision of 4 Nov 2026), so there is no format to choose. `lang` picks the language of the labels (R901). PROVISIONAL (MER8, the cahier gives no symbology or limit): Code 128, which the driver app already scans; 50 orders per call.
         */
        get: operations["getParcelLabels"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/parcels": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List parcels by state (queue of undelivered parcels)
         * @description Addition to the cahier (plan of #230, 26c-5, BO-08, BO-09; the table has no collection route for parcels). Staff roles of DR09 (Ops, Agt, Log, SC, Adm; every other role gets 403). Exactly one of `status`, `queue` and `q` is sent (400 otherwise, field `queue`, reason `exactlyOne`). `queue` is one tab of the parcels screen (A08), soonest `deadline_at` first (parcels with no deadline after those, newest order first), with the `counts` of every tab. The tab `agent_validation` is sorted by the request instead, oldest first. `q` is what a hand scanner reads or a person types: a parcel barcode gives this parcel, a tracking number every parcel of the order, by position; upper or lower case, with or without dashes; anything else gives an empty page. `status` is repeatable, so a screen asks for the states it shows (for example `delivery_failed`). With `status`: Newest failure first (the `at` of `last_failure`; parcels with no failure after those, newest order first), cursor pagination. Failed pickups stay on `GET /v1/orders?status=pickup_failed` and the 26a reschedule. The photo of the last failure is read with `GET /v1/photos/{id}`.
         */
        get: operations["listParcels"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/parcels/{id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * One parcel, its weight and its moves (staff)
         * @description BO-08, DR09 (BOR6, A08). Addition to the cahier: the page a scan opens. Same roles as `GET /v1/parcels`. An unknown id answers 404.
         */
        get: operations["getParcel"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/parcels/{id}/delivery-validation": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Validate the delivery of a parcel after calling the recipient
         * @description LIV-07, R401, T15. Addition to the cahier. A staff member who called the recipient validates the driver's request, on the parcel page. Roles as DR05 (R209, "un agent"). `request_id` is the request the person saw (`ParcelDetail.agent_validation`). The validation moves no parcel: the driver stays the one who hands over, with `signatureAndPhoto` on `POST /v1/parcels/{id}/proofs`. It is written to the audit log, and the driver's app is told to read again (`driver.mission` on `/v1/live`). Replay by state: a request already validated answers 200 with the first person and time, also after it was used, and nothing is written. Refusals, with nothing written: 404 (unknown parcel, or no request with this id on this parcel), 409 STATE_CONFLICT `requestOver` (the mission is not `arrived` any more, the parcel is not `in_transit`, or the request is not of the live delivery mission).
         */
        post: operations["validateDelivery"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/parcels/{id}/depot": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * A picked up parcel arrives at the depot
         * @description BO-08, DR10 (BOR6). `taken` to `at_depot` (regles.md, parcel states: passage through the depot or a check); an order still `picked_up` goes `in_transit`. A delivery offer nobody accepted, made before any parcel of the order passed through the depot, is withdrawn, so the order waits in the dispatch queue. A failed delivery comes back with `POST /v1/parcels/{id}/retry` or `/return`. Replay by state: a parcel already `at_depot` answers 200 again with no new event. Refusals, with nothing written: 409 STATE_CONFLICT, reason `staleFrom` (the parcel is not in `from`), `notReceivable` (not a `taken` parcel) or `pickupOpen` (the driver has not finished the pickup).
         */
        post: operations["receiveParcel"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/parcels/{id}/found": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * A lost parcel is found (back to the depot)
         * @description DR10 (depot work, Admin included). A parcel declared lost that turns up goes back to `at_depot`; a final order stays final (H4). A delivery offer nobody accepted is withdrawn when this parcel adds cash that takes its driver past R304, also when the logistics manager had approved the smaller total; the order then waits in the dispatch queue. Replay by state: a parcel already in `at_depot` answers 200 again with no new event. Refusals, with nothing written: 409 STATE_CONFLICT, reason `staleFrom` (the parcel is not in `from`) or `notLost`.
         */
        post: operations["foundParcel"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/parcels/{id}/hand-back": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Record that a returning parcel is back with the sender
         * @description INV4 (R501, R605, R606, R607, DR10). Staff record that a parcel on its way back (`returning`) is back with the sender. The parcel goes to `returned`; when it was the order's last open parcel, the order ends (`returned` or `partially_delivered`) and its invoice is issued at commit (R601). PROVISIONAL (INV4): the cahier's trigger for Rendu is the scan at the sender (regles.md "États d'un colis"); until the driver app has that scan, staff record it here. `fault` says who caused the return (R606). `none`: the freight stays due and the return fee the order announced (R504) is charged to the sender, also when the recipient refused a parcel whose freight they were to pay (R607); for an individual the fee counts in the return balance at once (R605). `gofast`: no return fee is charged. This route writes nothing for the credit note: customer service proposes it with `POST /v1/credit-notes` and the usual three people follow (R803); money already received is paid back with a traced refund (`POST /v1/refunds`). PROVISIONAL (INV4): the fee is the one in the price settings when the order was created; a fee of 0 charges nothing. Replay by state: a parcel already `returned` answers 200 again with nothing written; the first `fault` and `reason` stand, a replay with others changes nothing. Refusals, with nothing written: 400 VALIDATION_FAILED `required` on `reason` when `fault` is `gofast`; 409 STATE_CONFLICT, reason `staleFrom` (the parcel is not in `from`) or `notReturning`.
         */
        post: operations["handBackParcel"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/parcels/{id}/loss-declarations": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Declare a parcel lost (first step)
         * @description DR11, regles.md:52. The loss is declared here and validated by someone else (`/v1/loss-declarations/{id}/validate`). The parcel does not move yet. Replay by state: the person who already declared this parcel and whose declaration is still open gets it back with 200 and no new row. Refusals, with nothing written: 409 STATE_CONFLICT with the field `from` and the reason `staleFrom` (the parcel is elsewhere) or `notLostable` (the domain has no `lost` from that state); 409 with the field `parcel` and the reason `alreadyDeclared` (an open declaration of someone else).
         */
        post: operations["declareLoss"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/parcels/{id}/proofs": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Send the delivery proof of a parcel
         * @description Cahier, `POST /v1/parcels/{id}/proofs` (Driver own, Event); LIV-06, LIV-07, R401, R402, R403, R404. The driver of the delivery mission that holds the parcel, the mission `arrived`, sends the recipient's code, checked online or offline, or a photo proof (below). The parcel is `in_transit`: it went there when the driver accepted the delivery mission (see `Mission`, "The delivery leg"). Every parcel has a code, but the code reaches the recipient only through the recipient link (SUI-02, not built yet), so the photo kinds are how a delivery can end meanwhile.
         *     The proof kinds, by the parcel's `proof_level` (regles.md section 4, the strongest proof wins; a stronger kind is accepted for a lower level). `code`: every level. `photo` (one photo, the `position` required: 400 `required` on `position` without it): `codeOrPhotoWithPosition` only. `signatureAndPhoto` (a signature image and a photo, the `position` optional): `codeOrPhotoWithPosition` and `codeOrSignatureAndPhoto`. At `codeOrAgentPhoneWithSignatureAndPhoto` (cash on delivery) a proof without the code needs an agent on the phone (LIV-07, regles.md section 4): a `photo` there always answers 422 RULE_REFUSED `proofKindNotAllowed` on the field `proof.kind` (step 4b), and so does `signatureAndPhoto`, unless there is a validation of this parcel and this delivery mission that is not used yet (`POST /v1/parcels/{id}/validation-requests`, then `POST /v1/parcels/{id}/delivery-validation`). A kind the level does not take answers `proofKindNotAllowed` too. A gated parcel (step 6) is the exception: it answers 422 `agentRequired` for every kind the level allows (a kind the level does not allow answers `proofKindNotAllowed` first, step 4b). At any level, a gated parcel with such a validation takes `signatureAndPhoto`; every other proof is still refused. Codes are never reopened by a validation. A verified `signatureAndPhoto` of a parcel with such a validation uses it, at every level, in the same transaction, and stores one more proof of kind `agentPhone` (no image) with the agent as `validated_by` and the time of the validation as `captured_at`, next to the `signature` and `photo` proofs. A rejected proof (a time check, for example) and a lone `photo` leave the validation usable. With an agent's validation, `occurred_at` is the time of the hand-over, after the validation. The images are photos of `POST /v1/missions/{id}/photos` of the parcel's delivery mission, unused: each is marked used. A photo proof is stored as one proof per image (`photo` or `signature`, `code_verified` false, with `position` and `occurred_at`); when it is verified the parcel is `handed_over` exactly as with a right code. It follows the offline time and state rules below (the phone may queue it, R407): no code is compared and nothing counts for R401, but the R401 gate applies to every kind the level allows (a gated parcel answers 422 `agentRequired` for a photo too). A photo proof on a mission that never arrived answers 409 `illegalMove`. The 400s for the photos (`proof.photo_id` or `proof.signature_photo_id`, reason `unknownPhoto` for an unknown one, one of another mission or another driver, `photoUsed` for a used one or the same id twice in the body) are answered by the database, as on `POST /v1/missions/{id}/events`: step 4a below. A photo is marked used when a proof row is stored (`verified` or `rejected`), not on a 400 or a 422. A photo proof carries no `checked_offline`: it always follows the offline time and state rules (steps 5 and 6), it has no upper time cap from the offline validity setting (provisional, team choice): `occurred_at` is not before the acceptance or the arrival, not after the reception plus the skew, and never before the driver's previous event on the same mission, and `client_sent_at` is within the skew (`clockUntrusted`); a late queued proof is still caught by `missionEnded` or `stateChanged`. The R401 count is not touched.
         *     The order of the answers, the first that applies. 1. 400 VALIDATION_FAILED on the body (shape; `occurred_at` ahead of the reception plus the skew setting, or before the acceptance). 2. 404: the parcel is found in any state, with the proof, and is the driver's when one of his delivery missions holds it (L1 has no removal or reassignment of a delivery-leg driver, so the mission keeps its driver); any other parcel, or an unknown one, 404. 3. Replay, before any state check: the same `event_id` with the same parcel and `occurred_at` answers again the first verdict and changes nothing, 200 `verified` or `rejected`, or the same 422 an online wrong code got first (it is recorded under its `event_id`, so a resend after a lost answer does not count the failure twice). 4. The same `event_id` with another parcel or `occurred_at`: 409 STATE_CONFLICT, field `event_id`, reason `eventReused`. Event ids are scoped per driver. 4a. For a photo kind only, 400 VALIDATION_FAILED on `proof.photo_id` or `proof.signature_photo_id` (`unknownPhoto`, `photoUsed`), after the replay and `eventReused` and before the state step. 4b. 422 RULE_REFUSED `proofKindNotAllowed` on `proof.kind`: the kind that the parcel's `proof_level` does not take (also before the state step, after 4a; an agent's validation, above, makes `signatureAndPhoto` allowed at the agent level; on a parcel no longer `in_transit` a used one does too, so that the state step answers, as at any level). 5. A state that no longer allows the proof (the order cancelled, the mission `finished` or not `arrived`, the parcel not `in_transit`; a cancel is refused once a parcel is taken, regles.md lines 45, 47 and R212 line 86, so this is a safeguard): an online proof answers 409 `illegalMove`. An offline proof is compared by time: its `occurred_at` is compared with the moment the state ended (the cancel time, the finish time of the mission, the moment the parcel left `in_transit`). A proof captured after it answers 200 `rejected` with the reason `missionEnded`, so the phone's queue drains, stored with `code_verified` false. A `missionEnded` rejection makes no compare, does not count for R401 and does not trigger the `agentRequired` gate of step 6. A proof captured before that moment, but received after the parcel left `in_transit` (it went `delivery_failed`, `lost` or `handed_over` by an agent) or the mission finished, is compared (the time checks, then the code) and stored with `code_verified` set to the result, but it changes no state, whatever the code: the parcel does not move to `handed_over`. The answer is 200 `rejected` with the reason `stateChanged`, an agent alert goes out (R407), and it does not count for R401 and does not trigger the gate of step 6. 6. The R401 gate: a parcel that has a proof rejected with the reason `codeInvalid`, or whose failure count reached the R401 limit, answers 422 RULE_REFUSED `agentRequired` for any further proof, online or offline, before the code is compared (or, for a photo kind, before the time checks); nothing is stored (`signatureAndPhoto` with an agent's validation that is not used yet passes the gate). The field is `proof.code` for a code proof and `proof.kind` for the others. The phone drops the queued item on this answer. The gate and its count are those of the current delivery mission: a new try (R501) has a new code and starts open. The gate closes ONLY on a wrong code (R401, "codes faux répétés"; R402 asks only for a time check). A time rejection (`timeOutOfWindow`, `clockUntrusted`), `missionEnded` and `stateChanged` do not close the gate and do not count for R401: a wrong phone clock must not block the online retry (PROVISIONAL, Helmi's choice). 7. The code is compared (below).
         *     The R401 count belongs to the parcel on this delivery mission (a new try, R501, has a new code and starts again at zero) and is kept by the server, changed atomically under a row lock on the parcel (parallel tries, T53). Each proof sent adds its `offline_failed_attempts`, then its own guess, to the count before the compare. A right code that arrives while the count is within the limit is still `verified` (T53), whatever the wrong tries before it. A wrong code online answers 422 RULE_REFUSED on `proof.code` with the reason `codeInvalid` and `details.attempts_left`, stores no proof; when the count reaches the R401 limit the answer is 422 `agentRequired` and the parcel goes to an agent. The R401 limit is a server setting with no value ([À FIXER], GOFAST decides). A right code answers 200, `proof_status` `verified`: the parcel is `handed_over` and the proof is stored with `code_verified` true.
         *     Offline (`checked_offline: true`) the server re-checks everything on reception, including the time: `occurred_at` not before the acceptance or the arrival, not after the reception plus the skew, not after `valid_until` of the `offline_check` nor the code's expiry, and never before the driver's previous event on the same mission (his other missions do not count: a proof may leave the phone late, R407); and `client_sent_at` compared with the reception time (a gap over the skew means the phone's clock is untrusted; `client_sent_at` is required here). The time checks come first: when one fails, the code is NOT compared (the reason would tell whether the code was right, an oracle), and that rejection makes no compare and adds no guess of its own to the count; the phone's reported `offline_failed_attempts` are added to the count for every proof sent, this one included (stated here once). When all checks pass the answer is `verified`. When the offline check passed on the phone but the server check fails, the answer is 200 and not 422: `proof_status` `rejected` with a `reason` (`codeInvalid`, `timeOutOfWindow`, `clockUntrusted` or `missionEnded`), the parcel stays `in_transit`, the proof is stored with `code_verified` false, an agent alert goes out, the phone does not resend the item. A rejected offline proof with the reason `codeInvalid` is a rejected proof for the gate (a time rejection is not): the next proof of the parcel answers 422 `agentRequired` (step 6), so the driver cannot guess the code by sending proofs again. `offline_failed_attempts` at or over the attempts the server has left for the parcel (the R401 limit minus the failures the server counted, read at reception; not the `max_attempts` the phone was given, which moves between reads) is the same rejected path plus a driver alert (R404). After a rejected proof the parcel's `offline_check` is null on the next read.
         *     A gated parcel, like a parcel at the agent level, is settled by an agent: the driver asks, the agent calls the recipient and validates, and the driver sends `signatureAndPhoto`. The agent's act alone moves no parcel. With no validation the parcel stays `in_transit`, so it ends by the driver's `deliveryFailed` on the events route and then R501 (regles.md line 48: retry or return from `delivery_failed`; `in_transit` does not go to `returning`, line 47), or by a loss declaration (`POST /v1/parcels/{id}/loss-declarations`, `declareLoss`; Perdu is allowed from `in_transit`, regles.md line 47). The mission finishes when every parcel is settled (a verified proof, a `deliveryFailed` or an agent's decision; `mission_status` in the answer). R407: the back-office alerts if a proof is missing after the end of the mission. R403, for every proof kind that has a `position`, the code included: when the distance from the delivery address to the `position` is over the server setting `proof_distance_alert_m` (PROVISIONAL team default 500 m, proposed by the team, the cahier gives no value, [À FIXER] GOFAST decides; empty = no alert), the proof still passes and a staff alert goes out (rule R403, the agent); the answer does not say so. No alert without an address position or a `position`. R404: when the delivery-proof alerts of one driver (R401, R402, R403, a tampered app, R407) reach the server setting `driver_alerts_escalate_count` (PROVISIONAL team default 3, [À FIXER] GOFAST decides) within `driver_alerts_window_hours` (PROVISIONAL team default 168, [À FIXER] GOFAST decides), one alert goes up to the operations manager, once per driver and day. The phone wipes the `offline_check` of the answered parcel. R403 is checked on verified proofs only. R404 is deduped to one escalation per driver per Tunis day. A queued photo proof whose upload is refused because the mission ended (`POST /v1/missions/{id}/photos` answers `MissionPhotoNotStored`) is dropped by the phone: the parcel was settled another way, and the R407 missing-proof alert covers it. Offline settings (validity, bits, iterations, alert count of R404) are server settings, PROVISIONAL, listed on `OfflineCheck`.
         */
        post: operations["createParcelProof"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/parcels/{id}/retry": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Try a failed delivery again (back to the depot)
         * @description DR10, R501. A parcel whose delivery failed goes back to `at_depot`; the next delivery leaves with a driver (#49, #50). Never to `in_transit` (R2). A delivery offer nobody accepted is withdrawn when this parcel adds cash that takes its driver past R304, also when the logistics manager had approved the smaller total; the order then waits in the dispatch queue. Replay by state: a parcel already in `at_depot` answers 200 again with no new event. Refusals, with nothing written: 409 STATE_CONFLICT, reason `staleFrom` (the parcel is not in `from`) or `notRetryable`. Once the parcel failed two times (R501, `DELIVERY_ATTEMPTS_MAX`), 422 RULE_REFUSED with the reason `attemptsExhausted`: only a return remains.
         */
        post: operations["retryParcel"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/parcels/{id}/return": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Send a parcel back to the sender
         * @description DR10, R501, R503. Staff decide a return after a failed delivery, or for a parcel at the depot, with a required reason, whatever the number of attempts. The parcel goes to `returning`. The 24 h without an answer (R503) that starts a return by itself is the worker's, not this route's. Replay by state: a parcel already `returning` answers 200 again with no new event. Refusals, with nothing written: 409 STATE_CONFLICT, reason `staleFrom` (the parcel is not in `from`) or `notReturnable`.
         */
        post: operations["returnParcel"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/parcels/{id}/validation-requests": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Ask an agent to validate the delivery by phone
         * @description LIV-07, R401, T15 (regles.md section 4: "à défaut, un agent valide au téléphone, avec signature et photo"). Addition to the cahier. The driver of the delivery mission that holds the parcel, the mission `arrived` and the parcel `in_transit`, asks for an agent. An agent is needed at the level `codeOrAgentPhoneWithSignatureAndPhoto`, and at any level once the R401 gate is closed (see `POST /v1/parcels/{id}/proofs`). Every level may ask all the same: a phone can lock a parcel after wrong codes typed offline, which the server has not heard of, and a signature with a photo on an agent's word loosens no level. The agents get an `agentValidationRequested` alert. A request belongs to the parcel on this delivery mission: a new try (R501) needs a new request and a new validation. Replay by state: asking again answers the first request, with no second alert. No body. Refusals, with nothing written: 404 (not a parcel of one of his delivery missions, or unknown), 409 STATE_CONFLICT `illegalMove` (the mission is not `arrived`, or the parcel is not `in_transit`).
         */
        post: operations["requestAgentValidation"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/parcels/{id}/weight": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Record the weight measured on a parcel
         * @description BO-08, R208, DR10 (BOR6). For a parcel GOFAST holds and has not delivered: `taken`, `at_depot` or `delivery_failed`. A new weight replaces the last one; each change is in the audit log with the weight before and after. Above the tolerance the sender is told by SMS, before the invoice. For a private customer the price does not change. For a merchant (RA9) the order is priced again at the measured weights that are above the tolerance: a higher total waits in `weight_price` for the merchant (`answerWeightPrice`) and the delivery is on hold, an offer nobody accepted being withdrawn; a total of the accepted weights that is lower (a corrected weight) applies at once, never under the freight already collected (the rest is a credit note, R803). A parcel nobody accepted a price for is never charged through another one. Replay by state: the weight already stored answers 200 again, with no new audit event and no new SMS. Refusals, with nothing written: 409 STATE_CONFLICT, reason `staleFrom` (the parcel is not in `from`) or `notWeighable`, or `deliveryRunning` (a merchant's order whose delivery a driver accepted and has not finished).
         */
        post: operations["weighParcel"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/password-resets": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Set a new password after a verified phone
         * @description Addition to the cahier. The phone must have been verified for the purpose `reset`. The answer is the same whether or not the phone has an account (so it does not tell whether one exists; a choice of this contract, not a rule of the cahier).
         */
        post: operations["createPasswordReset"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/payments": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List payments
         * @description INV3 (FIN-05, DR26, A21). The accountant's list of payments, valid and canceled, newest first (by `entered_at`), cursor pagination. Canceled ones stay listed with their trace (R608, R706).
         */
        get: operations["listPayments"];
        put?: never;
        /**
         * Enter an offline payment
         * @description INV3 (FIN-05, R608, DR26). The accountant enters a payment received in cash, by transfer or by cheque, with its reference and date, against one invoice. The invoice's `due_millimes` goes down and its status becomes `partial` or `paid` (the invoice itself never changes, R602). Idempotent by key (R202). Refusals, with nothing written: 400 VALIDATION_FAILED `required` on `reference` (blank after trimming); 422 RULE_REFUSED, reason `invoiceNotFound` on `invoice_id` (no such invoice), `exceedsDue` on `amount_millimes` (more than what is still due, also on a paid invoice), `futureDate` (after today in Africa/Tunis) or `monthClosed` (its accounting month is closed, XA10) on `paid_on`. 409 KEY_REUSED when the key was used with other content. R605: when the invoice carries return fees, a payment goes to the freight first, then to the return fees; the return balance that blocks cash orders drops by what reaches the fees (PROVISIONAL order, INV3: the cahier does not say).
         */
        post: operations["createPayment"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/payments/{id}/cancel": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Cancel a payment, with a trace
         * @description INV3 (FIN-05, R608, DR26). The accountant cancels a payment (a bounced cheque, an entry error) with a reason. The payment is never deleted: it stays with `canceled_at`, `canceled_by` and `cancel_reason`, and an audit event is written (R706: management reviews canceled payments). The invoice's `due_millimes` goes back up. A `cashSession` payment may be canceled too (PROVISIONAL, INV3: the cahier does not say; for an entry error): it comes back only if the driver's amount is corrected (FIN-06), and the cash session itself is not changed. Idempotent by key (R202). Refusals, with nothing written: 400 VALIDATION_FAILED `required` on `reason` (blank after trimming); 404 for an unknown payment; 409 STATE_CONFLICT, reason `alreadyCanceled`, or reason `codPayout` (a payment taken from a COD payout, MER4, is never canceled); 409 KEY_REUSED when the key was used with other content.
         */
        post: operations["cancelPayment"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/payments/{id}/proof": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Read the proof of a payment
         * @description Addition to the cahier (INV5, FIN-05, DR26). The bytes of the proof attached with `POST /v1/payments/{id}/proof`, as a pdf, a jpeg or a png (the `content_type` of `Payment.proof`). Accountant only. A proof exists here only after the scan, so there is no pending state. An unknown payment, or a payment with no proof, answers 404.
         */
        get: operations["getPaymentProof"];
        put?: never;
        /**
         * Attach the proof of a payment (FIN-05)
         * @description Addition to the cahier (INV5, FIN-05 "justificatif", DR26). The accountant attaches the document that backs a payment (the transfer slip, the cheque image, the cash receipt). The file goes through the API, not by a presigned upload, because it is scanned (ClamAV) before it is stored, as for `POST /v1/missions/{id}/photos`; the answer comes after the scan. One pdf, jpeg or png, 5 MB at most (GOFAST answers, "Pièces jointes"). PROVISIONAL (INV5): one proof per payment, never replaced, so the trace of R608 stays; a wrong proof means cancel the payment and enter it again; a canceled payment still takes a proof; a `cashSession` payment takes none (cahier silent on all three). Idempotent by key (R202): the same key with the same file answers the first 201 again and stores nothing more. Refusals, with nothing stored: 400 VALIDATION_FAILED on `file` with the reason `invalidType` or `tooLarge`; 404 for an unknown payment; 409 STATE_CONFLICT on `proof`, reason `proofExists` (the payment already has a proof); 409 KEY_REUSED when the key was used with another file; 422 RULE_REFUSED on `file` with the reason `infected` (the scan refuses the file), or the reason `cashSessionPayment` when the payment's `source` is `cashSession` (the platform wrote it, there is no paper); 503 PROVIDER_UNAVAILABLE when the scan or the store is down (send again). The order of the answers, the first that applies: 1. replay of the `Idempotency-Key` (the first 201 again, or 409 KEY_REUSED for another file, before the file is read); 2. 400 on the file; 3. 404; 4. 409 `proofExists`, 422 `cashSessionPayment`; 5. the scan (422 `infected`, 503); 6. the store (503).
         */
        post: operations["uploadPaymentProof"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/phone-checks": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Send a verification code by SMS
         * @description R102. The same answer for a known and an unknown phone. The SMS goes through the outbox. Attempts are limited (`TOO_MANY_ATTEMPTS` with `Retry-After`, both for a resend that comes too soon and for too many sends).
         */
        post: operations["createPhoneCheck"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/phone-checks/verify": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Verify the code received by SMS
         * @description A wrong code gives 422 RULE_REFUSED with the field `code`, the reason `wrong`, `expired` or `noCode`, and `details.attempts_left`. Too many wrong codes lock the phone: 429 TOO_MANY_ATTEMPTS with `Retry-After`.
         */
        post: operations["verifyPhoneCheck"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/photos/{id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Read a failure photo (staff)
         * @description Addition to the cahier (plan of #230, "staff photo read"). The photo of `ParcelFailure.photo_id`, the bytes of the jpeg or png. Same roles as `GET /v1/parcels`. A photo exists here only after the scan (see `POST /v1/missions/{id}/photos`), so there is no pending state; an unknown id answers 404. The 12 months of D9 (to be confirmed by the legal advisor) cover the proofs of delivery, not failure photos: the retention of a failure photo has no value yet ([À FIXER]).
         */
        get: operations["getPhoto"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/positions": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Send a batch of positions
         * @description Cahier, "Driver on duty", replay by event (R402); LIV-02, LIV-10, R305. The phone sends the positions it kept, at most 100 a request. Each `event_id` is scoped per driver: one already received with the same content is counted in `ignored` and changes nothing; an `event_id` that appears twice in the same batch is recorded once, and the repeat is counted once in `ignored` (a duplicate `event_id` with other content inside one batch is `eventReused`, as above); the same `event_id` with other content answers 409 STATE_CONFLICT with the field `event_id` and the reason `eventReused`, with nothing written (the whole batch is refused). An `occurred_at` later than the server's reception time plus the skew setting answers 400 VALIDATION_FAILED on `items[n].occurred_at`, with nothing written; an old one is valid (kept offline). There is no 409 for a driver who is off duty when the batch arrives: the server judges each point by its `occurred_at` against the driver's duty periods. A point taken on duty is recorded; any other is counted in `ignored` and never stored (privacy). The API therefore needs the duty history (start and end of each period), not only the current `on_duty`. Dispatch reads the time of the last position, not the position, to tell a driver whose position stopped (R305, `positionLost`). That time is `position_at` of `DispatchDriver`: the latest `occurred_at` among the driver's recorded points, each capped at the time the server received it (reception), so it is never later than reception: the value never moves backwards: a late batch of older points leaves it where it is, and a phone clock that runs ahead never extends presence. Positions are personal data: kept 90 days (D9, PROVISIONAL, `reponses-gofast.md`), never shown to a customer or a recipient (R405). Only the latest point of a driver on duty is read back, by the dispatch map (`GET /v1/dispatch/map`, DR07). The same session rules as the other driver routes apply (cookie on the iPhone PWA, bearer on Android).
         */
        post: operations["createPositions"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/price-lists": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List the price grids
         * @description ADM2 (GES-01, DR14). The general grids and the grids of the merchant contracts, drafts included, newest first (`created_at`), cursor pagination. A merchant does not read this list: it sees its prices in its quotes.
         */
        get: operations["listPriceLists"];
        put?: never;
        /**
         * Prepare a price grid (draft)
         * @description ADM2 (GES-01, BO-13, DR15). Operations or Admin prepares a whole grid, general or for one merchant contract; it is `draft` and prices nothing until management approves it (`approvePriceList`). A grid never changes after this call: a correction is a new grid. Several drafts may exist. The step is written in the audit log (R805). Idempotent by key (R202). Refusals, with nothing written: 400 when two lines have the same service and zone (reason `duplicate`); 404 when the contract is unknown; 409 STATE_CONFLICT, reason `contractEnded`; 422 when `effective_on` is before today in Africa/Tunis (reason `pastDate`) or a zone is unknown (reason `unknownZone`); 409 KEY_REUSED when the key was used with other content.
         */
        post: operations["createPriceList"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/price-lists/{id}/approve": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Approve a draft price grid
         * @description ADM2 (DR17, CC4, T54). Management approves a `draft` grid. Never the person who prepared it: 403 SAME_ACTOR, reason `preparedBySelf`, before the state and before anything is written (CC4). The grid then prices the orders created from its `valid_from`: 00:00 in Africa/Tunis on `effective_on`, or now when that moment has passed. An order that already exists keeps its price (R206, T52). A merchant whose contract is approved gets the grid of that contract in force on the day of the order; without one it gets the general grid (provisional, ADM2: a new contract therefore needs its own grid). When two grids of one scope start at the same instant, the last approved wins, which is how an approved grid is corrected before it starts (provisional, ADM2). The step is written in the audit log with the grid before and after (R805). Idempotent by key (R202). Refusals, with nothing written: 409 STATE_CONFLICT, reason `notDraft` (already approved) or `contractEnded`; 409 KEY_REUSED when the key was used with other content.
         */
        post: operations["approvePriceList"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/price-simulations": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Try a price grid on past orders (nothing is stored)
         * @description Addition to the cahier's table. BO-14: the effect of a price change before it applies. The orders of the last 30 days (provisional, XB5; the mockup A25 says 30) that are not canceled are priced twice by the rule that prices a quote (R204): on the grid in force now and on the grid of the body. What each order was made with stays: service, declared weights, options, zones, surcharges and promo code. The extra price after a weighing (R208) is not in either total. The general grid is tried on the orders of the customers who pay it today; the grid of a contract on the orders of its company (R206). Management gets the figures without the list of orders (DR02, DR03). Read only: no order, invoice, quote or grid is written, so there is no idempotency key. To apply the change, prepare the grid (`createPriceList`) and have it approved (`approvePriceList`). Refusals: 400 when two lines have the same service and zone (reason `duplicate`); 404 when the contract is unknown; 409 STATE_CONFLICT, reason `contractEnded`; 422 when a zone is unknown (reason `unknownZone`).
         */
        post: operations["createPriceSimulation"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/promo-codes": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List the promo codes
         * @description CMD-10 (XA2). Every code, drafts and stopped ones included, newest first (`created_at`), cursor pagination.
         */
        get: operations["listPromoCodes"];
        put?: never;
        /**
         * Prepare a promo code (draft)
         * @description CMD-10 (XA2). Operations or Admin prepares a code; it is `draft` and cannot be used until management approves it (`approvePromoCode`). Written in the audit log (`promoCodePrepared`). Idempotent by key (R202). Refusals, with nothing written: 422 `codeTaken` on `code` (a code is unique among those not stopped); `pastDate` on `starts_on` or `ends_on` before today in Africa/Tunis; `invalid` on `ends_on` before `starts_on` or `max_uses_per_customer` above `max_uses`; 409 KEY_REUSED when the key was used with other content (provisional, XA2).
         */
        post: operations["createPromoCode"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/promo-codes/{id}/approve": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Approve a draft promo code
         * @description CMD-10 (XA2). Management approves a `draft`. Never the person who prepared it: 403 SAME_ACTOR, reason `preparedBySelf`, before the state. A draft past its end can be approved but never used. Written in the audit log (`promoCodeApproved`). Idempotent by key (R202). Refusals, with nothing written: 409 STATE_CONFLICT, `notDraft` on `status`; 409 KEY_REUSED when the key was used with other content (provisional, XA2).
         */
        post: operations["approvePromoCode"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/promo-codes/{id}/stop": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Stop a promo code
         * @description CMD-10 (XA2). Stops a code, draft or approved, for good: no new order can use it. Orders that have it keep their discount. Written in the audit log (`promoCodeStopped`). Idempotent by key (R202). Refusals, with nothing written: 409 STATE_CONFLICT, `alreadyStopped` on `status`; 409 KEY_REUSED when the key was used with other content (provisional, XA2).
         */
        post: operations["stopPromoCode"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/proofs/{id}/image": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Read a photo or signature of a proof of delivery (sender)
         * @description CLX2 (SUI-05). Addition to the cahier. The bytes of one image of `getOrderProofs` (`OrderProofImage.id`), a jpeg or a png. Same scope as `getOrderProofs`: 404 for an unknown id, an image of an order of another account, or an image of a proof the server refused. An image exists here only after the virus scan (see `POST /v1/missions/{id}/photos`), so there is no pending state. The proofs of delivery are kept 12 months (GOFAST answers, D9, to be confirmed by the legal advisor): an image erased after that answers 404.
         */
        get: operations["getProofImage"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/quotes": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Check the zone and price a delivery
         * @description R201: an address outside the zone is refused before any price is calculated, and so is an address the server cannot confirm (no pin and no picked `zone_id`). Both answer 422 RULE_REFUSED with `fields` holding one entry per address, `name` `departure` or `arrival`, and `reason` `outOfZone` or `addressUnconfirmed`. `POST /v1/zone-checks` answers the same question without a price (`/v1/zones` is staff only). R204: every price line is kept. R205: the quote is valid for the time in the settings (15 min). R206: the price comes from the grid in force now, the grid of its contract for a signed-in merchant. CMD-10 (provisional, XA2): a `promo_code` that cannot be used answers 422 RULE_REFUSED, field `promo_code`, reason `promoInvalid`, the same for every cause (unknown, draft, not started, ended, stopped, used up, the customer's own limit, a company with a contract). The customer is the caller, or `customer_id` in a phone order; a guest, or staff without `customer_id`, has no own limit until the order. Wrong codes are counted per caller (account, else IP): after 10 in 15 minutes, a quote with a code answers 429. Quotes without a code are not affected.
         */
        post: operations["createQuote"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/quotes/{id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Read a quote
         * @description After its validity the answer is 410 QUOTE_EXPIRED and the customer revalidates a new price (R205).
         */
        get: operations["getQuote"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/recipient-links/{token}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Open the recipient's personal link
         * @description Public, no account (SUI-02, R406). The token is a bearer secret: 22 base64url characters. A token of another shape answers 400; an unknown token, an expired link and an order ended more than 24 h ago all answer the same 404. Misses count like `getTracking` (T11), and every call counts in the 120 a minute of the IP. The answer carries `Cache-Control: no-store`. The token is never logged nor sent back in an error. It sits in the path, so the web page that holds it sends `Referrer-Policy: no-referrer`, and the edge writes no access log (infra/compose/Caddyfile; only a request the WAF blocks or flags has its URI in the audit line). The `delivery_code` comes from `delivery_codes.code_sealed` (AES-256-GCM, migration 0047, Helmi's ruling of 16 Dec 2026: the code reaches the recipient only through this link), opened by the API for this answer only.
         */
        get: operations["getRecipientLink"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        /**
         * Act on the recipient's personal link
         * @description Public, no account (SUI-03, R503, R903, EX04). The recipient changes the language of the link and of the next SMS (`locale`, R903, R904), corrects the landmark (`landmark`), shares a position for the driver (`position`), or picks a new window after a failed delivery (`slot`). Send at least one of them; all of them are applied in one transaction or none is. The token, its 400, 404 and 429 and the miss counting are those of `getRecipientLink`; the answer carries `Cache-Control: no-store`. Checks, one error per call, in this order: the body (400), the token (400, 404, 429); then per field in the order `landmark`, `position`, `slot`: 409 STATE_CONFLICT, reason `orderEnded` on that field, when the order has ended (the language can still change while the link lives); for `slot`, first the replay (the window equal to the stored `chosen_slot` answers 200 with nothing written, even once the offer closed), then 422 RULE_REFUSED, reason `slotNotOffered` on `slot` when the link has no `slot_offer` now, or `slotInvalid` when the window is not one of `slot_offer.windows`. While the offer is open the recipient may pick again: the new window replaces the stored one and the sender gets a new SMS. A chosen window applies to every parcel the offer covers (see `RecipientSlotOffer`): dispatch sees it on the parcel queue (`ParcelQueueItem.recipient_slot`) and the sender gets an SMS (T12). A shared position replaces the previous one and reaches the driver of the delivery leg (`MissionStop.recipient_position`). Replay by state: values equal to the stored ones answer 200 with no new event and no SMS, except that `orderEnded` still answers 409 for `landmark`, `position` and `slot` once the order has ended. `rating` (ESP-07, level 2) is checked last and is the one change made after the order has ended, while the link lives: the stars already given by the recipient answer 200 again; otherwise 409 on `rating`, reason `notDelivered` (the order has not ended with a parcel handed over) or `alreadyRated` (one rating per delivery, from the recipient or from the sender, see `rateOrder`).
         */
        patch: operations["updateRecipientLink"];
        trace?: never;
    };
    "/v1/refunds": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Record a traced refund of an issued credit note
         * @description INV4 (R606, R608, DR26). When GOFAST is at fault and the customer had already paid, the accountant records the money paid back, with its mode, reference and date, against one issued credit note. PROVISIONAL (INV4): only the accountant (as for payments, DR26); the amount is at most min(credit note total − its refunds, valid payments − (invoice total − issued credit notes) − refunds of the invoice); no cancel route and no list yet (the back-office screens, INV5). Idempotent by key (R202). Refusals, with nothing written: 400 VALIDATION_FAILED `required` on `reference` (blank after trimming); 422 RULE_REFUSED, reason `creditNoteNotFound` on `credit_note_id` (none, or not `issued`), `exceedsRefundable` on `amount_millimes`, `futureDate` (after today in Africa/Tunis) or `monthClosed` (its accounting month is closed, XA10) on `refunded_on`. 409 KEY_REUSED when the key was used with other content.
         */
        post: operations["createRefund"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/reports/delays": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * The delays report for a period (screen A29)
         * @description BO-17, DR32, T31. How the promised time (`eta_at`) was kept, by offer and by delivery zone, read in one consistent read. The days are days in Africa/Tunis, both included. Addition to the cahier (its table has no report route). The CSV of the screen is made from this answer. PROVISIONAL (XB3, the cahier sets none of these): an order belongs to the day its promised time ends (a promise that ends at midnight belongs to the day it closes) and counts once that time has passed. An order delivered in part is judged by its last hand-over. Canceled orders and those of which nothing is or can be handed over (returned, lost) are left out: a failure is not a delay. An Express or Standard order not picked up has no promised time, so it is not here. Refusals: those of `getOrdersReport`.
         */
        get: operations["getDelaysReport"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/reports/drivers": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * The drivers report for a period (screen A29)
         * @description BO-17, DR32, T31. For each driver: missions, successes, deliveries on time or late, and deliveries with a claim, read in one consistent read. The days are days in Africa/Tunis, both included; nothing after the read counts. Addition to the cahier (its table has no report route). The CSV of the screen is made from this answer. Ratings (ESP-07) are L2. PROVISIONAL (XB3, the cahier sets none of these): the definitions are those of `DriverPerformance` (screen A13), so the two screens agree on the same days; only drivers with a mission in the period are listed; the roles are those of DR32, although DR19 closes the driver files to some of them. Refusals: those of `getOrdersReport`.
         */
        get: operations["getDriversReport"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/reports/orders": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * The orders report for a period (screen A29)
         * @description BO-17, DR32, T31. Volumes by state, offer, zone and customer of the orders created in the period, read in one consistent read. The days are days in Africa/Tunis, both included. Addition to the cahier (its table has no report route). The CSV of the screen is made from this answer, so the file always has the figures shown. The drivers and delays reports have their own routes; the other reports of A29 (success and failures, customers, satisfaction), Excel and the PDF are L2. Logistics gets the customer names too: DR32 gives it the report and DR03 already shows it the sender of each order; the customer record (DR12) stays closed to it. PROVISIONAL (BOR9, the cahier sets none of these): an order belongs to the day it was created; a period of at most 366 days; the 100 customers with the most orders are named, the others are counted together. Refusals: 400 VALIDATION_FAILED on a missing or bad `from` or `to`, `to` before `from` (`invalid` on `to`), or more than 366 days (`tooLong` on `to`).
         */
        get: operations["getOrdersReport"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/reports/results": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * The success and failures report for a period (screen A29)
         * @description BO-17, DR32, T31. The success rate and the failure reasons, by zone and by driver. `missions` and `orders` are each one consistent read, both up to `generated_at`. The days are days in Africa/Tunis, both included. Addition to the cahier (its table has no report route). The CSV of the screen is made from this answer. PROVISIONAL (XB12, the cahier sets none of these): `missions` counts what drivers did, by the rule and on the days of `getDriversReport`; `orders` counts how the orders ended, by the rule and on the days of `getDelaysReport`, with the orders returned or lost that it leaves out. Refusals: those of `getOrdersReport`.
         */
        get: operations["getResultsReport"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/role-changes": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List the role changes that need the approval of management
         * @description ADM5 (DR34, CC3). Newest request first (`requested_at`), cursor pagination. A role given without approval is not here: it is in the audit log.
         */
        get: operations["listRoleChanges"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/role-changes/{id}/approve": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Approve a role that carries an accounting right
         * @description ADM5 (DR34, CC3). Management approves a `pending` change. Never the person who asked (403 SAME_ACTOR, reason `requestedBySelf`) nor the person it is for (403 SAME_ACTOR, reason `ownAccount`), before the state and before anything is written. The role of the approver is read again when the change is applied, so of two managers who approve each other's removal at once the second gets 403 ACCESS_DENIED. The role counts at once. When `opens_account` is true the account opens too: `active` when the person had finished an invitation, else `invited`, and the invitation leaves now. Written in the audit log with the role before and after (R805). Idempotent by key (R202). Refusals, with nothing written: 409 STATE_CONFLICT with the field `status` and the reason `notPending` (approved or canceled), `lastAdmin` (the change would leave no admin who can sign in), or `lastManagement` (it would leave no `management` account that can sign in); 409 KEY_REUSED when the key was used with other content.
         */
        post: operations["approveRoleChange"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/rounds": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List the rounds of a day
         * @description BO-15, A07, DR07. The rounds whose planned start falls on `day` (Africa/Tunis), today without it. Canceled rounds are left out.
         */
        get: operations["listRounds"];
        put?: never;
        /**
         * Create a round
         * @description BO-15, A07, DR08. An ordered list of stops, one per order and leg, with no driver yet: nothing is offered and no order changes state. Every stop must wait for a driver for that leg (the orders of `GET /v1/dispatch/queue`). While the day of the round lasts, automatic dispatch leaves its waiting orders to the dispatcher. Idempotent by key (R202). Refusals, with nothing written: 409 STATE_CONFLICT on `stops.<n>` (from 0) with `notAssignable` (the order does not wait for this leg) or `inAnotherRound` (it is still to do in another round of today or later); 422 RULE_REFUSED on `start_at` with `dayOver` (a day before today) or `tooFar` (more than 30 days ahead, PROVISIONAL).
         */
        post: operations["createRound"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/rounds/{id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Read a round
         * @description BO-15, A07, DR07. The stops in the order of the round, each with where it stands now. A canceled round: 404.
         */
        get: operations["getRound"];
        /**
         * Reorder or change a round
         * @description BO-15, A07, DR08. Replaces the name, the start and the whole ordered list of stops. A stop may be added when its order waits for this leg or, once the round has a driver, when that driver already has the mission (`accepted` or `arrived`): this is how the deliveries that follow a pickup join the round. Taking an `accepted` stop out leaves the mission with the driver. A stop `arrived`, `done` or `failed` stays in the round. The driver's app shows the new order at its next read. The same content sent again answers 200 and changes nothing, whatever the `revision`. Refusals, with nothing written: 409 STATE_CONFLICT on `round` with `roundChanged` (old `revision`) or `roundOver`; on `stops` with `stopStarted` (a started stop is missing); on `stops.<n>` with `notAssignable` or `inAnotherRound`; 422 RULE_REFUSED on `start_at` with `dayOver` or `tooFar`.
         */
        put: operations["updateRound"];
        post?: never;
        /**
         * Cancel a round
         * @description BO-15, A07, DR08. Only while no stop was given to the driver of the round: the waiting orders go on waiting in the dispatch queue. A round already canceled answers 204 again. Refusals: 409 STATE_CONFLICT on `round` with `roundGiven` (a stop is `accepted`, `arrived`, `done` or `failed`) or `roundOver`.
         */
        delete: operations["cancelRound"];
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/rounds/{id}/driver": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Give the waiting stops of a round to a driver
         * @description BO-15, A07, DR08, BO-07. The dispatcher called the driver, who agreed to the round: every `waiting` stop becomes an `accepted` mission of this driver in one step, each exactly as `POST /v1/dispatch/assignments` with `via: phone` makes it (R301, R302, R304; the deliveries leave, their codes are made). All or nothing. A round is given on its own day only (Africa/Tunis; PROVISIONAL): a delivery leaves when it is given and its offline code lasts 12 h. There is no offer in the app for a whole round (PROVISIONAL): R303 gives a driver a fixed time per offer, too short for a list of stops. Run again, it gives the stops that wait since. Idempotent by key (R202). Refusals, with nothing written: 409 STATE_CONFLICT on `round` with `roundChanged`, `roundOver`, `tooEarly` (the day of the round has not come), `nothingToGive` (no stop waits) or `otherDriver` (another driver still has an `accepted` or `arrived` stop of the round); 422 RULE_REFUSED on `driver_id` with `notADriver`; 422 RULE_REFUSED on `stops.<n>` (its place in the round, from 0) with a `DispatchDriverReason`. The ceiling (R304) counts the stops before it, so the first stop above the ceiling is named. An excess is approved order by order (D8, `cash_approval` of `POST /v1/dispatch/assignments`), never for a round.
         */
        post: operations["assignRound"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/rounds/{id}/drivers": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List the drivers for a round
         * @description BO-15, A07, DR08, R302, R304. Every active driver judged for the `waiting` stops of the round. Empty refusals for all when no stop waits.
         */
        get: operations["listRoundDrivers"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/services": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * The offers, parcel types and extras
         * @description Addition to the cahier. Read from the settings and price lists; a value GOFAST has not set is null. A signed-in merchant gets the offers and prices of its contract's grid (R206), everyone else those of the general grid; staff may ask for the grid of one customer (`customer_id`). Only a quote is binding.
         */
        get: operations["listServices"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/sessions": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Sign in with a phone or an e-mail and a password
         * @description Sets the session cookie and answers with the signed-in person. A wrong password and an unknown account give the same 401 AUTH_REQUIRED with `fields: [{ name: identifier, reason: invalidCredentials }]`, so the answer does not tell whether an account exists (a choice of this contract, not a rule of the cahier). Attempts are limited per account and per IP. A staff account (any role of the back-office) is refused here, whatever its password: it signs in with a second factor on `POST /v1/staff/sessions` and gets the same 401 `invalidCredentials` here (T60). A driver is refused here too, and on the staff route as well: the driver signs in with a recognised device and a PIN on `POST /v1/driver/sessions` (cahier p.54, ticket #49).
         */
        post: operations["createSession"];
        /** Sign out */
        delete: operations["deleteSession"];
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/sessions/google": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Sign in with Google
         * @description R103. Public, because the caller has no session yet; the handler refuses a driver or an internal account (403 ACCESS_DENIED), as the cahier lists Particulier and Commerçant only. A new Google account needs a verified phone (`phone_check_id`); without it the answer is 422 RULE_REFUSED with the field `phone_check_id` and the reason `phoneRequired`; the check must be for `phone` (purpose `googlePhone`), else `phone_check_id` `invalid`. A new account also needs `terms_accepted: true`, else 422 RULE_REFUSED with `terms_accepted` `termsRequired` (GH-212). A taken phone answers 422 RULE_REFUSED `phone` `phoneTaken`, as the sign-up. A new account is always an individual account (#189). The token is checked against Google's keys (`iss`, `aud`, expiry, `email_verified` true): a bad token is 401 AUTH_REQUIRED with `credential` `invalidCredentials`, and 503 PROVIDER_UNAVAILABLE when Google's keys cannot be read. A Google e-mail that already has an account joins it after a code sent by SMS to the phone stored on that account. The first call answers 422 RULE_REFUSED with `fields: [{ name: credential, reason: linkCodeRequired }]` and sends the code. The client calls again with the same `credential` and the `link_code`. A wrong code answers 422 RULE_REFUSED with `fields: [{ name: link_code, reason: wrong, details: { attempts_left } }]` (`expired` or `noCode` when the code is gone); when no attempt is left, 429 TOO_MANY_ATTEMPTS. The code is bound to the Google identity that asked for it. An e-mail whose account is already joined to another Google identity answers 422 RULE_REFUSED `credential` `otherGoogleAccount`, before any SMS (GH-212). Calls are limited per IP (429). Known risk (#213): an e-mail is not verified yet, so one set on another account blocks this e-mail's Google sign-up.
         */
        post: operations["createGoogleSession"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/setting-changes": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List the requested and approved changes of the settings
         * @description ADM3 (DR34, CC3). Newest request first (`requested_at`), cursor pagination.
         */
        get: operations["listSettingChanges"];
        put?: never;
        /**
         * Ask for a change of a ceiling, a rate or a threshold
         * @description ADM3 (DR34). Admin asks for a new value of one setting, or of the credit ceiling of one approved merchant contract (R211). Nothing changes until management approves it (`approveSettingChange`). Several requests may wait for the same setting; once one is approved the others are `outdated`. The step is written in the audit log (R805). Idempotent by key (R202). Refusals, with nothing written: 400 when `contract_id` is missing for `credit_limit_millimes` (reason `required`) or sent with another setting (reason `invalid`), or when `value` is outside the bounds of the setting or null for a setting that is not `nullable` (reason `invalid`; `credit_limit_millimes` is not nullable, 0 is allowed and only the technical bound of `SettingValue` applies); 400 too (field `value`, reason `invalid`) when a `confirm_alert_express_minutes` or `confirm_alert_standard_minutes` value would not keep Express strictly sooner than the other delay in force; 404 when the contract is unknown; 409 STATE_CONFLICT, reason `notApproved` (the contract is a draft or has ended); 422 when `value` is the value in force (reason `unchanged`); 409 KEY_REUSED when the key was used with other content.
         */
        post: operations["createSettingChange"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/setting-changes/{id}/approve": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Approve a requested change of a setting
         * @description ADM3 (DR34, CC3, T54). Management approves a `pending` change. Never the person who asked: 403 SAME_ACTOR, reason `requestedBySelf`, before the state and before anything is written (CC3). The value is in force at once, for the whole platform (provisional, ADM3: no start date). A new delivery promise counts for the orders picked up from then on; an order picked up before keeps its promised time. A new credit ceiling replaces the one of the running contract, which keeps its other terms and its price grid. The step is written in the audit log with the value before and after (R805). Idempotent by key (R202). Refusals, with nothing written: 409 STATE_CONFLICT, reason `notPending` (already approved), `outdated` (another change was approved since the request, or the value in force is no longer the one it was made against) or `notApproved` (the contract has ended). `outdated` also answers a delay before the confirmation alert (R210) that no longer keeps Express strictly sooner than the other services, because the other delay changed since the request (this one can be temporary: the field `outdated` of the change stays false); 409 KEY_REUSED when the key was used with other content.
         */
        post: operations["approveSettingChange"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/settings": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List the ceilings, rates and thresholds in force
         * @description ADM3 (DR34). The settings an admin may ask to change (`createSettingChange`), with the value in force and the bounds of a request. The credit ceiling of a merchant is on its contract (`listContracts`).
         */
        get: operations["listSettings"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/staff/invitations/accept": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Choose a password and link the authenticator app
         * @description ADM5 (T60). The account becomes `active` and the link stops working. No session is opened: the person then signs in with `createStaffSession`, with a later code, since a code works once. Refusals, with nothing written: 422 RULE_REFUSED with the field `password` and the reason `passwordTooShort`, or the field `code` and the reason `invalid` (a wrong code, or `openStaffInvitation` was never called); 404 for an unknown, expired, replaced or used token. Limited per IP (429).
         */
        post: operations["acceptStaffInvitation"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/staff/invitations/open": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Read an invitation and get the secret for the authenticator app
         * @description ADM5 (T60). The page behind the link calls it. The secret is made at the first call and stays the same for this link, so the page can be reloaded; a new link has a new secret. An unknown, expired, replaced or used token gives the same 404. Limited per IP (429).
         */
        post: operations["openStaffInvitation"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/staff/sessions": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Sign in to the back-office with a second factor
         * @description T60, cahier p.54: the internal teams sign in with a second factor. Sets the session cookie (12 hours, not sliding) and answers with the signed-in person. A wrong password, an unknown account, a customer or a merchant, a driver (ticket #49), an account with no second factor enrolled, a closed account, a wrong code, a code outside the window and a code already used all give the same 401 AUTH_REQUIRED with `fields: [{ name: identifier, reason: invalidCredentials }]`, so the answer tells nothing more than a wrong password does. Attempts are limited per account and per IP (429 with `Retry-After`). After several wrong codes in a row (given with the right password), the account is locked until an administrator resets it with the operator command; a locked account gets the same 401 with the right code too. GH-192: a call with no allowed Origin, or a body that is not JSON, answers 403 ACCESS_DENIED before any check, with or without a cookie (as the other routes that open a session).
         */
        post: operations["createStaffSession"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/staging": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Whether this API is a staging one
         * @description Reports the database-level setting `fastgo.staging_enrol` (read from `pg_db_role_setting`, database level, `setrole` 0, exactly as the driver enrolment definers read it; a session `SET` cannot turn it on), so that staging tools (`driver:sim`) can refuse a non-staging API before they send a PIN. It reveals nothing else. Its answer is an addition to the cahier (supervisor on #205, 15 Dec 2026).
         */
        get: operations["getStaging"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/surcharges": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List the night, rain and high-demand surcharges
         * @description ADM4 (CMD-04, R207, DR14). The three surcharges with their values, and whether each one is on. Read by the roles that read the price grids.
         */
        get: operations["listSurcharges"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/surcharges/{code}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        /**
         * Switch a surcharge on or off
         * @description ADM4 (CMD-04, R207). Opérations and Admin, the roles that prepare the prices (DR15). It switches approved values on or off, for every new price from that moment; it never changes an amount or a ceiling (`createSettingChange`, approved by Direction). A quote already made keeps its surcharges until it expires (R205), and so does the order made from it (an edit: `editOrder`). `rain` and `demand` apply while they are on; `night` applies while it is on, to an order whose pickup slot starts in the night hours in Africa/Tunis (Helmi, 22 Dec 2026: the pickup slot decides). PROVISIONAL: the cahier names neither who switches nor how, and it is the start of the slot that counts. Switching on is refused with 422 RULE_REFUSED on `active`, reason `surchargeIncomplete`, while an amount, a ceiling or a night hour is missing (R207: a name and a ceiling before the validation). A call that changes nothing answers 200 and writes nothing; a change is written to the audit log with the value before and after.
         */
        patch: operations["updateSurcharge"];
        trace?: never;
    };
    "/v1/ticket-attachments": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Upload a file for a claim message
         * @description Addition to the cahier (GH-413, ESP-06, BO-12). Upload first, then send the id in `attachment_ids` of createTicket or createTicketMessage. One jpeg, png, webp or pdf (read from the first bytes), 5 MB at most; 5 files a message. The answer comes after the scan (ClamAV). An upload not sent within 24 hours can no longer be sent and is erased; a sent file is kept as long as the claim (PROVISIONAL). The order of the answers, the first that applies: 1. replay of the `Idempotency-Key`; 2. 400 VALIDATION_FAILED on `file` (`required`, `tooMany`, `tooLarge`, `badType`); 3. 403 (account not active or without the role); 422 RULE_REFUSED on `file`, `tooManyUnsent` (20 unsent uploads of this account, PROVISIONAL), then 503 with `file` `storageFull` (the uploads not sent yet, of every account, reached their ceiling, PROVISIONAL; send again later); 4. the scan (422 `infected`, 503); 5. the store (503). Limited per IP and in the number of uploads read at once (429).
         */
        post: operations["createTicketAttachment"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/ticket-templates": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * The reply templates
         * @description BOR2 (BO-12, "modèles"). Addition to the cahier. By title, the retired ones included (`active: false`). The list starts empty: GOFAST writes its own texts.
         */
        get: operations["listTicketTemplates"];
        put?: never;
        /**
         * Add a reply template
         * @description BOR2 (BO-12). Addition to the cahier. PROVISIONAL: the roles that manage claims (letter G in DR21) write the templates; an agent only uses them. Texts are stored trimmed; blank answers 400 `minLength`, a NUL character `invalid`. 422 RULE_REFUSED `titleTaken` on `title` when another template has that title (case aside). Written to the audit log.
         */
        post: operations["createTicketTemplate"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/ticket-templates/{id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        /**
         * Change or retire a reply template
         * @description BOR2 (BO-12). Addition to the cahier. Only the fields sent change. `active: false` retires it; a template is never deleted. Messages already sent keep their text. Same checks as `createTicketTemplate`. A call that changes nothing answers 200 and writes nothing; a change is written to the audit log with the values before and after.
         */
        patch: operations["updateTicketTemplate"];
        trace?: never;
    };
    "/v1/tickets": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List the caller's claims
         * @description The claims on the caller's orders (a merchant: on the company's orders, whoever opened them), newest change first. A member who left the company no longer sees its claims.
         */
        get: operations["listTickets"];
        put?: never;
        /**
         * Open a claim on an order
         * @description ESP-06, R801-R804. Opens a claim with its first message. Refusals, all before anything is written: 400 VALIDATION_FAILED for a message that is blank after trimming (`message`, `minLength`), holds a NUL (`invalid`) or is too long (`maxLength`), and for a category that is not in the list (`category`, `categoryInvalid`); 422 RULE_REFUSED (`order_code`, `orderNotFound`) for an unknown order and for another account's order alike. R801: a `damage` or a `loss` states when it was found (`found_on`, and `found_time` when known), and is taken until 48 hours after the latest of that finding, the last delivery and, for a loss, its validation by GOFAST. 400 on `found_on`: `required`, `notAllowed` (another category), `invalid`; on `found_time`: `invalid`, `notAllowed`. 422 RULE_REFUSED on `found_on`: `inFuture`, `beforePickup` (before GOFAST had the parcel, or before the order when no pickup is recorded), `reportedLate`. Staff may take a late one with `late_reason` (PROVISIONAL); without it they get the same `reportedLate`. Staff (BOR2, technique-api.md line 34: Agent, Opérations, Service client, Admin) open a claim for a customer on the phone, on any order; the first message is then theirs, and the customer sees it. A closed or suspended account has no session (401); 403 only when it is closed during the request. `attachment_ids` (GH-413) sends uploads of createTicketAttachment with the first message: an id that is unknown, someone else's, already sent or older than 24 hours answers 422 RULE_REFUSED on `attachment_ids`, reason `attachmentNotFound` (one answer for all), with nothing written. A customer may open 20 claims in a rolling hour (provisional technical cap, per account, not in the cahier): the one over it answers 429 TOO_MANY_ATTEMPTS with Retry-After, nothing written; staff are not limited.
         */
        post: operations["createTicket"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/tickets/{id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Read one claim with its messages
         * @description Addition to the cahier (the client space needs the detail). `{id}` is the reference `T-NNNN`. Internal notes are never returned (T30). Another account's claim answers 404 like an unknown one.
         */
        get: operations["getTicket"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        /**
         * Sort, assign, resolve or reopen a claim (staff)
         * @description BOR2 (BO-12, R804, DR21). Addition to the cahier. Only the fields sent change, all or none. Opérations, Service client and Admin act on every claim. PROVISIONAL (DR21 gives Agent the letter A, their own work): an agent acts on a claim that is theirs or nobody's, and `assignee_id` can only be themself or null; else 403. `state: resolved` closes the claim; `state: open` reopens a resolved one until exactly 30 days after its FIRST closing (R804) and leaves one that is not resolved (`open` or `to_complete`) as it is. A claim reopened in time and closed again after those 30 days is archived at once. An archived claim is read-only, whatever valid change is sent: 409 STATE_CONFLICT, field `status`, reason `archived`. 422 RULE_REFUSED: `assigneeInvalid` on `assignee_id` (unknown, not active, or not a role that handles claims) and `contactCategory` on `category` (a contact request keeps its category, and a claim cannot become one; the category it already has is no change). 400 `categoryInvalid` for a category outside the list of `createTicket`. A call that changes nothing answers 200 and writes nothing; a change is written to the audit log with the values before and after (R805).
         */
        patch: operations["updateTicket"];
        trace?: never;
    };
    "/v1/tickets/{id}/attachments/{attachment_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Read a file of a claim
         * @description Addition to the cahier (GH-413, DR21, EX10, T30). The bytes, to be saved (`Content-Disposition: attachment`), never cached. The stored role decides: the staff who read claims read every file of a claim, internal notes included; the file of a contact request is for the four roles that handle claims; a customer reads the files of their own order's claim (a merchant: of the company, while a member) and never one of an internal note. Everything else answers 404, an upload not sent and a file of another claim included. A contact request's file is scanned when a handler first opens it: 422 RULE_REFUSED on `file`, reason `infected`, when the scan refuses it (it is then erased); 503 when the scan or the store is down.
         */
        get: operations["getTicketAttachment"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/tickets/{id}/messages": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Answer on a claim
         * @description While the claim is `open` or `to_complete` (an answer to a claim that waited for the client opens it again). A resolved claim must be reopened first and an archived one is read-only: 409 STATE_CONFLICT with the field `status` and the reason `resolved` or `archived`, with nothing written, as the reopen route answers a state refusal. On this keyed route the other 409 is KEY_REUSED. The message is checked as in createTicket (400). Another account's claim answers 404. A closed or suspended account has no session (401); 403 only when it is closed during the request. Staff (BOR2: Agent, Opérations, Service client, Admin) answer here too, an agent only on a claim that is theirs or nobody's (else 403). `internal: true` writes a note the customer never sees (T30): it answers nothing, changes no state, and is accepted on a resolved claim that is not archived. `awaits_client: true` asks the customer something: the claim becomes `to_complete`. A contact request takes notes only: 422 RULE_REFUSED `noClientChannel` on `internal`. Either field from a customer answers 400 `staffOnly`; both `true` together 400 `invalid` on `awaits_client`. The archive date is 30 days after the FIRST closing of the claim (R804). `attachment_ids` (GH-413), for customers and staff alike, internal notes included: an id that is unknown, someone else's, already sent or older than 24 hours answers 422 RULE_REFUSED on `attachment_ids`, reason `attachmentNotFound`, with nothing written. A state refusal leaves the uploads unsent and usable.
         */
        post: operations["createTicketMessage"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/tickets/{id}/proofs": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * The proofs of delivery of a claim's order (staff)
         * @description BOR3 (BO-12, DR21, A16 "Voir la preuve de remise"). Addition to the cahier. The same answer as `getOrderProofs`, for the staff who handle the claim: `items` is empty while no parcel is handed over, and always for a contact request, even one that names a known order. An unknown claim answers 404. PROVISIONAL (cahier silent): only the roles that handle claims see the recipient's signature and the photo. Direction, Logistique and Comptable read the claim without them. An agent sees them on every claim, as they read every claim.
         */
        get: operations["getTicketProofs"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/tickets/{id}/proofs/{image_id}/image": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Read a photo or signature of a claim's proof of delivery (staff)
         * @description BOR3 (BO-12, DR21, A16). Addition to the cahier. The bytes of one image of `getTicketProofs` (`OrderProofImage.id`). 404 for an unknown claim or image, for an image of a proof the server refused, and for an image of another order than the claim's: a proof is read through its claim only. An image erased after 12 months (D9) answers 404.
         */
        get: operations["getTicketProofImage"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/tickets/{id}/reopen": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Reopen a resolved claim
         * @description Addition to the cahier. R804: a resolved claim can be reopened until exactly 30 days after its FIRST closing (a later close does not restart the window); it is then open again. Replay by state: a claim that is not resolved (already reopened, open or to_complete) answers 200 as it is, with nothing changed. An archived claim answers 409 STATE_CONFLICT with the field `status` and the reason `archived`. Another account's claim answers 404.
         */
        post: operations["reopenTicket"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/tickets/{id}/staff-view": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * One claim as staff see it, internal notes included
         * @description BOR2 (BO-12, DR21, A16). Addition to the cahier: `GET /v1/tickets/{id}` stays the customer's view, which never holds an internal note (T30). Same readers as `listTicketQueue`; a contact request answers 404 to Direction, Logistique and Comptable.
         */
        get: operations["getStaffTicket"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/tickets/assignees": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * The staff a claim can be given to
         * @description BOR2 (BO-12). Addition to the cahier. The active accounts of the roles that handle claims (Agent, Opérations, Service client, Admin), by name. An agent reads it too, but can only take a claim for themself (`updateTicket`).
         */
        get: operations["listTicketAssignees"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/tickets/queue": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * The claims as staff handle them (queue)
         * @description BOR2 (BO-12, DR21, A15). Addition to the cahier: `GET /v1/tickets` stays the customer's own list, because this answer holds the names of staff and customers. Every staff role with a letter in DR21 reads it. A contact request (FE-06, category `contact`) is in the same queue for Agent, Opérations, Service client and Admin only: Direction, Logistique and Comptable never see one, nor count it. `open`, `mine` and `due_soon` are sorted by priority (critical first), then by the nearest answer due (none last); `resolved` and `archived` by the latest closing first. Cursor pagination; the cursor belongs to one `view`. The counts ignore the filters.
         */
        get: operations["listTicketQueue"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/tracking/{number}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Follow an order by its tracking number
         * @description Public, with limited attempts. Returns only the allowed fields (R405). An unknown number answers 404; a number that does not have the FG-XXXX-XXXX shape answers 400. Both count as a miss, and every call counts in the 120 a minute of the IP (T11). `from_city` and `to_city` are the names of the délégations in the language of the `Accept-Language` header (fr when missing).
         */
        get: operations["getTracking"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/users": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List the staff accounts
         * @description ADM5 (DR33, screen A31). The accounts of the internal teams, oldest first, cursor pagination. Customers, merchants and drivers are not listed.
         */
        get: operations["listStaffUsers"];
        put?: never;
        /**
         * Create a staff account and invite the person
         * @description ADM5 (DR33). Admin only. The account has no password: an e-mail with a single-use link goes to the person, who chooses a password and links an authenticator app (`openStaffInvitation`, `acceptStaffInvitation`). The link lasts 72 hours (PROVISIONAL, team value). DR34, CC3: a role that carries an accounting right is asked by an admin and approved by management. These roles are `accountant` and `management` (Helmi, 22 Dec 2026). The account is then `awaiting_approval`, no e-mail leaves, and `pending_role_change` holds the request until `approveRoleChange`. First setup only: while no `management` account is `active` or `invited`, nobody can approve, so an admin gives the role `management` (and no other) to one person without approval; the audit log marks it `first_setup`. Every step is written in the audit log (R805). Refusals, with nothing written: 422 RULE_REFUSED with the field `email` and the reason `emailTaken` when any account has that e-mail (R101), which also stops a call sent twice; 429 after 20 calls by one admin in a rolling hour (PROVISIONAL). 409 only when the database is busy.
         */
        post: operations["createStaffUser"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/users/{id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        /**
         * Change the name or the role of a staff member, or take the access away
         * @description ADM5 (DR33). The PATCH of the cahier row `/v1/users` (technique-api.md:42), with the account in the path. Admin only. Only the fields sent change; a name is always saved at once. `active` cannot be sent with `role` (400, field `role`, reason `invalid`). A new role counts from the person's next request. DR34, CC3: with the list of `createStaffUser` (`accountant`, `management`), an open account never gains or loses such a role, and no account is ever opened with one, before management approves (taking the whole access away never waits); no invitation leaves before that. The first setup exception of `createStaffUser` applies here too. What a call does, by `status`. `active` or `invited`: a `role` with no accounting right on either side counts at once; otherwise the account keeps its role and `pending_role_change` holds the request. Another role asked replaces a waiting request; the role already held cancels it. `active: true` changes nothing. `awaiting_approval`: a `role` with no accounting right counts at once, cancels the request and sends the invitation (or makes the account `active` when the person had finished one); another role with an accounting right replaces the request; the same role and `active: true` change nothing, the request still waits. `disabled`: a `role` counts at once and the account stays disabled, with no right. `active: true` opens the account, `active` when the person had finished an invitation, else `invited` with a new one; when its role carries an accounting right the account becomes `awaiting_approval` instead. `active: false` counts at once in every status, but for the refusals below: it ends the sessions, cancels the invitation and the request, and keeps the name and the history. Every change is written in the audit log with the values before and after (R805); a call that changes nothing answers 200 and writes nothing. Refusals, with nothing written: 409 STATE_CONFLICT with the field `role` or `active` and the reason `ownAccount` (an admin changes neither their own role nor their own access), or `lastManagement` (`active: false` on the only `management` account whose status is `active`: nobody could approve any more; give the role to someone else first; also when that account can sign in and no other active `management` account can: a password and a second factor that is not locked), or the field `status` and the reason `lastAdmin` (the change would leave no admin who can sign in: a password and a second factor that is not locked). At any time at least one admin keeps access, also when two admins act on each other at the same moment (the second is refused with 403). 404 for an unknown account, a customer, a merchant or a driver; 429 as in `createStaffUser` when the call sends an invitation.
         */
        patch: operations["updateStaffUser"];
        trace?: never;
    };
    "/v1/users/{id}/invitation": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Send the invitation again
         * @description ADM5 (screen A31, "Relancer"). Admin only. A new link goes to the same address with a new secret for the authenticator app; the former link and secret stop working. Refusals, with nothing written: 409 STATE_CONFLICT with the field `status` and the reason `notInvited` when the account is not `invited`; 429 as in `createStaffUser`.
         */
        post: operations["resendStaffInvitation"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/vehicles": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List the vehicles with the state of their papers
         * @description Addition to the cahier (GES-03, screen A27; the table has no route for vehicles). DR19: Direction, Opérations, Logistique and Admin read; every other role gets 403. The vehicle that needs somebody first: a missing date, then the soonest end of the insurance or the inspection. Cursor pagination. A vehicle whose insurance or inspection is `expired` or `missing` blocks the assignment of its driver (R302). Logistique also gets an alert 30 days and 7 days before an end (`vehiclePaperEnding`).
         */
        get: operations["listVehicles"];
        put?: never;
        /**
         * Add a vehicle
         * @description Addition to the cahier (GES-03). DR19: Logistique and Admin only. Refusals, with nothing written: 422 RULE_REFUSED on `plate` with `plateTaken` (another vehicle, out of service or not, has it) and on `driver_id` with `driverNotFound` (unknown, or not active); 409 STATE_CONFLICT on `driver_id` with `driverHasVehicle` (that driver has another vehicle: free it first). A call sent twice is stopped by `plateTaken`. Written in the audit log (`vehicle.created`).
         */
        post: operations["createVehicle"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/vehicles/{id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Read a vehicle
         * @description Addition to the cahier (GES-03, screen A27). DR19: Direction, Opérations, Logistique and Admin read; every other role gets 403. Unknown vehicle: 404.
         */
        get: operations["getVehicle"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        /**
         * Change a vehicle, its papers or its driver
         * @description Addition to the cahier (GES-03, R302). DR19: Logistique and Admin only. The next assignment reads the new dates and the new driver at once. Replay by state. Refusals, with nothing written: 422 RULE_REFUSED on `plate` with `plateTaken` (another vehicle, out of service or not, has it) and on `driver_id` with `driverNotFound` (unknown, or not active); 409 STATE_CONFLICT on `driver_id` with `driverHasVehicle` (that driver has another vehicle: free it first), or with `outOfService` (a vehicle out of service gets no driver). Unknown vehicle: 404. Written in the audit log (`vehicle.changed`).
         */
        patch: operations["updateVehicle"];
        trace?: never;
    };
    "/v1/weekly-controls/{week}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * The weekly control of management for one week
         * @description R706, T46. With one accountant, management checks each week the cash gaps, the canceled payments and the credit notes. The three lists of the week, who did each step, the mark of management when there is one, and the state of the last weeks. Addition to the cahier (its table has no route for R706). Management only: R706 names nobody else, and it holds DR02, DR25 and DR27. A cash gap is a count other than the expected amount, or a count equal to it that the driver disputes (R703). PROVISIONAL (RB1, the cahier sets none of these): a week runs from Monday 00:00 to Sunday 24:00 in Africa/Tunis; a cash gap counts in the week of its count (of the driver's answer when the count is equal to the expected amount and disputed), a payment in the week it was canceled, a credit note in the week it was issued (one only proposed or approved is not listed); a week with a gap still to decide cannot be checked; an ended week older than the 26 of `recent_weeks` is no longer announced. These dates never change, so the lists of an ended week stay the same (but for a step still being saved at Monday 00:00); only the follow-up of a gap (the driver's answer, `status`, `resolution`, `escalation`) moves on. Refusals: 400 VALIDATION_FAILED on `week`: not a day, not a Monday (`notMonday`) or a week that has not started (`future`).
         */
        get: operations["getWeeklyControl"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/weekly-controls/{week}/check": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Mark a week as checked by management
         * @description R706. Records that management checked the week: the account, its name and the time, with an audit entry. No body. Management only. PROVISIONAL (RB1, the cahier sets none of these): only an ended week can be checked; a week with a cash gap still to decide (`status` other than `closed`) cannot be checked, since a decision taken after the mark would escape the control; the mark is final (no route takes it back); it may be set whatever the number of accountants; an ended week older than the 26 of `recent_weeks` is no longer announced. Replay by state: a week already checked answers 200 with the first mark, nothing is written. Refusals, with nothing written: 400 VALIDATION_FAILED on `week` as in getWeeklyControl; 422 RULE_REFUSED on `week`, reason `running`, while the week is not over, else reason `openGaps` while a cash gap of the week is not closed.
         */
        post: operations["checkWeeklyControl"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/zone-checks": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Is this point or délégation served?
         * @description Addition to the cahier. R201: answers from a pin or from a picked délégation, never both. The answer never carries a polygon. Out of zone is a normal answer (200 `out_of_zone`, `reason` `outOfZone`), not an error. The services are those of the grid a quote of the same caller would use (R206). Attempts are limited per IP (`TOO_MANY_ATTEMPTS`).
         */
        post: operations["createZoneCheck"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/zone-outlines": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * The served zones with their outline, for the public coverage map
         * @description FE-10 (screen W05). Addition to the cahier. The active zones only, the same ones as `zones` of `GET /v1/services`, and nothing about drivers, orders or customers. The map is for display: only a zone check says whether an address is served (R201). Délégation outlines come from OpenStreetMap (ODbL): a screen that shows them shows "© OpenStreetMap contributors". Reads are limited per IP (`TOO_MANY_ATTEMPTS`).
         */
        get: operations["listZoneOutlines"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/zones": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List the zones with their names and whether they are active
         * @description The cahier's `/v1/zones` route (technique-api.md: GET, POST, PATCH for Admin, Opérations, Logistique; read Direction). DR18: Direction, Opérations, Logistique and Admin read; every other role gets 403. Cursor pagination, ordered by French name. Inactive zones are listed (`active: false`). Agent is not in the cahier's roles for this route, so the zone filter of the dispatch queue for an Agent uses the zone names carried by the queue items, not this list.
         */
        get: operations["listZones"];
        put?: never;
        /**
         * Create a delivery zone from a drawn outline
         * @description BO-13, R201, DR18. Opérations, Logistique and Admin; Direction only reads (403). An active zone counts from the next zone check and the next quote; quotes and orders already made keep their zones. A name another zone already has in any of the three languages, letter case and accents aside, answers 422 with the field (`name`, `name_ar` or `name_en`) and the reason `zoneNameTaken`: an import file finds a zone by its name (so a second send creates nothing). Points that do not make a surface, or whose sides cross, or a shape over 2 degrees wide or high, answer 400 with `fields: [{ name: points, reason: badOutline }]`. Written to the audit log.
         */
        post: operations["createZone"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/zones/{id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        /**
         * Rename a zone, redraw it, or switch it on or off
         * @description BO-13, R201, DR18. The PATCH of the cahier row `/v1/zones` (technique-api.md:41), with the zone in the path. Opérations, Logistique and Admin; Direction only reads (403). Only the fields sent change. `points` replaces the whole outline. A zone is never deleted: `active: false` takes it out of the zone checks, the quotes and the choices of a driver, and quotes and orders already made keep it; a driver who covers it keeps it in his profile. Same refusals as `createZone`. A call that changes nothing answers 200 and writes nothing; a change is written to the audit log with the values before and after.
         */
        patch: operations["updateZone"];
        trace?: never;
    };
    "/v1/zones/map": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Every zone with its outline and its activity of the day, for the zones screen
         * @description BO-13, DR18 (screen A17). Addition to the cahier: `GET /v1/zones` has no outline, and `GET /v1/dispatch/zones` has the active zones only and refuses Direction. Switched-off zones are included. Délégation outlines come from OpenStreetMap (ODbL): a screen that shows them shows "© OpenStreetMap contributors".
         */
        get: operations["getZonesMap"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
}
export type webhooks = Record<string, never>;
export interface components {
    schemas: {
        /** @description The body of a ACCESS_DENIED answer. The code is fixed by the status. */
        AccessDeniedBody: {
            error: components["schemas"]["ErrorInfo"] & {
                /** @constant */
                code?: "ACCESS_DENIED";
            };
        };
        /** @description The two amounts of each total are always equal. */
        AccountingBalance: {
            /** @description The sum of the closing balances on each side. */
            closing: components["schemas"]["LedgerTotals"];
            /** @description Every account, in the order of the ledger, those with no amount included. */
            items: components["schemas"]["AccountingBalanceLine"][];
            /** @description The debits and credits of the period. */
            movements: components["schemas"]["LedgerTotals"];
            /** @description The sum of the opening balances on each side. */
            opening: components["schemas"]["LedgerTotals"];
        };
        AccountingBalanceLine: {
            account: components["schemas"]["LedgerAccountKey"];
            account_code: components["schemas"]["LedgerAccountCode"];
            /** @description The balance at the end of the last day. */
            closing: components["schemas"]["LedgerBalance"];
            credit_millimes: components["schemas"]["Money"];
            debit_millimes: components["schemas"]["Money"];
            /** @description The balance at the start of the first day. */
            opening: components["schemas"]["LedgerBalance"];
        };
        AccountingClosing: {
            /** @description As they were at the closing. */
            checks: components["schemas"]["AccountingMonthChecks"];
            closed_at: components["schemas"]["UtcTimestamp"];
            closed_by: components["schemas"]["CashParty"];
            month: components["schemas"]["AccountingMonthKey"];
            /** @description Null while the month is closed. */
            reopened: components["schemas"]["AccountingReopening"] | null;
        };
        /**
         * @description One kind of record per file.
         * @enum {string}
         */
        AccountingExportKind: "invoices" | "creditNotes" | "payments" | "refunds";
        AccountingJournal: {
            items: components["schemas"]["JournalEntry"][];
            /** @description Pass it as `cursor` for the next page. Null on the last page. */
            next_cursor: string | null;
            /** @description Of the whole period and journal asked for, not of the page. The two amounts are always equal. */
            totals: components["schemas"]["LedgerTotals"];
        };
        /**
         * @description The journal an entry is in. The mockup A24 names `sales` (Ventes) and `bank` (Banque). `cash` (Caisse) and `misc` (Opérations diverses) are PROVISIONAL.
         * @enum {string}
         */
        AccountingJournalKey: "sales" | "bank" | "cash" | "misc";
        AccountingLedger: {
            account: components["schemas"]["LedgerAccountKey"];
            account_code: components["schemas"]["LedgerAccountCode"];
            /** @description The balance at the end of the last day. */
            closing: components["schemas"]["LedgerBalance"];
            items: components["schemas"]["LedgerLine"][];
            /** @description Pass it as `cursor` for the next page. Null on the last page. */
            next_cursor: string | null;
            /** @description The balance at the start of the first day, from every earlier entry. */
            opening: components["schemas"]["LedgerBalance"];
            totals: components["schemas"]["LedgerTotals"];
        };
        /** @description What is still open among the records dated up to the end of the month. "Banque pointée" of A24 is the accountant's word and has no figure. */
        AccountingMonthChecks: {
            /** @description Cash sessions with driver cash of the month that no cashier has counted yet. */
            open_cash_sessions: number;
            /** @description Invoices and credit notes TTN has not accepted (waiting or rejected). */
            ttn_pending: number;
            /** @description Counts not settled yet (the driver has not answered, or a gap waits for its decision). Whatever is decided, the entries stay the same. */
            undecided_counts: number;
        };
        AccountingMonthClose: {
            /**
             * @description The accountant checked the bank account against its statement ("Banque pointée").
             * @constant
             */
            bank_checked: true;
            /** @description Needed when `open_cash_sessions` is above 0. The drivers can then no longer correct that cash. */
            open_cash_accepted?: boolean;
        };
        /** @description A month, `YYYY-MM` in Africa/Tunis. */
        AccountingMonthKey: string;
        AccountingMonthNext: {
            checks: components["schemas"]["AccountingMonthChecks"];
            /** @description False while the month is not over; it cannot be closed yet. */
            ended: boolean;
            month: components["schemas"]["AccountingMonthKey"];
        };
        AccountingMonthReopen: {
            reason: string;
        };
        AccountingMonths: {
            /**
             * Format: date
             * @description The last closed day. Null while no month is closed.
             */
            closed_through: string | null;
            closings: components["schemas"]["AccountingClosing"][];
            /** @description The month to close next. Null while the platform holds no record. */
            next: components["schemas"]["AccountingMonthNext"] | null;
        };
        AccountingReopening: {
            at: components["schemas"]["UtcTimestamp"];
            by: components["schemas"]["CashParty"];
            reason: string;
        };
        /** @description The record behind an entry. */
        AccountingSource: {
            /** @description The invoice the record is about (the credit note for a refund). Null for collected cash, counts and payouts. */
            document_number: string | null;
            /**
             * Format: uuid
             * @description The invoice to open from the entry, when there is one.
             */
            invoice_id: string | null;
            kind: components["schemas"]["AccountingSourceKind"];
            /** @description The buyer as written on the invoice, or the company of a payout. Null for collected cash and counts (a driver is never named here). */
            party: string | null;
            /** @description What names the record: the number of the invoice or credit note, the reference typed with a payment, a refund or a transfer, the tracking number of an order whose cash was collected, the receipt number of a count. Null when it has none, or when the caller's role may not read it (see `getAccountingJournal`). */
            reference: string | null;
        };
        /**
         * @description The kind of record an entry comes from.
         * @enum {string}
         */
        AccountingSourceKind: "invoice" | "creditNote" | "payment" | "paymentCancel" | "refund" | "freightCollected" | "codCollected" | "cashCount" | "codPayout";
        /**
         * @description Whether the company may order on account now (R104, R211). When several apply, the first wins: `contractRequired`, then `invoiceOverdue`, then `creditLimitReached`; `createOrder` refuses in the same order. `contractRequired`: no approved contract (R104). `invoiceOverdue`: a monthly invoice is unpaid after its `due_on`. `creditLimitReached`: nothing is left of the limit (`available_millimes` 0); an order is still refused when its own total is above what is left (`creditLimitExceeded` on `createOrder`, a different name on purpose: the order's refusal, not the company's state).
         * @enum {string}
         */
        AccountPayment: "allowed" | "contractRequired" | "invoiceOverdue" | "creditLimitReached";
        /** @description An address as the customer typed or picked it. The server resolves the zone itself (R201). The client may send the délégation it picked from the list (`zone_id`); if a pin is sent too, the pin decides the zone. */
        AddressInput: {
            /** @default  */
            landmark: string;
            pin?: components["schemas"]["Pin"] | null;
            text: string;
            /** @description The délégation picked from the list (`zones` of the catalog). Optional. */
            zone_id?: components["schemas"]["ResourceId"];
        };
        AddressSearch: {
            /** @description False when the search server is off or did not answer. The form then works as without a search. */
            available: boolean;
            suggestions: components["schemas"]["AddressSuggestion"][];
        };
        AddressSearchRequest: {
            text: string;
        };
        AddressSuggestion: {
            /** @description The quarter and town of the map, to tell two streets of the same name apart. May be empty. */
            area: string;
            /** @description The street, quarter or place, in the script the customer typed when the map has it. */
            name: string;
            pin: components["schemas"]["Pin"];
            /** @description What the address field becomes when this place is picked. The door number and the details already typed are kept. */
            text: string;
            /** @description The served délégation around the pin, null outside every zone. */
            zone_id: components["schemas"]["ResourceId"] | null;
        };
        /** @description LIV-07, R401. A driver's request for an agent to validate the delivery of a parcel by phone, as the driver sees it (`POST /v1/parcels/{id}/validation-requests`). No staff name. */
        AgentValidation: {
            requested_at: components["schemas"]["UtcTimestamp"];
            /** @description Null while the agent has not validated. */
            validated_at: components["schemas"]["UtcTimestamp"] | null;
        };
        /** @description One line of the price. `millimes` is `unit_millimes` times `count`, except for `weight` when the parcels differ: `unit_millimes` is then null and `millimes` is the sum of each parcel's own price. `millimes` is null while GOFAST has not confirmed the line (vat and stamp, see reponses-gofast.md). `base`, `weight` and `options` are per parcel (`count` is the number of parcels; `unit_millimes` is null for `weight` when the parcels differ). `distance`, `surcharge` and `stamp` are once per order (`count` is 1). `vat` is unchanged: null until the accountant confirms. */
        AmountLine: {
            /** @description The number of parcels for a per-parcel line; 1 for a once-per-order line. */
            count: number;
            /** @enum {string} */
            kind: "base" | "distance" | "weight" | "options" | "packaging" | "surcharge" | "vat" | "stamp";
            millimes: components["schemas"]["Money"] | null;
            /** @description Price of one unit: one parcel for `base`, `weight` and `options`, the whole line for `distance`, `surcharge`, `vat` and `stamp` (`count` is 1). Null when the parcels differ (`weight`) or while the line is not confirmed. */
            unit_millimes: components["schemas"]["Money"] | null;
        };
        /** @description RA3 (R504, R505). The fees that may be added later, as they are when the quote is made. The order made from this quote keeps these amounts, whatever the settings become. Shown before the customer validates; never part of `total_millimes`. 0 is free. */
        AnnouncedFees: {
            /** @description R504. A new delivery attempt. */
            retry_fee_millimes: components["schemas"]["Money"];
            /** @description R504. The return of one parcel to the sender. */
            return_fee_millimes: components["schemas"]["Money"];
            /** @description R505. A pickup made impossible by the customer. */
            travel_fee_millimes: components["schemas"]["Money"];
        };
        /** @description R207. One surcharge inside a price: its name, what it adds to one order and its ceiling, all shown before the customer validates. `millimes` is never above `ceiling_millimes`. */
        AppliedSurcharge: {
            ceiling_millimes: components["schemas"]["Money"];
            code: components["schemas"]["SurchargeCode"];
            millimes: components["schemas"]["Money"];
        };
        /** @description The surcharges of a price, each code at most once, in the order of `SurchargeCode`. Empty when none applies. */
        AppliedSurcharges: components["schemas"]["AppliedSurcharge"][];
        /** @description A mission given to a driver: the pickup, or the delivery of parcels that wait (see `DispatchQueueItem.leg`). `proposed` until the driver answers (driver app) when `via` is `app`; `accepted` at once when `via` is `phone`. R303: while `proposed`, the offer ends at `expires_at`, the delay of the existing admin setting G-32 (120 s provisional, empty = no limit, in which case `expires_at` is null). When it ends with no answer the mission becomes `expired` and the worker offers it to the next eligible driver of `GET /v1/dispatch/drivers`. */
        Assignment: {
            /** @description R304, D8. True when the mission was made over the cash ceiling with the `cash_approval` of the request. Sent only then: absent means that no approval was used. */
            cash_approved?: boolean;
            /** Format: uuid */
            driver_id: string;
            /** @description The end of the acceptance delay (R303, G-32, same as `Mission.expires_at`). Null when `via` is `phone` and when the setting is empty. Sent once the API implements R303 (not required by the schema until then; absent means no limit). */
            expires_at?: components["schemas"]["UtcTimestamp"] | null;
            kind: components["schemas"]["MissionKind"];
            /** Format: uuid */
            mission_id: string;
            /** Format: uuid */
            order_id: string;
            /** @enum {string} */
            status: "proposed" | "accepted";
            /** @description Always sent once the API implements BO-07 (not required by the schema until then, so the 26a answer, which has no `via`, still conforms: absent means `app`). */
            via?: components["schemas"]["AssignmentVia"];
        };
        /** @description DR08, BO-07. Offers an order to a driver, or records that a driver accepted it by phone. The server knows the leg from the order: the pickup of a `confirmed` order with no active pickup mission (R301), or the delivery of the parcels that wait (R501, R503, `DispatchQueueItem.leg`). With `via: app` the driver must be offered the mission in the app. The driver is checked against R302 to R305 (see the 422 reasons of the route, the codes of `DispatchDriverReason`). */
        AssignmentCreate: {
            /** @description R304, D8 ("Aucun dépassement sans accord du responsable"). The logistics manager approves this one mission for this one driver although it takes the driver over the cash ceiling. Only the role `logistics` may send it (PROVISIONAL reading of "le responsable"): any other role gets 403 ACCESS_DENIED with nothing written. It is part of the assignment, so it is used at once, for the mission it creates, and never again: an offer refused, expired or withdrawn needs a new approval, and the worker's next offer to another driver has none. It lifts `cashCeiling` only, never `cashNotRemitted`. When the driver is not over the ceiling it is not needed: the mission is made and no approval is recorded. */
            cash_approval?: components["schemas"]["CashApproval"];
            /**
             * Format: uuid
             * @description An active account with the role `driver`.
             */
            driver_id: string;
            /** Format: uuid */
            order_id: string;
            /** @description Optional. Why the dispatcher chose this driver, or why by phone. Stored as `reason_note` on the events of the mission, with the staff actor and `via`. Never shown to the customer or the recipient (R405). */
            reason?: components["schemas"]["StaffReason"];
            /** @description When absent the server uses `app`. The default is written here, not as a schema `default`, because the generated types would then make the field required for the callers that exist today. */
            via?: components["schemas"]["AssignmentVia"];
        };
        /** @description A mission taken back by staff. `end_reason` is `withdrawn` for a proposal (the order keeps its state: `confirmed` for a pickup) and `driverRemoved` for an accepted or arrived mission (the order goes from `assigned` back to `confirmed`). */
        AssignmentEnd: {
            /** @enum {string} */
            end_reason: "withdrawn" | "driverRemoved";
            /** Format: uuid */
            mission_id: string;
            /** Format: uuid */
            order_id: string;
            /** @description For a pickup, the state this unassign left the order in (always `confirmed`), not its state now: a replay answers the same body even if the order moved since (for example a new assignment). For a delivery offer the order keeps its state (`picked_up` or `in_transit`); a replay answers its state at that moment. */
            order_status: components["schemas"]["OrderStatus"];
            /** @enum {string} */
            status: "finished";
        };
        /**
         * @description BO-07. How the driver was reached. `app` (the default): the mission is offered in the driver app and is `proposed` until the driver answers. `phone`: the dispatcher called the driver, who accepted by voice; the mission is created `accepted` and the order goes `assigned` in the same step. This is the fallback for a driver the app cannot reach (reason `callOnly`, R305).
         * @enum {string}
         */
        AssignmentVia: "app" | "phone";
        /** @description An order that is late or has no driver. It carries no phone number or address. */
        AtRiskOrder: {
            /** @description `accounts.full_name` of the driver of the order's pickup mission that is `accepted` or `arrived`, or `finished` with `end_reason` null; null otherwise (including a finished mission ended early, with an `end_reason`, and a null name). */
            driver_name: string | null;
            /** @description The promised time, defined as in `counts.late` (Helmi, 15 Dec, dashboard card A): Express = first `picked_up` status event (`core.status_events.occurred_at`, `subject_type = 'order'`) + 12 h (reponses-gofast.md:27), Standard = end of the Tunis day of that event, meaning the next Tunis midnight (FE-02; a delivery exactly at that instant is on time), Programmée = `delivery_slot_end`, known from creation (when `delivery_slot_end` is null there is no promise). The 12 h and the number of days are settings (`promise_express_hours`, `promise_standard_days`, ADM3), taken at the pickup. Null for Express and Standard before pickup (no promise yet), for example an order with no driver. */
            eta_at: components["schemas"]["UtcTimestamp"] | null;
            /** @description floor of (`eta_at` - `generated_at`) in minutes, negative when late. Null when `eta_at` is null. */
            minutes_left: number | null;
            /** Format: uuid */
            order_id: string;
            service: components["schemas"]["ServiceCode"];
            status: components["schemas"]["OrderStatus"];
            tracking_number: components["schemas"]["TrackingNumber"];
        };
        AuditActor: {
            id: components["schemas"]["ResourceId"];
            /** @description The name of the account today, kept when the access is taken away. Null only once the identity is erased (R105). */
            name: string | null;
        };
        AuditEvent: {
            /** @description Code of the action. New codes may appear. */
            action: string;
            /**
             * Format: uuid
             * @description The account that did it. Null when the platform did it, or when nobody was signed in.
             */
            actor_id: string | null;
            /** @description The name of that account today, kept when the access is taken away. Null without an actor, or once the identity is erased (R105). */
            actor_name: string | null;
            /** @description The role of the actor at the time of the action. */
            actor_role: string | null;
            at: components["schemas"]["UtcTimestamp"];
            /** @description What the action recorded (amounts in millimes, reasons, ids). The keys depend on the action. An action that changes a value records it under `before` and `after`; the actions that existed before this rule keep their own keys. */
            details: {
                [key: string]: unknown;
            };
            /** @description Kind of item the action touched. New codes may appear. */
            entity: string;
            /** @description The item. Null when the action has none. */
            entity_id: string | null;
            id: components["schemas"]["ResourceId"];
            /** @description False when the content no longer matches its fingerprint. The fingerprint is taken when the entry is written; the entries written before the fingerprint existed got theirs on the day it was installed, so it says nothing about them before that day. An entry still `waiting` for its link is checked against its own fingerprint only. */
            intact: boolean;
            /** @description The `trace_id` of the request, when it was recorded. */
            request_id: string | null;
        };
        AuditEventList: {
            items: components["schemas"]["AuditEvent"][];
            /** @description Pass it as `cursor` for the next page. Null on the last page. */
            next_cursor: string | null;
        };
        AuditFilters: {
            /** @description Codes for `action` of `listAuditEvents`. New codes may appear. */
            actions: string[];
            actors: components["schemas"]["AuditActor"][];
            /** @description Codes for `entity` of `listAuditEvents`. New codes may appear. */
            entities: string[];
        };
        AuditHead: {
            /** @description SHA-256 of this link, which covers every link before it. */
            fingerprint: string;
            /** @description Position in the chain. */
            link: number;
        };
        AuditIntegrity: {
            /** @description Entries whose content no longer matches their fingerprint. */
            altered: number;
            /** @description Links that do not follow from the one before (a link edited, removed or moved). */
            broken_links: number;
            checked_at: components["schemas"]["UtcTimestamp"];
            /** @description Entries in the log. */
            events: number;
            /** @description The oldest problem found. Null when the log is intact. */
            first_problem: components["schemas"]["AuditProblem"] | null;
            /** @description The last link. Null before the first one. */
            head: components["schemas"]["AuditHead"] | null;
            /** @description Links whose entry is gone. An entry removed while it was still `waiting` had no link and is not counted. */
            missing: number;
            /** @description Links of the chain, one per sealed entry. */
            sealed: number;
            /**
             * @description `broken` when `altered`, `missing` or `broken_links` is above zero.
             * @enum {string}
             */
            status: "intact" | "broken";
            /** @description Entries not linked yet. The platform links new entries every minute, so a number that stays up needs a look. */
            waiting: number;
        };
        AuditProblem: {
            event_id: components["schemas"]["ResourceId"];
            /** @enum {string} */
            kind: "altered" | "missing" | "brokenLink";
            /** @description Position in the chain. Null when the entry is not linked yet. */
            link: number | null;
        };
        /** @description The body of a AUTH_REQUIRED answer. The code is fixed by the status. */
        AuthRequiredBody: {
            error: components["schemas"]["ErrorInfo"] & {
                /** @constant */
                code?: "AUTH_REQUIRED";
            };
        };
        /** @description One active driver as judged at the time of the choice. */
        AutoDispatchCandidate: {
            active_missions: number;
            /** @description As `DispatchDriver.distance_m`, at the time of the choice. */
            distance_m: number | null;
            distance_precision: ("pin" | "zone") | null;
            driver_id: components["schemas"]["ResourceId"];
            /** @description The name of the driver today, read with the answer and not kept with the choice. Null once the identity is erased (R105). */
            name: string | null;
            reasons: (components["schemas"]["DispatchDriverReason"] | components["schemas"]["AutoDispatchReason"])[];
            /**
             * @description `chosen`: got the offer. `eligible`: could have, but ranked lower. `excluded`: could not, see `reasons`.
             * @enum {string}
             */
            result: "chosen" | "eligible" | "excluded";
        };
        /** @description BO-15. One decision of automatic dispatch for one leg of an order. A run of searches that find nobody is one row: it changes only when the drivers or their reasons change, and `decided_at` stays the time of the first. */
        AutoDispatchChoice: {
            /** @description Every driver who was active then, in rank order. */
            candidates: components["schemas"]["AutoDispatchCandidate"][];
            decided_at: components["schemas"]["UtcTimestamp"];
            /**
             * Format: uuid
             * @description The driver offered. Null when `outcome` is `nobody`.
             */
            driver_id: string | null;
            id: components["schemas"]["ResourceId"];
            leg: components["schemas"]["MissionKind"];
            /**
             * Format: uuid
             * @description The mission offered. Null when `outcome` is `nobody`.
             */
            mission_id: string | null;
            /** @enum {string} */
            outcome: "offered" | "nobody";
        };
        AutoDispatchChoiceList: {
            items: components["schemas"]["AutoDispatchChoice"][];
        };
        /**
         * @description BO-15. Why automatic dispatch passed over a driver, beside the codes of `DispatchDriverReason`. `alreadyAsked`: this driver was already asked for this leg. `offerPending`: the driver has an offer with a time limit, not yet answered, on another order.
         * @enum {string}
         */
        AutoDispatchReason: "alreadyAsked" | "offerPending";
        /**
         * @description BO-15, R303. `later`: the window starts in more than the lead, the server waits. `searching`: the server offers it at its next pass, or an offer after a refusal or a timeout follows. `nobody`: the last search found no driver it could offer to; the server keeps trying. `manual`: the dispatcher handles it (staff took the mission back, an offer with no end was refused or expired, the driver of the pickup still has the parcels, or a `large` parcel would leave and no offer has been refused or has expired yet: the server makes no first offer for it). `slotOver`: the window ended, the server does not start a search.
         * @enum {string}
         */
        AutoDispatchState: "later" | "searching" | "nobody" | "manual" | "slotOver";
        /**
         * @description R212. `none` before the driver arrived; `applies` after (fee from the settings); `backOfficeDecides` after a failed pickup (R505).
         * @enum {string}
         */
        CancelFee: "none" | "applies" | "backOfficeDecides";
        /**
         * @description What the client may do with an order now (R212, the domain's `CancelOption`, copied value for value; a test compares the two lists). `free`: cancel at no cost. `withFee`: cancel, the fee applies. `mayHaveFee`: the back-office decides after a failed pickup. `claimOnly`: no cancel, a claim instead. `none`: the order is over.
         * @enum {string}
         */
        CancelOptionCode: "free" | "withFee" | "mayHaveFee" | "claimOnly" | "none";
        CancelRequest: {
            /** @description The fee the customer saw before cancelling (RV-05). The server compares it with the fee that applies now; a different one gives RULE_REFUSED `feeRequired` with nothing written. For staff (agent, operations, logistics, admin) it is the fee they choose to record: `none` (the default, free) or the fee that applies now; any other value gives `feeRequired`. The choice is recorded with the staff member's id. */
            accepted_fee: components["schemas"]["CancelFee"];
            /** @description The fee amount the customer saw (`cancel_option.fee_millimes`), required with `accepted_fee` `applies`, also for staff, and refused with `none`. If it is missing, sent with `none`, or not the amount that applies now, the answer is RULE_REFUSED on this field, reason `feeRequired`, with nothing written: read the order again and ask again. The server charges its own amount; this number is only compared with it. */
            accepted_fee_millimes?: components["schemas"]["Money"];
        };
        /** @description Replay by state (R212). Cancelling an order that is already canceled answers the same, with no new event. */
        CancelResult: {
            fee: components["schemas"]["CancelFee"];
            /** @enum {string} */
            status: "canceled";
        };
        /** @description An ALTCHA challenge (v1, SHA-256 proof of work). The client finds `number` such that sha256(salt + number) = challenge, with 0 <= number <= maxnumber, and sends back the payload described on `ContactRequestInput.altcha`. The salt carries `expires` (Unix seconds): the challenge expires a short time after it is made (provisional team decision, #189). Each solved challenge is accepted once. */
        CaptchaChallenge: {
            /** @enum {string} */
            algorithm: "SHA-256";
            challenge: string;
            maxnumber: number;
            /** @description Random hex, then `?expires=<unix seconds>&`. Signed with the challenge; changing it fails the check. */
            salt: string;
            /** @description HMAC-SHA256 of the challenge with the server's key. */
            signature: string;
        };
        /** @description R304, D8. The approval of one mission over the cash ceiling. Kept in the audit log (`cashCeilingApproved`, entity `mission`) with the reason and the amounts at that moment. */
        CashApproval: {
            /** @description Why the manager accepts the excess. Required, kept in the audit log, never shown to the customer or the recipient (R405). */
            reason: components["schemas"]["StaffReason"];
            /** @description The cash the driver would hold with this mission, as the manager read it (`held_millimes` + `committed_millimes` + `to_collect_millimes` of `DispatchDriver.cash`). It is the limit of the approval: when the real total is higher by then, the answer is 422 RULE_REFUSED on `cash_approval`, reason `cashApprovalOutdated`, with nothing written. */
            total_millimes: components["schemas"]["Money"];
        };
        CashCeilings: {
            b2b: components["schemas"]["CashCeilingState"];
            b2c: components["schemas"]["CashCeilingState"];
        };
        /** @description The cash a driver holds in one segment against that segment's ceiling (R304, R701). `ok` below the warning level, `warn` from the warning level (PROVISIONAL (plan #234, approved by Helmi 15 Dec 2026; admin-editable later), setting `cash_warn_percent` (ADM3): 80 % of the ceiling), `reached` when the ceiling is reached. `held_millimes` sums the cash of all the driver's sessions not yet counted (`open` and `declared`), in this segment. */
        CashCeilingState: {
            ceiling_millimes: components["schemas"]["Money"];
            held_millimes: components["schemas"]["Money"];
            /** @enum {string} */
            state: "ok" | "warn" | "reached";
        };
        /** @description R702. The driver agrees with the count or not. A `reason` is needed when `agree` is false (422 `reasonRequired`, field `reason`). */
        CashConfirmRequest: {
            agree: boolean;
            reason?: string;
        };
        /** @description R705. The cashier sends what they counted and nothing else: there is no expected amount in the body, the server computes the total from the entries (the cashier sees it but cannot change it). A gap needs a `reason` (422 `reasonRequired`, field `reason`). */
        CashCountRequest: {
            counted_millimes: components["schemas"]["Money"];
            reason?: string;
        };
        /** @description One cash collection of a mission, a line of the session's expected amount (R304). */
        CashEntry: {
            collected_at: components["schemas"]["UtcTimestamp"];
            collected_millimes: components["schemas"]["Money"];
            expected_millimes: components["schemas"]["Money"];
            id: components["schemas"]["ResourceId"];
            kind: components["schemas"]["CashKind"];
            mission_id: components["schemas"]["ResourceId"];
            /**
             * Format: uuid
             * @description The parcel of a `cod` entry. Null for a `freight` entry, which is for the whole order.
             */
            parcel_id: string | null;
            /** @description Why the collected amount differs from the expected one. Null when it does not. */
            reason: string | null;
            segment: components["schemas"]["CashSegment"];
            tracking_number: components["schemas"]["TrackingNumber"];
        };
        /** @description The accountant's unjustified decision on a gap (R704), kept when management closes the session later (`resolution` then holds management's decision). */
        CashEscalation: {
            at: components["schemas"]["UtcTimestamp"];
            by: components["schemas"]["CashParty"];
            /** @enum {string} */
            decision: "unjustified";
            reason: string;
        };
        /** @description D8. The amount the driver hands over. The server compares it with nothing, the count comes later (R705). */
        CashHandoverRequest: {
            declared_millimes: components["schemas"]["Money"];
        };
        /**
         * @description What the driver collected, the delivery fee (`freight`) or the cash on delivery of a parcel (`cod`, PRO-04).
         * @enum {string}
         */
        CashKind: "freight" | "cod";
        /** @description A staff member or driver, by id and display name. */
        CashParty: {
            id: components["schemas"]["ResourceId"];
            name: string;
        };
        /** @description A digital receipt (D8, R702, T27). Two are issued when the driver answers the count (`confirm`, also after the gap was settled without them), whatever the gap and whatever the answer: one for the driver and one for the cashier. Its content (time, declared amount, counted amount, who counted, D8) is read from the session. */
        CashReceipt: {
            issued_at: components["schemas"]["UtcTimestamp"];
            number: string;
            /** @enum {string} */
            party: "driver" | "cashier";
        };
        /** @description How a gap was settled (R704, R705). */
        CashResolution: {
            at: components["schemas"]["UtcTimestamp"];
            by: components["schemas"]["CashParty"];
            /** @enum {string} */
            decision: "justified" | "unjustified";
            reason: string;
        };
        /** @description R704, R705. The accountant or management settles a gap with a reason. `without_driver_answer` true is needed to settle a `counted` session whose driver has not answered in time, and is refused once the driver has answered: nobody settles without reading that answer. */
        CashResolveRequest: {
            /** @enum {string} */
            decision: "justified" | "unjustified";
            reason: string;
            /** @description Absent is false. */
            without_driver_answer?: boolean;
        };
        /**
         * @description The cash segment of a collection (R304, D8): `b2b` is a merchant order, COD included; `b2c` is a private customer. Each segment has its own ceiling.
         * @enum {string}
         */
        CashSegment: "b2b" | "b2c";
        /** @description A cash session as the list and the steps return it (R701-R705). No extra field is allowed. */
        CashSession: components["schemas"]["CashSessionFields"];
        /** @description A session with its entries (`GET /v1/cash-sessions/{id}`). */
        CashSessionDetail: components["schemas"]["CashSessionFields"] & {
            entries: components["schemas"]["CashEntry"][];
        };
        /** @description The fields of a cash session, shared by `CashSession` and `CashSessionDetail` (no extra field is allowed by either). The cash a driver holds and must hand over (FIN-06, R701-R705, D8). A driver has at most one `open` session: a collection goes to it, or opens one when there is none; once the session is `declared`, new collections open a new session. Nullable fields are always present and null until the step happens. The expected total is computed from the entries and never typed (R705): the cashier sees `expected` (DR27, A22) and sends only what they counted; they cannot change the expected amount or validate the gap. */
        CashSessionFields: {
            /** @description The held cash against the ceilings (R304, R701), for an `open` session. Null in any other status. `held_millimes` sums the cash of all the driver's sessions not yet counted (`open` and `declared`), not only this one. */
            ceilings: components["schemas"]["CashCeilings"] | null;
            /** @description The cashier's reason for a gap. Null when there is none. */
            count_reason: string | null;
            counted_at: components["schemas"]["UtcTimestamp"] | null;
            counted_by: components["schemas"]["CashParty"] | null;
            /** @description The amount the cashier counted. Null until counted. */
            counted_millimes: components["schemas"]["Money"] | null;
            declared_at: components["schemas"]["UtcTimestamp"] | null;
            /** @description The amount the driver says they hand over (D8). Null until declared. */
            declared_millimes: components["schemas"]["Money"] | null;
            driver: components["schemas"]["CashParty"];
            /** @description Whether the driver agreed with the count (R702). Null until they answered. */
            driver_agreed: boolean | null;
            /** @description Until when the driver may answer before the gap can be settled without them: `counted_at` plus the setting `cash_answer_hours` (Helmi, 23 Dec 2026: 48 hours; the cahier is silent). Only for a `counted` session whose gap is not 0. Null in any other case. */
            driver_answer_due_at: components["schemas"]["UtcTimestamp"] | null;
            driver_confirmed_at: components["schemas"]["UtcTimestamp"] | null;
            /** @description The driver's reason when they disagreed. Null otherwise. */
            driver_reason: string | null;
            /** @description The accountant's unjustified decision (R704). Null when the accountant did not escalate. Kept after management closes the session. */
            escalation: components["schemas"]["CashEscalation"] | null;
            expected: components["schemas"]["CashTotals"];
            /** @description The counted amount minus the expected total (R705), computed by the server. Negative when the driver is short, so it is an integer of either sign, never a float. Null until counted. */
            gap_millimes: components["schemas"]["Money"] | number | null;
            /** @description When the handover is due (R304, D8, PROVISIONAL (plan #234, approved by Helmi 15 Dec 2026; admin-editable later), setting `cash_handover_cutoff_hour` (ADM3): 18:00 Africa/Tunis on the day after the oldest unremitted collection). Null when nothing was collected yet. */
            handover_due_at: components["schemas"]["UtcTimestamp"] | null;
            id: components["schemas"]["ResourceId"];
            /** @description True when the session is `open` or `declared` and `handover_due_at` is past (R304, D8). A `counted`, `gapPending`, `escalated` or `closed` session is never late: the cash is already in the till. A late driver gets no new cash mission (R304, `cashNotRemitted`). */
            late: boolean;
            opened_at: components["schemas"]["UtcTimestamp"];
            receipts: components["schemas"]["CashReceipt"][];
            /** @description Null until the gap is resolved (R704, R705). When management closes an escalated session, this is management's decision. */
            resolution: components["schemas"]["CashResolution"] | null;
            /** @description True when the first decision on the gap was taken because the driver had not answered in time. It stays true when the driver answers later: `driver_confirmed_at`, `driver_agreed` and `driver_reason` then hold that late answer, which changes no decision. */
            settled_without_driver: boolean;
            status: components["schemas"]["CashSessionStatus"];
        };
        CashSessionList: {
            items: components["schemas"]["CashSession"][];
            /** @description Pass it as `cursor` for the next page. Null on the last page. */
            next_cursor: string | null;
        };
        /**
         * @description FIN-06, R701-R705. `open` (the driver collects) to `declared` (the driver declared the amount handed over) to `counted` (the cashier counted; the driver agrees or not) to `closed` when the driver agrees and the gap is 0, else `gapPending` (the gap is not 0, or the driver disagreed). From `gapPending` the accountant or management resolves: justified closes it; unjustified by the accountant makes it `escalated` (R704); management decides an `escalated` session, and its decision closes it. A `counted` session with a gap that the driver left without an answer until `driver_answer_due_at` is settled the same way, without the driver (`settled_without_driver`).
         * @enum {string}
         */
        CashSessionStatus: "open" | "declared" | "counted" | "gapPending" | "escalated" | "closed";
        /** @description The amounts the session must hand over, computed from its entries and never typed (R705). `total` is `b2b` plus `b2c`, and also `cod` plus `freight`. */
        CashTotals: {
            b2b_millimes: components["schemas"]["Money"];
            b2c_millimes: components["schemas"]["Money"];
            cod_millimes: components["schemas"]["Money"];
            freight_millimes: components["schemas"]["Money"];
            total_millimes: components["schemas"]["Money"];
        };
        /**
         * @description H13 and R804. `archived` is derived: a resolved claim is archived from exactly 30 days after its closing (packages/domain claimStateOf), and is then read-only.
         * @enum {string}
         */
        ClaimState: "open" | "to_complete" | "resolved" | "archived";
        /** @description COD figures for one Tuesday. COD is never revenue (R708). The parts do not add up to all the COD that FastGo holds: cash counted on or after that Tuesday 00:00 (Africa/Tunis), and later parcels of a company already prepared for it, are in no figure here; they are in the `to_prepare_millimes` of the next Tuesday. */
        CodBalance: {
            /** @description How many companies are to prepare for this Tuesday, on all pages. */
            company_count: number;
            items: components["schemas"]["CodBalanceItem"][];
            /** @description Pass it as `cursor` for the next page. Null on the last page. */
            next_cursor: string | null;
            /** Format: date */
            payout_on: string;
            /** @description The sum of the `collected_millimes` of these companies, on all pages. */
            to_prepare_millimes: components["schemas"]["Money"];
            /** @description The net of every payout still `prepared`, of any Tuesday (A23 "À virer"). */
            to_transfer_millimes: components["schemas"]["Money"];
            /** @description The net of the payouts whose `transferred_on` is in the current month in Africa/Tunis (A23 "Reversé en"). */
            transferred_month_millimes: components["schemas"]["Money"];
            /** @description COD collected by the drivers whose cash session is not counted yet, at the time of the read (A23 "Encore chez les livreurs"). It is on no payout until the cashier counts it. */
            with_drivers_millimes: components["schemas"]["Money"];
        };
        /** @description One company with COD to pay out on `payout_on` (MER9). */
        CodBalanceItem: {
            /** @description The COD collected on these parcels, before fees and deductions. */
            collected_millimes: components["schemas"]["Money"];
            company_id: components["schemas"]["ResourceId"];
            company_name: string;
            parcel_count: number;
        };
        /**
         * @description How often the COD is paid back (R707, FIN-08). D10 (reponses-gofast.md): weekly, every Tuesday. The cahier names no other cycle; a new value is added only when GOFAST gives one.
         * @enum {string}
         */
        CodCycle: "weekly";
        /**
         * @description R707, FIN-08 "si le contrat le prévoit": the company's overdue invoices are taken from its COD payouts. Default false. Optional in a read until the API sends it (MER4).
         * @default false
         */
        CodOffsetsOverdue: boolean;
        CodPayoutCreate: {
            company_id: components["schemas"]["ResourceId"];
            /**
             * Format: date
             * @description The Tuesday of the payout, a date in Africa/Tunis (D10: "chaque mardi"). Another weekday is 400 VALIDATION_FAILED `notTuesday`; a day after today in Africa/Tunis is 409 STATE_CONFLICT `tooEarly`.
             */
            payout_on: string;
        };
        /** @description One overdue invoice taken from the COD (R707). */
        CodPayoutDeduction: {
            /** @description Millimes taken from the COD to pay this invoice, 1 or more. */
            amount_millimes: components["schemas"]["Money"];
            /** Format: date */
            due_on: string;
            invoice_id: components["schemas"]["ResourceId"];
            /** @example FAC-2026-0000001 */
            invoice_number: string;
        };
        CodPayoutDetail: components["schemas"]["CodPayoutFields"] & {
            /** @description The overdue invoices taken, oldest due date first. Their amounts add up to `deducted_millimes`. */
            deductions: components["schemas"]["CodPayoutDeduction"][];
            /** @description Every parcel of the payout, oldest delivery first. Their `collected_millimes` add up to the payout's. */
            lines: components["schemas"]["CodPayoutLine"][];
        };
        CodPayoutFields: {
            /** @description The sum of the parcels' COD collected from the recipients. It is the merchant's money, never FastGo revenue (R708). */
            collected_millimes: components["schemas"]["Money"];
            company_id: components["schemas"]["ResourceId"];
            /** @description The company's legal name as it is now. */
            company_name: string;
            /** @description R707, FIN-08: the overdue invoices of the company taken from the COD, only when its contract says so (`cod_offsets_overdue`). Never more than `collected_millimes - fees_millimes`. Each taken amount is a `codPayout` payment of that invoice (see `deductions`). */
            deducted_millimes: components["schemas"]["Money"];
            /** @description The sum of the parcels' fees (PRO-04 "frais déduits"). Helmi, 21 Dec 2026: 0 on every parcel until GOFAST names a COD fee; the freight of an order on account stays on the monthly invoice (FIN-02), so it is not taken here too. */
            fees_millimes: components["schemas"]["Money"];
            id: components["schemas"]["ResourceId"];
            /** @description collected - fees - deducted, what is sent to the merchant. 0 when the status is `offset`, 1 or more otherwise. */
            net_millimes: components["schemas"]["Money"];
            /** @description How many parcels the payout pays. A parcel is on one payout only (cahier data model, `cod_payouts`). */
            parcel_count: number;
            /**
             * Format: date
             * @description The Tuesday of the payout (Africa/Tunis).
             */
            payout_on: string;
            /**
             * Format: date
             * @description The Tuesday one week before `payout_on`. The week is the cash handed over and counted from `period_from` to `period_to` (Africa/Tunis); a parcel counted earlier and on no payout yet is added too, so none is ever left out.
             */
            period_from: string;
            /**
             * Format: date
             * @description The Monday before `payout_on`.
             */
            period_to: string;
            prepared_at: components["schemas"]["UtcTimestamp"];
            status: components["schemas"]["CodPayoutStatus"];
            /** @description The transfer number; null unless `transferred`. */
            transfer_reference: string | null;
            /**
             * Format: date
             * @description The day of the transfer; null unless `transferred`.
             */
            transferred_on: string | null;
        };
        /** @description One parcel of the statement (R707 "un relevé par colis"). */
        CodPayoutLine: {
            barcode: string;
            /** @description The COD asked on the order. */
            cod_millimes: components["schemas"]["Money"];
            /** @description What the driver collected from the recipient (FIN-06). It may differ from `cod_millimes`, with the driver's reason. */
            collected_millimes: components["schemas"]["Money"];
            /** @description When the driver recorded the COD at the delivery. */
            delivered_at: components["schemas"]["UtcTimestamp"];
            /** @description The parcel's fee (0, Helmi 21 Dec 2026; see `fees_millimes`). */
            fee_millimes: components["schemas"]["Money"];
            parcel_id: components["schemas"]["ResourceId"];
            /** @description MER7 (P05 "Destinataire"). Only in the answer to the merchant, who gave the name; absent for the staff. Null once the recipient's data is erased. */
            recipient_name?: string | null;
            tracking_number: string;
        };
        CodPayoutList: {
            items: components["schemas"]["CodPayoutSummary"][];
            /** @description Pass it as `cursor` for the next page. Null on the last page. */
            next_cursor: string | null;
        };
        /**
         * @description `prepared`: the accountant prepared it and the money is to be sent (A23 "À virer"). `transferred`: the accountant recorded the bank or postal transfer (D10) with its reference (A23 "Viré, VIR-..."). `offset`: overdue invoices took the whole amount, so nothing is sent (A23 "Compensé, facture en retard"); it is born so and never changes. A payout is never deleted.
         * @enum {string}
         */
        CodPayoutStatus: "prepared" | "transferred" | "offset";
        CodPayoutSummary: components["schemas"]["CodPayoutFields"];
        CodPayoutTransfer: {
            /** @description The bank or postal transfer number (D10). Blank after trimming is 400 VALIDATION_FAILED `required`. */
            reference: string;
            /**
             * Format: date
             * @description The day the transfer was sent, a date in Africa/Tunis. Never after today (422 RULE_REFUSED `futureDate`), nor before the payout's own Tuesday `payout_on` (`beforePayout`, PROVISIONAL), nor in a closed accounting month (`monthClosed`).
             */
            transferred_on: string;
        };
        Company: {
            /** @description When the company account was opened (A11 "client depuis"). */
            created_at: components["schemas"]["UtcTimestamp"];
            id: components["schemas"]["ResourceId"];
            /** @description Raison sociale (PRO-01). */
            legal_name: string;
            status: components["schemas"]["CompanyStatus"];
            /** @description Matricule fiscal (PRO-01). Null when the merchant gave none. */
            tax_number: string | null;
        };
        CompanyList: {
            items: components["schemas"]["Company"][];
            /** @description Pass it as `cursor` for the next page. Null on the last page. */
            next_cursor: string | null;
        };
        /**
         * @description A `closed` company gets no new contract (`createContract` answers 404).
         * @enum {string}
         */
        CompanyStatus: "active" | "closed";
        ContactRequestCreated: {
            /** Format: date-time */
            received_at: string;
            /** @description The ticket's reference, the acknowledgement shown on screen. */
            reference: components["schemas"]["TicketRef"];
        };
        /** @description The contact form, as `multipart/form-data`: text fields and at most one file part named `file`. Each text field is sent once. */
        ContactRequestInput: {
            /** @description The solved challenge: base64 of the JSON `{ "algorithm", "challenge", "number", "salt", "signature" }` (the ALTCHA widget's payload). A payload that is malformed, wrong, signed with another key, expired or already used answers 422 RULE_REFUSED (`captcha`, `failed`). */
            altcha: string;
            /**
             * Format: email
             * @description At most 254 characters (CONTACT_EMAIL_MAX_CHARS, the longest address SMTP carries).
             */
            email: string;
            /**
             * Format: binary
             * @description Optional, one file. JPEG, PNG, WebP or PDF, read from its first bytes (the file name and the declared type are not trusted): another content answers 400 (`file`, `badType`). At most 5 MB (5 242 880 bytes, MAX_ATTACHMENT_BYTES): exactly 5 MB passes, one byte more answers 400 (`file`, `tooLarge`). A second file answers 400 (`file`, `tooMany`). The file is stored unscanned and is served to nobody until a virus scan says it is clean (#215).
             */
            file?: string;
            /** @description The request text, the first message of the ticket. Stored trimmed. Blank after trimming answers 400 `minLength`, a NUL character `invalid`. At most 2 000 characters (code points, CLAIM_MESSAGE_MAX_CHARS). */
            message: string;
            /** @description Stored trimmed. Blank after trimming answers 400 `minLength`, a NUL character `invalid`. At most 100 characters (code points), a technical limit with no source in the cahier (CONTACT_NAME_MAX_CHARS). */
            name: string;
            phone: components["schemas"]["PhoneE164"];
            /** @description Optional; an empty value counts as absent. Trimmed and uppercased, then checked as a tracking number (FG-XXXX-XXXX): another value answers 422 RULE_REFUSED (`tracking_code`, `trackingInvalid`). A code that matches an order links the ticket to it; one that matches none is kept as written. Nothing in the answer says whether it matched. */
            tracking_code?: string;
            type: components["schemas"]["ContactRequestType"];
        };
        /**
         * @description What the person asks for (the form's type selector, also set by `?type=`).
         * @enum {string}
         */
        ContactRequestType: "question" | "quote" | "claim";
        Contract: {
            /** Format: date-time */
            approved_at: string | null;
            /**
             * Format: uuid
             * @description The operations account that approved it (R104). Null while `draft`.
             */
            approved_by: string | null;
            cod_cycle: components["schemas"]["CodCycle"];
            cod_offsets_overdue?: components["schemas"]["CodOffsetsOverdue"];
            company_id: components["schemas"]["ResourceId"];
            /** @description The company's legal name (raison sociale) at the time of the read. */
            company_name: string;
            /** Format: date-time */
            created_at: string;
            /** @description The staff account that prepared it. */
            created_by: components["schemas"]["ResourceId"];
            credit_limit_millimes: components["schemas"]["Money"];
            /**
             * Format: date-time
             * @description When a newer contract of the company was approved. Null otherwise.
             */
            ended_at: string | null;
            id: components["schemas"]["ResourceId"];
            payment_terms_days: number;
            status: components["schemas"]["ContractStatus"];
        };
        ContractCreate: {
            cod_cycle: components["schemas"]["CodCycle"];
            cod_offsets_overdue?: components["schemas"]["CodOffsetsOverdue"];
            company_id: components["schemas"]["ResourceId"];
            /** @description The authorized outstanding amount (PRO-05, R211). Counted tax included (team choice, MER1; the cahier does not say). 0 is allowed. Once the contract is approved it changes by `createSettingChange` and `approveSettingChange` (DR34, CC3), or by a new contract, which one operations person may prepare and approve alone (DR16; Helmi, 22 Dec 2026). */
            credit_limit_millimes: components["schemas"]["Money"];
            /** @description Days after an invoice is issued before it is late (R211). The bound 365 is technical. */
            payment_terms_days: number;
        };
        ContractList: {
            items: components["schemas"]["Contract"][];
            /** @description Pass it as `cursor` for the next page. Null on the last page. */
            next_cursor: string | null;
        };
        /**
         * @description R104: a merchant pays on account once a contract of its company is `approved` by operations. A `draft` is prepared by staff and changes nothing. Approving a contract ends the company's previous `approved` one (`ended`), so a company has at most one `approved` contract. An `ended` contract never comes back.
         * @enum {string}
         */
        ContractStatus: "draft" | "approved" | "ended";
        CreditBalance: {
            account_payment: components["schemas"]["AccountPayment"];
            /** @description The limit less the encours, never below 0. Null without an approved contract. */
            available_millimes: components["schemas"]["Money"] | null;
            company_id: components["schemas"]["ResourceId"];
            /** @description The approved contract's limit, in millimes, tax included. Null without an approved contract. */
            credit_limit_millimes: components["schemas"]["Money"] | null;
            /** @description What the company's issued monthly invoices still owe (after credit notes and payments). */
            invoiced_due_millimes: components["schemas"]["Money"];
            /** @description Orders on account not ended yet (not delivered, returned, canceled or lost), at their accepted total. */
            open_orders_millimes: components["schemas"]["Money"];
            /** @description The encours, the sum of the three parts below. */
            outstanding_millimes: components["schemas"]["Money"];
            /** @description Monthly invoices still owing something after their `due_on`. */
            overdue_invoices: number;
            /** @description The approved contract's payment terms. Null without an approved contract. */
            payment_terms_days: number | null;
            /** @description Lines of the company's monthly drafts not yet issued (freight, cancel and return fees). */
            unbilled_millimes: components["schemas"]["Money"];
        };
        CreditNote: {
            approved_at: components["schemas"]["UtcTimestamp"] | null;
            approved_by: components["schemas"]["ResourceId"] | null;
            /** @description FIN-03: where the issued credit note is with TTN (El Fatoora); null until it is issued. It is sent only after TTN accepted its invoice: `queued` also covers waiting for that, and `notSent` also covers a credit note whose invoice was never sent or was refused by TTN. */
            el_fatoora?: components["schemas"]["ElFatoora"] | null;
            id: components["schemas"]["ResourceId"];
            invoice_id: components["schemas"]["ResourceId"];
            /** @description The number of the invoice it corrects (R602). */
            invoice_number: string;
            issued_at: components["schemas"]["UtcTimestamp"] | null;
            issued_by: components["schemas"]["ResourceId"] | null;
            /**
             * @description R603. Given at issue only, continuous per year with no gap; the year is the year of `issued_at` in Africa/Tunis. Null before.
             * @example AV-2026-0000001
             */
            number: string | null;
            proposed_at: components["schemas"]["UtcTimestamp"];
            proposed_by: components["schemas"]["ResourceId"];
            reason: string;
            status: components["schemas"]["CreditNoteStatus"];
            /** @description The claim it was proposed from (BOR3), null when none. Optional only until the API sends it. */
            ticket_ref?: components["schemas"]["TicketRef"] | null;
            total_millimes: components["schemas"]["Money"];
        };
        CreditNoteCreate: {
            invoice_id: components["schemas"]["ResourceId"];
            /** @description Why the invoice is corrected (internal text, shown to staff). Blank after trimming is refused. */
            reason: string;
            /** @description BOR3 (R802): the claim this credit note compensates. The credit note is then linked to it and the cap of R802 applies. Without it, the credit note corrects the invoice and only the invoice's own cap applies. */
            ticket_ref?: components["schemas"]["TicketRef"];
            /** @description The amount credited, tax included as the invoice's total. At least 1 (0 answers 400 VALIDATION_FAILED) and never more than what is still creditable on the invoice (its total less every credit note of that invoice, proposed, approved or issued). VAT and stamp are not split here: not coded before the accountant's written answer (reponses-gofast.md:30). */
            total_millimes: components["schemas"]["Money"];
        };
        CreditNoteList: {
            items: components["schemas"]["CreditNote"][];
            /** @description Pass it as `cursor` for the next page. Null on the last page. */
            next_cursor: string | null;
        };
        /**
         * @description R803: customer service proposes, operations approves, the accountant issues. Only an `issued` credit note has a number and corrects its invoice (R602); the invoice itself never changes.
         * @enum {string}
         */
        CreditNoteStatus: "proposed" | "approved" | "issued";
        /** @description An address the customer saved, or a pickup point of the company (PRO-03). The addresses typed for one order are not here. */
        CustomerAddress: {
            id: components["schemas"]["ResourceId"];
            is_pickup_point: boolean;
            label: string;
            landmark: string;
            text: string;
        };
        CustomerContact: {
            account_id: components["schemas"]["ResourceId"];
            email: string | null;
            name: string | null;
            phone: components["schemas"]["PhoneE164"] | null;
            role: components["schemas"]["TeamRole"];
        };
        /**
         * @description The first that applies: `overdue` (as the filter), `limit_reached` (the outstanding balance is at or above the contract's limit, R211), `near_limit` (A10 "Proche du plafond": at or above 80 % of the limit. Helmi, 22 Dec 2026), else `ok`. Without a limit (a private customer, or no approved contract) only `overdue` and `ok` apply. A closed company is always `ok`.
         * @enum {string}
         */
        CustomerCreditState: "ok" | "near_limit" | "limit_reached" | "overdue";
        /** @description Null for Agent and Service client (rows DR02 and DR14). */
        CustomerFinance: {
            /** @description The company is active and has a contract in `draft`. */
            contract_to_approve: boolean;
            /** @description Null without an approved contract. */
            credit_limit_millimes: components["schemas"]["Money"] | null;
            credit_state: components["schemas"]["CustomerCreditState"];
            /** @description The company has an `approved` contract (R104). */
            has_contract: boolean;
            /** @description The balance of `getCreditBalance` for a company, the unpaid return balance (R605) for a private customer. Null for a closed company. */
            outstanding_millimes: components["schemas"]["Money"] | null;
        };
        /** @description The customer account found by phone (BO-04). Nothing else about the account is sent: no email, address, order or balance. */
        CustomerLookup: {
            id: components["schemas"]["ResourceId"];
            /** @enum {string} */
            kind: "customer" | "merchant";
            name: string;
            phone_verified: boolean;
        };
        CustomerRecord: {
            /** @description By label, then id. */
            addresses: components["schemas"]["CustomerAddress"][];
            /** @description True once the person of `phone` uses the account; `updateCustomerRecord` then refuses a new `phone` or `contact_name`. Also true when there is nobody to correct (a closed record, or a company with no active `admin`). */
            contact_locked: boolean;
            /** @description The people of the company, oldest first. Empty for a private customer. */
            contacts: components["schemas"]["CustomerContact"][];
            /** @description A11 "client depuis". */
            created_at: components["schemas"]["UtcTimestamp"];
            /** @description The e-mail of the same person as `phone`. */
            email: string | null;
            /** @description The same for `email` (a password or a Google identity is set). */
            email_locked: boolean;
            finance: components["schemas"]["CustomerFinance"] | null;
            id: components["schemas"]["ResourceId"];
            kind: components["schemas"]["CustomerRecordKind"];
            name: string | null;
            orders_30d: number;
            /** @description The phone of a private customer; for a company, the phone of its first active `admin`, by date (A11 "Appeler"). Null when there is none. */
            phone: components["schemas"]["PhoneE164"] | null;
            /** @description Whether `phone` was verified by SMS (R102). False when `phone` is null. */
            phone_verified: boolean;
            returned_30d: number;
            /** @description A11 "Chiffre d'affaires 30 j". The totals, tax included, of the orders of `orders_30d` that are not `canceled` (PROVISIONAL, the cahier gives no definition). Null for Agent and Service client (DR02). */
            revenue_30d_millimes: components["schemas"]["Money"] | null;
            status: components["schemas"]["CustomerRecordStatus"];
            /** @description Null unless the customer is suspended. `status` stays `active` meanwhile. */
            suspension: components["schemas"]["CustomerSuspension"] | null;
            /** @description Matricule fiscal (PRO-01). Null for a private customer. */
            tax_number: string | null;
        };
        CustomerRecordCounts: {
            overdue: number;
            to_approve: number;
        };
        CustomerRecordCreate: {
            /** @description Merchant only, and required for it. */
            contact_name?: string;
            /**
             * Format: email
             * @default null
             */
            email: string | null;
            kind: components["schemas"]["CustomerRecordKind"];
            /** @description The language of the messages to this person. French when absent. */
            locale?: components["schemas"]["Locale"];
            /** @description The legal name of a company, the name of a private customer. */
            name: string;
            phone: components["schemas"]["PhoneE164"];
            /**
             * @description Merchant only. No format is checked, the cahier gives none.
             * @default null
             */
            tax_number: string | null;
        };
        /** @enum {string} */
        CustomerRecordKind: "individual" | "merchant";
        CustomerRecordPage: {
            /** @description The numbers on the chips of A10, over all the customers whatever the filters. On the first page only (no `cursor`), else null; null for Agent and Service client. */
            counts: components["schemas"]["CustomerRecordCounts"] | null;
            items: components["schemas"]["CustomerRecordSummary"][];
            /** @description Pass it as `cursor` for the next page. Null on the last page. */
            next_cursor: string | null;
        };
        /** @enum {string} */
        CustomerRecordStatus: "active" | "closed";
        CustomerRecordSummary: {
            finance: components["schemas"]["CustomerFinance"] | null;
            /** @description The company of a merchant, the account of a private customer. */
            id: components["schemas"]["ResourceId"];
            kind: components["schemas"]["CustomerRecordKind"];
            /** @description Null when the customer gave none. */
            name: string | null;
            /** @description Orders created in the last 30 days, canceled ones included (PROVISIONAL). */
            orders_30d: number;
            /** @description Those of `orders_30d` that are `returned`: A10 shows them as a share ("Retours"). */
            returned_30d: number;
            status: components["schemas"]["CustomerRecordStatus"];
            /** @description Staff suspended this customer, who cannot place an order (`suspendCustomerRecord`). */
            suspended: boolean;
        };
        CustomerRecordUpdate: {
            contact_name?: string;
            /** Format: email */
            email?: string | null;
            name?: string;
            phone?: components["schemas"]["PhoneE164"];
            tax_number?: string | null;
        };
        /** @enum {string} */
        CustomerRecordView: "merchant" | "individual" | "overdue" | "to_approve" | "suspended";
        CustomerSuspension: {
            /** @description The reason the staff member wrote. For staff only, the customer is never told it. */
            reason: string;
            suspended_at: components["schemas"]["UtcTimestamp"];
        };
        /** @description Why a customer is suspended or reopened. Trimmed; only spaces is 400 `invalid`. */
        CustomerSuspensionReason: {
            reason: string;
        };
        Dashboard: {
            /** @description Up to 10 orders, late or with no driver (`confirmed` with no pickup mission in `proposed`, `accepted` or `arrived`, as `to_handle.unassigned`), ordered by `eta_at` ascending (the most late first), nulls last, then `created_at` ascending (oldest order first), then `id` ascending. */
            at_risk: components["schemas"]["AtRiskOrder"][];
            /** @description Orders created per Tunis hour, 24 entries from 0 to 23. Only for `today`; null for `7d` and `30d`. Future hours of today carry null counts. */
            by_hour: components["schemas"]["HourCount"][] | null;
            counts: components["schemas"]["DashboardCounts"];
            drivers: components["schemas"]["DashboardDrivers"];
            generated_at: components["schemas"]["UtcTimestamp"];
            /** @description DR02 roles only; absent for the others. */
            money?: components["schemas"]["DashboardMoney"];
            /** @enum {string} */
            period: "today" | "7d" | "30d";
            /** @description End of the half-open interval [`period_start`, `period_end`). Equal to `generated_at`. */
            period_end: components["schemas"]["UtcTimestamp"];
            /** @description Africa/Tunis midnight, as UTC: `today` = midnight today; `7d` = midnight 6 days ago; `30d` = midnight 29 days ago (the span includes today). */
            period_start: components["schemas"]["UtcTimestamp"];
            to_handle: components["schemas"]["DashboardToHandle"];
        };
        DashboardCount: number;
        DashboardCounts: {
            /** @description Per order, over the orders whose final status event (order event, `subject_type = 'order'`, `to_status` `delivered`, `partially_delivered`, `returned` or `lost`) has `occurred_at` in the period: `part` = delivered + partially_delivered, `whole` = those four. `canceled` is excluded. Customer refusals are to be excluded too: the reason `recipientRefused` exists (0028_dispatch_a.sql:65) but nothing writes it yet, so this stays null until P1c gives the failure reason. */
            delivery_success: components["schemas"]["DashboardRatio"] | null;
            /** @description Status events with `subject_type = 'parcel'` and `to_status` `delivery_failed` and `occurred_at` in [`period_start`, `period_end`). Each failure counts: a parcel that fails twice counts twice. */
            failed_deliveries: components["schemas"]["DashboardCount"];
            /** @description Status events with `subject_type = 'order'` and `to_status` `pickup_failed` and `occurred_at` in [`period_start`, `period_end`). Each failure counts. */
            failed_pickups: components["schemas"]["DashboardCount"];
            /** @description Snapshot at `generated_at` of the orders not in a final state, that is in `received`, `confirmed`, `assigned`, `picked_up`, `in_transit` and `pickup_failed`: exactly `OrderStatus` minus the final states `delivered`, `partially_delivered`, `returned`, `lost`, `canceled` (RV-14, so a new state is a contract change). The late ones are part of it. */
            in_progress: components["schemas"]["DashboardCount"];
            /** @description Snapshot at `generated_at` of the orders not in a final state whose promised time is before `generated_at`. Promised time, derived by the API (no stored column for Express and Standard) from GOFAST's promises (Helmi, 15 Dec, dashboard card A): Express = `core.status_events.occurred_at` of the first `picked_up` status event (`subject_type = 'order'`) + 12 h (reponses-gofast.md:27, "moins de 12 h après la collecte effective"; FE-02's "moins de 1 h" is the site text and is not used); Standard = the end of the Africa/Tunis calendar day of that same event, meaning the next Tunis midnight (FE-02 "dans la journée"); a delivery exactly at that instant is on time (at or before); Programmée = the order's column `delivery_slot_end` (migration 0011_orders_api.sql:44), known from creation, whatever the state; when `delivery_slot_end` is null there is no promise. The 12 h and the number of days are settings (`promise_express_hours`, `promise_standard_days`, ADM3), taken at the pickup. The "null before pickup" rule applies only to Express and Standard, which have no promise until the pickup event. An Express or Standard order before pickup is not late by this rule. */
            late: components["schemas"]["DashboardCount"];
            /** @description Among the orders whose final status event (order event, `subject_type = 'order'`, `to_status` `delivered` or `partially_delivered`) has `occurred_at` in the period, `part` whose event time is at or before their promised time over `whole`. Null only when no order was delivered in the period (or none of them has a promised time). Promised time, derived by the API (no stored column for Express and Standard) from GOFAST's promises (Helmi, 15 Dec, dashboard card A): Express = `core.status_events.occurred_at` of the first `picked_up` status event (`subject_type = 'order'`) + 12 h (reponses-gofast.md:27, "moins de 12 h après la collecte effective"; FE-02's "moins de 1 h" is the site text and is not used); Standard = the end of the Africa/Tunis calendar day of that same event, meaning the next Tunis midnight (FE-02 "dans la journée"); a delivery exactly at that instant is on time (at or before); Programmée = the order's column `delivery_slot_end` (migration 0011_orders_api.sql:44), known from creation, whatever the state; when `delivery_slot_end` is null there is no promise. The 12 h and the number of days are settings (`promise_express_hours`, `promise_standard_days`, ADM3), taken at the pickup. The "null before pickup" rule applies only to Express and Standard, which have no promise until the pickup event. A delivered order with no promised time (a Programmée with null `delivery_slot_end`, which migration 0011 allows) is left out of both `part` and `whole`. The ratio is null when `whole` is 0. */
            on_time_delivery: components["schemas"]["DashboardRatio"] | null;
            orders_created: components["schemas"]["OrdersCreated"];
        };
        /** @description Active driver accounts by state. A driver counts as available when on duty and last seen (`driver_devices.last_seen_at`) within the presence window, an admin setting [À FIXER]. `available` and `offline` are null until that setting exists; `on_run` is always computable. */
        DashboardDrivers: {
            /** @description On duty, seen within the presence window and with no accepted or arrived mission. Null until the presence window setting exists. */
            available: components["schemas"]["DashboardCount"] | null;
            /** @description Off duty, or not seen within the presence window. Null until the presence window setting exists. */
            offline: components["schemas"]["DashboardCount"] | null;
            /** @description Distinct drivers with a mission in `accepted` or `arrived`, whatever their duty or last-seen state (on_run even if off duty). Always computable, never null. */
            on_run: components["schemas"]["DashboardCount"];
        };
        /** @description DR02. Present in the dashboard only for management, operations and admin on this route; absent for every other role. */
        DashboardMoney: {
            /** @description R701, R703. Cash held by drivers. Null until cash sessions exist (phase 2). */
            cash_with_drivers_millimes: components["schemas"]["Money"] | null;
            /** @description COD owed to merchants (R707, R708), from `cod_payouts`. Null until cash sessions and COD payouts exist (phase 2). */
            cod_to_pay_out_millimes: components["schemas"]["Money"] | null;
            /** @description Invoiced in the period, in millimes. Null: no invoices yet, and TTC/HT is not decided (reponses-gofast.md:30). */
            invoiced_millimes: components["schemas"]["Money"] | null;
        };
        /** @description A part over a whole, `part` <= `whole`. The screen computes the percentage; there is no target (none is in the spec). */
        DashboardRatio: {
            part: components["schemas"]["DashboardCount"];
            whole: components["schemas"]["DashboardCount"];
        };
        DashboardToHandle: {
            /** @description Open claims of critical priority. Null until claims have a priority (no such field exists yet). */
            critical_claims: components["schemas"]["DashboardCount"] | null;
            /** @description Snapshot at `generated_at`: orders currently `pickup_failed` plus parcels currently `delivery_failed`. */
            open_incidents: components["schemas"]["DashboardCount"];
            /** @description Orders in `confirmed` with no pickup mission in `proposed`, `accepted` or `arrived` (the active set of `missions_one_active_pickup`, 0028_dispatch_a.sql:322). All of them are counted, with no threshold. */
            unassigned: {
                count: components["schemas"]["DashboardCount"];
                /** @description Time of the latest `confirmed` status event (`to_status` `confirmed`) of the order that has waited longest. Null when `count` is 0. */
                oldest_waiting_since: components["schemas"]["UtcTimestamp"] | null;
            };
            /** @description R210. Orders in `received` waiting for confirmation for longer than the threshold, shorter for Express. The threshold is an admin setting [À FIXER] (GOFAST gave none, none is invented): null while it does not exist. */
            unconfirmed_too_long: components["schemas"]["DashboardCount"] | null;
        };
        DelaysReport: {
            /** @description Every offer, in the order of `ServiceCode`, zero included. Each count sums to that of `total`. */
            by_service: components["schemas"]["DelaysReportService"][];
            /** @description The delivery zones with at least one order, most orders first, then by French name (no zone last), then by id. Each count sums to that of `total`. */
            by_zone: components["schemas"]["DelaysReportZone"][];
            /**
             * Format: date
             * @description First day of the period (Africa/Tunis), included.
             */
            from: string;
            /** @description When the figures were read. */
            generated_at: components["schemas"]["UtcTimestamp"];
            /**
             * Format: date
             * @description Last day of the period (Africa/Tunis), included.
             */
            to: string;
            total: components["schemas"]["DelaysReportCounts"];
        };
        DelaysReportCounts: {
            /** @description Not delivered yet at the time of the read, though the promised time has passed. */
            awaited: components["schemas"]["ReportCount"];
            /** @description Delivered after the promised time. */
            late: components["schemas"]["ReportCount"];
            /** @description Delivered at or before the promised time. */
            on_time: components["schemas"]["ReportCount"];
            /** @description Orders whose promised time passed in the period. The sum of the three other counts. */
            orders: components["schemas"]["ReportCount"];
        };
        DelaysReportService: {
            /** @description Not delivered yet at the time of the read, though the promised time has passed. */
            awaited: components["schemas"]["ReportCount"];
            /** @description Delivered after the promised time. */
            late: components["schemas"]["ReportCount"];
            /** @description Delivered at or before the promised time. */
            on_time: components["schemas"]["ReportCount"];
            /** @description Orders whose promised time passed in the period. The sum of the three other counts. */
            orders: components["schemas"]["ReportCount"];
            service: components["schemas"]["ServiceCode"];
        };
        /** @description One delivery zone. */
        DelaysReportZone: {
            /** @description Not delivered yet at the time of the read, though the promised time has passed. */
            awaited: components["schemas"]["ReportCount"];
            /** @description Delivered after the promised time. */
            late: components["schemas"]["ReportCount"];
            /** @description The name in French. */
            name: string | null;
            name_ar: string | null;
            name_en: string | null;
            /** @description Delivered at or before the promised time. */
            on_time: components["schemas"]["ReportCount"];
            /** @description Orders whose promised time passed in the period. The sum of the three other counts. */
            orders: components["schemas"]["ReportCount"];
            /** @description Null for the orders with no delivery zone recorded; the three names are then null too. */
            zone_id: string | null;
        };
        /** @description One delivery proof, by `kind` (LIV-06, LIV-07, R401). `code`: the recipient's code. `photo`: one photo of the delivery, with the `position` of the request required (400 `required` on `position` when it is missing). `signatureAndPhoto`: the recipient's signature as an image and one photo, the `position` optional. Both images come from `POST /v1/missions/{id}/photos` of the delivery mission (jpeg or png, scanned), each usable once. The strongest proof wins (regles.md section 4): the kinds accepted by the parcel's `proof_level` are listed on `POST /v1/parcels/{id}/proofs`; a kind that the level does not take answers 422 `proofKindNotAllowed` on `proof.kind`. */
        DeliveryProof: components["schemas"]["DeliveryProofCode"] | components["schemas"]["DeliveryProofPhoto"] | components["schemas"]["DeliveryProofSignatureAndPhoto"];
        /** @description The recipient's code (LIV-06, R401, R402), checked online or offline. Accepted at every `proof_level`. */
        DeliveryProofCode: {
            /** @description True when the phone checked the code against `offline_check` without a network. */
            checked_offline: boolean;
            /** @description The recipient's code, 4 digits (plan of */
            code: string;
            /**
             * @description discriminator enum property added by openapi-typescript
             * @enum {string}
             */
            kind: "code";
            /** @description The wrong codes the phone refused offline for this parcel. The server adds them to the parcel's count. A number at or over the attempts the server has left for the parcel (not the `max_attempts` the phone was given), together with the proof, is treated as a tampered app (R404): same rejected path. */
            offline_failed_attempts: number;
        };
        /** @description LIV-07, R401, R403. One photo of the delivery. The `position` of `ParcelProofRequest` is required for this kind (400 `required` on `position`). Accepted only at the level `codeOrPhotoWithPosition`. No code is compared and nothing counts for R401. */
        DeliveryProofPhoto: {
            /**
             * @description discriminator enum property added by openapi-typescript
             * @enum {string}
             */
            kind: "photo";
            photo_id: components["schemas"]["PhotoId"];
        };
        /** @description LIV-07, R401, R403. The recipient's signature as an image and one photo. The `position` of `ParcelProofRequest` is optional. Accepted at the levels `codeOrPhotoWithPosition` and `codeOrSignatureAndPhoto` (the stronger kind is taken for a lower level), and at `codeOrAgentPhoneWithSignatureAndPhoto` once an agent validated by phone (see `POST /v1/parcels/{id}/proofs`). The two ids must differ (400 on `proof.photo_id` with the reason `photoUsed` when the same id is sent twice). No code is compared and nothing counts for R401. */
        DeliveryProofSignatureAndPhoto: {
            /**
             * @description discriminator enum property added by openapi-typescript
             * @enum {string}
             */
            kind: "signatureAndPhoto";
            photo_id: components["schemas"]["PhotoId"];
            signature_photo_id: components["schemas"]["PhotoId"];
        };
        DeliveryValidation: {
            /** @description The request the staff member saw (`StaffAgentValidation.request_id`). */
            request_id: components["schemas"]["ResourceId"];
        };
        /** @description A phone enrolled for a driver (LIV-01). The PIN, its attempt count and the phone's `device_id` are never part of it. */
        Device: {
            driver_id: components["schemas"]["ResourceId"];
            enrolled_at: components["schemas"]["UtcTimestamp"];
            /** @description An id made by the server (a UUID). It is never the phone's `device_id`, which is a secret: the server stores only a hash of that one and no route, staff list included, ever returns it. This id is the `{id}` of `DELETE /v1/devices/{id}`. */
            id: components["schemas"]["ResourceId"];
            /** @description A name for the phone (for example its model). Null when none was given. */
            label: string | null;
            /** @description The last request this device made. Null until it made one. */
            last_seen_at: components["schemas"]["UtcTimestamp"] | null;
        };
        DeviceList: {
            items: components["schemas"]["Device"][];
            /** @description Pass it as `cursor` for the next page. Null on the last page. */
            next_cursor: string | null;
        };
        /** @description A discount line (CMD-10, promo code). Its amounts are negative or zero, the only ones that may be. */
        DiscountLine: {
            count: number;
            /** @constant */
            kind: "discount";
            millimes: components["schemas"]["DiscountMillimes"];
            unit_millimes: components["schemas"]["DiscountMillimes"];
        };
        /**
         * @description A discount in millimes. It is negative or zero, as in the web mock. It is the only amount that may be negative, and only on a line of kind `discount`.
         * @example -1500
         */
        DiscountMillimes: number;
        /** @description BO-06. An active driver account judged for one order (R302 to R305). */
        DispatchDriver: {
            /** @description Missions `proposed`, `accepted` or `arrived`. */
            active_missions: number;
            /** @description R304. The cash of the driver for the mission of this order, in the segment of the order. Null when the mission collects no cash, and for the role `admin`, which does not read the cash of drivers (DR27); the reasons `cashCeiling` and `cashNotRemitted` are given to every role of the route. */
            cash: components["schemas"]["DispatchDriverCash"] | null;
            /** @description The platform of the driver's device with the most recent `last_seen_at` (`ios` needs the app open to send positions, R305). A device's platform is the one recorded when it was enrolled (`driver:enrol --platform`). Null when no device is enrolled. */
            device_platform: ("android" | "ios") | null;
            /** @description Straight line from the driver to the pickup, in metres, rounded to 100 m. Pickup only. Null for a delivery (the place of the depot is not in the data), and when the driver is off duty or has no position within `driver_presence_seconds`. */
            distance_m: number | null;
            /** @description What `distance_m` is measured to: `pin`, the point of the pickup address; `zone`, a point inside the pickup délégation when there is no pin, so only a rough figure. Null with `distance_m`. */
            distance_precision: ("pin" | "zone") | null;
            driver_id: components["schemas"]["ResourceId"];
            /** @description True when `POST /v1/dispatch/assignments` with `via: app` would be accepted: no reason of `reasons` that refuses `via: app` (see `DispatchDriverReason`). A driver with only `positionLost` or `callOnly` is not eligible, and can still be assigned `via: phone`. */
            eligible: boolean;
            /** @description The most recent `driver_devices.last_seen_at` across the driver's enrolled devices (a driver can have several phones; there is no single active phone). Null when none. */
            last_seen_at: components["schemas"]["UtcTimestamp"] | null;
            name: string;
            /** @description LIV-02. Never enough alone (DA2): read it with `last_seen_at` and `position_at`. */
            on_duty: boolean;
            /** @description For the phone fallback (BO-07). Staff only. */
            phone: components["schemas"]["PhoneE164"];
            /** @description The latest `occurred_at` among the driver's recorded points (`POST /v1/positions`), each capped at the time the server received that point (reception): never later than reception, so a phone clock ahead never extends presence, and the value never moves backwards: a late batch of older points leaves it where it is. Null when none. Presence (R302, G-40, `driver_presence_seconds`) is judged on this value against server time. The position itself is not in this answer. */
            position_at: components["schemas"]["UtcTimestamp"] | null;
            /** @description Every reason that applies, not only the first (it is an array): a stale iPhone driver carries `positionLost` alongside `notAvailable`. */
            reasons: components["schemas"]["DispatchDriverReason"][];
            /** @description From the driver profile. Shown to the dispatcher, who decides by hand; the server does not match it to parcels (G-41). */
            vehicle_kind: components["schemas"]["VehicleKind"] | null;
        };
        /** @description R304, D8. `cashCeiling` applies when `held_millimes` + `committed_millimes` + `to_collect_millimes` is above `ceiling_millimes`. */
        DispatchDriverCash: {
            /** @description The ceiling of the segment, an admin setting. */
            ceiling_millimes: components["schemas"]["Money"];
            /** @description What the missions the driver already has (offered, accepted or arrived) will still bring in, in this segment. Counted so that several missions given one after the other cannot go over the ceiling together (D8: no excess without the manager's agreement). */
            committed_millimes: components["schemas"]["Money"];
            /** @description The cash of the driver not yet counted by the cashier (sessions `open` and `declared`), in this segment. */
            held_millimes: components["schemas"]["Money"];
            segment: components["schemas"]["CashSegment"];
            /** @description What the mission of this order would collect. */
            to_collect_millimes: components["schemas"]["Money"];
        };
        /** @description All active driver accounts, ranked. Order: `eligible` first, then `free` before `busy`, then the fewest `active_missions`, then the nearest (`distance_m`, null last), then `name`. Automatic dispatch (BO-15) uses the same order. Not paged: the fleet is small and the screen ranks it whole. */
        DispatchDriverList: {
            items: components["schemas"]["DispatchDriver"][];
        };
        /**
         * @description One vocabulary for the drivers list (`GET /v1/dispatch/drivers`) and for the 422 RULE_REFUSED of `POST /v1/dispatch/assignments`: a reason that blocks in the list is refused with the same code on assignment, and that mapping is stated here only. Codes only; the web translates them. Information, never blocking: `onDuty`, `free` (no mission in progress), `busy` (a mission `proposed`, `accepted` or `arrived`; ranks lower). One presence rule (R302, R305, DA2: never `on_duty` alone), read on the `position_at` of the driver (the latest recorded point, never later than its reception) and on `last_seen_at`, against server time and the admin setting `driver_presence_seconds` (300 s, 5 minutes, admin-editable, team decision G-40, provisional; it must stay well above the interval at which the app sends positions, raise it if the app sends less often): a driver is present when a request or a position of his devices is more recent than that. Blocking: `offDuty` (not on duty); `notAvailable` (on duty, but neither a request nor a position within `driver_presence_seconds`); `positionLost` (R305, only when `device_platform` is `ios`: on duty and no recent position, the app is not open, whether or not requests continue, and given alongside `notAvailable` when the request is stale too, `reasons` being an array); `callOnly` (no device session able to receive an offer: no enrolled phone, or the driver's phone most recently seen did not have the live channel `/v1/live` open within `driver_presence_seconds`, LIVE3, provisional; see live.md); `zoneNotCovered`, `insuranceExpired`, `inspectionExpired` (R302; the zone is the pickup délégation for a pickup, the délégation of the recipient for a delivery); `cashCeiling`, `cashNotRemitted` (R304, only for a mission that collects cash: a pickup paid `cashPickup`, a delivery with COD or `cashDelivery`; `cashCeiling` alone can be lifted for one mission by the logistics manager, `AssignmentCreate.cash_approval`). `positionLost` and `callOnly` refuse `via: app` only: `via: phone` is allowed (BO-07, the dispatcher calls the driver). Every other blocking reason refuses both ways. An Android driver with a recent request but no recent position is available, not `positionLost` (background positions of Android are tested in T13). A blocking reason on assignment is the same code in the 422 `fields` (callOnly 422 `callOnly`, and so on).
         * @enum {string}
         */
        DispatchDriverReason: "onDuty" | "free" | "busy" | "offDuty" | "notAvailable" | "positionLost" | "callOnly" | "zoneNotCovered" | "insuranceExpired" | "inspectionExpired" | "cashCeiling" | "cashNotRemitted";
        /** @description The drivers on duty and the rides in progress. Not paged, the fleet is small (as `DispatchDriverList`). */
        DispatchMap: {
            /** @description The server's time of this answer. The age of a position is counted from it, not from the browser's clock. */
            at: components["schemas"]["UtcTimestamp"];
            /** @description By name, then id. */
            drivers: components["schemas"]["MapDriver"][];
            /** @description The setting `driver_presence_seconds` behind `lost`. A position gets old with no event, so the screen marks it lost by itself once this delay has passed since the position's `at`, counting on from the server's `at`. */
            lost_after_seconds: number;
            /** @description The oldest accepted first, then by id. */
            rides: components["schemas"]["MapRide"][];
        };
        /** @description A mission offered to a driver who has not answered (DR08, R303). */
        DispatchOffer: {
            /** @description BO-15. True when the server made this offer as an automatic choice (`GET /v1/dispatch/choices` shows why). */
            automatic: boolean;
            driver_name: string | null;
            /** @description Null when the offer has no end. */
            expires_at: components["schemas"]["UtcTimestamp"] | null;
            /** @enum {string} */
            kind: "pickup" | "delivery";
            mission_id: components["schemas"]["ResourceId"];
            offered_at: components["schemas"]["UtcTimestamp"];
            order_id: components["schemas"]["ResourceId"];
            tracking_number: components["schemas"]["TrackingNumber"];
        };
        DispatchOfferList: {
            items: components["schemas"]["DispatchOffer"][];
            /** @description Pass it as `cursor` for the next page. Null on the last page. */
            next_cursor: string | null;
        };
        /** @description One page of the queue and the counts of the header. */
        DispatchQueue: {
            /** @description BO-15. The admin setting of the same name: how many minutes before the start of its window an order is first offered by the server. Null when automatic dispatch is off, which is the value the platform comes with. */
            auto_dispatch_lead_minutes: number | null;
            counts: components["schemas"]["DispatchQueueCounts"];
            items: components["schemas"]["DispatchQueueItem"][];
            /** @description Pass it as `cursor` for the next page. Null on the last page. */
            next_cursor: string | null;
            /** @description R303, G-39. The number of refusals after which the logistics manager is alerted: the admin setting `mission_refusals_alert` (team decision, PROVISIONAL, 3). Null when the setting is empty. Sent so the screen can mark the orders at the threshold. */
            refusals_alert_after: number | null;
        };
        /** @description The figures of the dispatch header ("14 en course, 5 disponibles", mockup A06). */
        DispatchQueueCounts: {
            /** @description Drivers who pass every R302 check (on duty, present within `driver_presence_seconds`, papers valid: insurance and inspection not expired, and at least one zone in the profile) and have no active mission (`proposed`, `accepted` or `arrived`). The papers count. No order is considered, so the pickup zone and the cash reasons are not checked. */
            drivers_available: number;
            /** @description Drivers with a mission `accepted` or `arrived`. */
            drivers_on_run: number;
            /** @description The orders waiting for a driver, all of them, whatever the filters and the page. */
            waiting: number;
        };
        /** @description BO-06. An order waiting for a driver. `leg: pickup`: `confirmed`, with no active pickup mission (R301). `leg: delivery` (R501, R503): the order is picked up or in transit, no delivery mission is active, and at least one parcel can leave: `at_depot` with an attempt left, or still `taken` because the driver of the pickup refused the delivery, or was not offered it (R304: it collects cash and the cash rule blocks him). In both cases he still has the parcels: see `held_by`. For a delivery, `parcel_count`, `cod_total_millimes` and `bulky` cover the parcels that can leave, not the whole order. */
        DispatchQueueItem: {
            arrival: components["schemas"]["QuoteZone"];
            /** @description BO-15. What automatic dispatch does with this order. Null when it is off (`DispatchQueue.auto_dispatch_lead_minutes` is null). */
            auto_dispatch: components["schemas"]["AutoDispatchState"] | null;
            /** @description True when any parcel of the order is of type `large` (the dispatcher sees it before choosing a vehicle). */
            bulky: boolean;
            cod_total_millimes: components["schemas"]["Money"];
            /** @description R503. The window the recipient picked after the last failed delivery (the earliest one when several parcels wait). Null for a pickup and when the recipient picked none. */
            delivery_slot: components["schemas"]["TimeWindow"] | null;
            departure: components["schemas"]["QuoteZone"];
            /** @description The sender declared the parcels fragile. */
            fragile: boolean;
            /** @description The driver who picked the parcels up and still has them (`taken`), so that the dispatcher can approve him (D8) or arrange where the parcels change hands. Null for a pickup, and when every parcel that waits is at the depot. */
            held_by: components["schemas"]["ParcelHolder"] | null;
            leg: components["schemas"]["MissionKind"];
            order_id: components["schemas"]["ResourceId"];
            parcel_count: number;
            payment_mode: components["schemas"]["PaymentMode"];
            pickup_slot: components["schemas"]["TimeWindow"];
            /** @description How many missions of this leg ended `refused` or `expired` (R303); for a delivery, since the last delivery that took place. The alert to the logistics manager after repeated refusals is sent by the server (G-39, see `DispatchQueue.refusals_alert_after`). */
            refusals: number;
            /** @description BO-15, A07. The round of today or later where this leg is still `waiting`; null when it is in none. The dispatcher can still give the order alone. */
            round: components["schemas"]["RoundLabel"] | null;
            service: components["schemas"]["ServiceCode"];
            tracking_number: components["schemas"]["TrackingNumber"];
            /** @description When the order became `confirmed` (the time of its `confirmed` event); for a delivery, when its parcels came to wait (the latest arrival at the depot, or the end of the refused or expired offer). The web shows "waiting more than N min" against an admin setting; no value of N is in the contract. */
            waiting_since: components["schemas"]["UtcTimestamp"];
        };
        /** @description One active délégation that has an outline, drawn as the background of the map. */
        DispatchZone: {
            /** @description A point inside the délégation (the same one as `MapStop.point` with the precision `zone`). */
            center: components["schemas"]["MapPoint"];
            /** @description French name. */
            name: string;
            name_ar: string;
            name_en: string;
            /** @description The coordinates of a GeoJSON MultiPolygon, simplified for display. Never use it to decide in which zone a point is. */
            outline: components["schemas"]["MapPolygon"][];
            zone_id: components["schemas"]["ResourceId"];
        };
        DispatchZoneList: {
            /** @description By French name. Not paged, the map needs all of them. */
            items: components["schemas"]["DispatchZone"][];
        };
        Document: {
            /** Format: date-time */
            added_at: string;
            /** @description True when the reader may remove it (`removeDocument`). Always false for a document that is not an upload. */
            can_remove: boolean;
            /** @enum {string} */
            content_type: "image/jpeg" | "image/png" | "image/webp" | "application/pdf";
            /**
             * Format: date
             * @description The last day the paper is valid, when one was given at the upload. Null otherwise.
             */
            expires_on: string | null;
            /** @description The id at its source: of the invoice, the credit note, the proof image, the file of the application or the upload. With `source` it names the document. */
            id: components["schemas"]["ResourceId"];
            /** @description How long the document is kept, in months: 120 for an invoice and a credit note, 12 for a delivery proof, the setting of its kind for an upload (`document_*_months`). Always null for a paper of a driver application. Null: no period is decided and no period erases it. A screen shows `expires_on` first when there is one, and says that the period is not decided when both are null (for a `contract`: kept for the duration of the contract, as screen A28 writes it). */
            keep_months: number | null;
            kind: components["schemas"]["DocumentKind"];
            link: components["schemas"]["DocumentLink"];
            /** @description The file name to show. An invoice or a credit note: `<number>.pdf`. A proof: `<tracking number>-<photo or signature>.<ext>`. A paper of an application: `<reference>-<paper>.<ext>`. An upload: the sender's name, cleaned, at most 100 characters. */
            name: string;
            source: components["schemas"]["DocumentSource"];
        };
        /** @description A `multipart/form-data` body with one file part named `file`. */
        DocumentInput: {
            /**
             * Format: date
             * @description The last day the paper is valid. Refused for a kind without an expiry date (PROVISIONAL: only `contract`, `driver_document` and `vehicle_document` have one). The retention period of the upload starts at the end of this day when that is later than the upload.
             */
            expires_on?: string;
            /** Format: binary */
            file: string;
            kind: components["schemas"]["DocumentUploadKind"];
            /** @description The order, customer record, driver or vehicle the kind is linked to. */
            link_id: components["schemas"]["ResourceId"];
        };
        /**
         * @description `invoice`, `credit_note` (issued only) and `delivery_proof` come from their own source. `driver_document` (identity card, licence, bank details) and `vehicle_document` (registration, insurance, photo of the vehicle) are uploads or papers of a driver application. The others are uploads. Who reads, adds and removes each kind: `listDocuments`.
         * @enum {string}
         */
        DocumentKind: "invoice" | "credit_note" | "delivery_proof" | "order_document" | "customer_document" | "contract" | "driver_document" | "vehicle_document";
        DocumentLink: {
            id: components["schemas"]["ResourceId"];
            /** @description The tracking number of the order, the name of the customer (of an invoice, its buyer as written), the name of the driver, or the plate, the name and the driver of the vehicle, those it has. Empty when that name was erased. */
            label: string;
            type: components["schemas"]["DocumentLinkType"];
        };
        DocumentLinkOption: {
            id: components["schemas"]["ResourceId"];
            /** @description A tracking number, a name, or the plate, name and driver of a vehicle. Never a phone number. */
            label: string;
        };
        DocumentLinkOptionList: {
            items: components["schemas"]["DocumentLinkOption"][];
        };
        /**
         * @description `customer` is a customer record: a merchant company or a private account.
         * @enum {string}
         */
        DocumentLinkType: "order" | "customer" | "driver" | "vehicle";
        DocumentPage: {
            items: components["schemas"]["Document"][];
            /** @description Pass it as `cursor` for the next page. Null on the last page. */
            next_cursor: string | null;
        };
        /**
         * @description Where the document is held. `proof` is an image of a delivery proof; `driver_application` a paper of an accepted driver application; `upload` a file added with `createDocument`.
         * @enum {string}
         */
        DocumentSource: "invoice" | "credit_note" | "proof" | "driver_application" | "upload";
        /**
         * @description The kinds `createDocument` takes.
         * @enum {string}
         */
        DocumentUploadKind: "order_document" | "customer_document" | "contract" | "driver_document" | "vehicle_document";
        DriverApplication: {
            decided_at: components["schemas"]["UtcTimestamp"] | null;
            decided_by: {
                id: components["schemas"]["ResourceId"];
                name: string;
            } | null;
            documents: components["schemas"]["DriverApplicationDocument"][];
            driver_id: components["schemas"]["ResourceId"] | null;
            /** @description The application is erased by the first daily pass after this time (PROVISIONAL retention). Null when accepted (kept with the driver's file). */
            erase_at: components["schemas"]["UtcTimestamp"] | null;
            full_name: string;
            id: components["schemas"]["ResourceId"];
            phone: components["schemas"]["PhoneE164"];
            reference: string;
            /** @description Internal. The system never sends it to the applicant. */
            refusal_reason: string | null;
            /** @description Other applications sent with this phone and still kept. */
            same_phone_count: number;
            status: components["schemas"]["DriverApplicationStatus"];
            submitted_at: components["schemas"]["UtcTimestamp"];
            vehicle: components["schemas"]["VehicleKind"];
        };
        DriverApplicationAccept: {
            /** @description The driver's number when it is not the one of the application. */
            phone?: components["schemas"]["PhoneE164"];
        };
        DriverApplicationCreated: {
            received_at: components["schemas"]["UtcTimestamp"];
            reference: string;
        };
        DriverApplicationDocument: {
            /** @enum {string} */
            content_type: "image/jpeg" | "image/png" | "image/webp" | "application/pdf";
            kind: components["schemas"]["DriverApplicationKind"];
            size_bytes: number;
            uploaded_at: components["schemas"]["UtcTimestamp"];
        };
        /** @description A `multipart/form-data` body with the token, the kind and one file part named `file`. Each text field is sent once. */
        DriverApplicationDocumentInput: {
            /** Format: binary */
            file: string;
            kind: components["schemas"]["DriverApplicationKind"];
            upload_token: string;
        };
        DriverApplicationDocumentStored: {
            /** @enum {string} */
            content_type: "image/jpeg" | "image/png" | "image/webp" | "application/pdf";
            kind: components["schemas"]["DriverApplicationKind"];
            size_bytes: number;
        };
        DriverApplicationItem: {
            decided_at: components["schemas"]["UtcTimestamp"] | null;
            /** @description The application is erased by the first daily pass after this time (PROVISIONAL retention). Null when accepted (kept with the driver's file). */
            erase_at: components["schemas"]["UtcTimestamp"] | null;
            full_name: string;
            id: components["schemas"]["ResourceId"];
            phone: components["schemas"]["PhoneE164"];
            reference: string;
            /** @description Other applications sent with this phone and still kept. */
            same_phone_count: number;
            status: components["schemas"]["DriverApplicationStatus"];
            submitted_at: components["schemas"]["UtcTimestamp"];
            vehicle: components["schemas"]["VehicleKind"];
        };
        /**
         * @description BO-11, FE-05. The documents GOFAST asks a candidate for (`docs/spec/reponses-gofast.md`, page "Devenir livreur"); nothing else without legal advice. The list is DRIVER_APPLICATION_KINDS of packages/domain.
         * @enum {string}
         */
        DriverApplicationKind: "cin" | "licence" | "registration" | "insurance" | "vehicle_photo" | "bank_details";
        DriverApplicationList: {
            items: components["schemas"]["DriverApplicationItem"][];
            /** @description Pass it as `cursor` for the next page. Null on the last page. */
            next_cursor: string | null;
        };
        DriverApplicationRefuse: {
            /** @description Free text, internal. Stored trimmed; blank answers 400 `minLength`, a NUL character `invalid`. */
            reason: string;
        };
        DriverApplicationRequest: {
            /** @description As `DriverCreate.name`. */
            full_name: string;
            phone: components["schemas"]["PhoneE164"];
            upload_token: string;
            vehicle: components["schemas"]["VehicleKind"];
        };
        DriverApplicationStart: {
            /** @description The solved challenge of `getCaptchaChallenge`, as in the contact form. */
            altcha: string;
        };
        /** @enum {string} */
        DriverApplicationStatus: "received" | "accepted" | "refused";
        DriverApplicationUpload: {
            expires_at: components["schemas"]["UtcTimestamp"];
            /** @description Proves the right to add to this application. Only its hash is stored; it is never in a URL. */
            upload_token: string;
        };
        /** @description BO-11, DR27, screen A13: the cash a driver holds now against the ceilings (R304, R701), and the gaps of their sessions counted over the last 30 days in Africa/Tunis, today included (R703; the 30 days are PROVISIONAL, from the A13 mockup). Missing and extra money are never netted. */
        DriverCash: {
            ceilings: components["schemas"]["CashCeilings"];
            /** @description The cash the driver's active missions will collect, per segment: with the money held it counts against the ceiling when a mission is given (R304, D8), as `committed_millimes` of `GET /v1/dispatch/drivers`. */
            committed: {
                b2b_millimes: components["schemas"]["Money"];
                b2c_millimes: components["schemas"]["Money"];
            };
            driver_id: components["schemas"]["ResourceId"];
            gaps: {
                extra_millimes: components["schemas"]["Money"];
                missing_millimes: components["schemas"]["Money"];
                /** @description The sessions whose counted amount is not the expected one. A right count the driver disputes is not here. */
                sessions: number;
            };
            /** @description When the money held is due (as in `CashSessionFields`), from the oldest collection not yet counted. Null when nothing is held. */
            handover_due_at: components["schemas"]["UtcTimestamp"] | null;
            /** @description True when `handover_due_at` is past. A late driver gets no new cash mission (R304). */
            late: boolean;
        };
        /** @description BO-11. A new driver account (`createDriver`). */
        DriverCreate: {
            name: string;
            /** @description The driver's own number. The first-launch code goes there. */
            phone: components["schemas"]["PhoneE164"];
        };
        /** @description What the sign-in screen needs before the PIN (AL01): the first name of the driver this phone belongs to, and whether the driver is locked. Nothing else about the driver is public. The `device_id` is not echoed: no route ever returns it. */
        DriverDeviceHint: {
            first_name: string;
            /** @description When the lock of this driver ends (the lock is per driver, see `POST /v1/driver/sessions`). Null when the driver is not locked. The phone shows the lock before the PIN is typed. */
            locked_until: components["schemas"]["UtcTimestamp"] | null;
        };
        DriverList: {
            items: components["schemas"]["DriverListItem"][];
            /** @description Pass it as `cursor` for the next page. Null on the last page. */
            next_cursor: string | null;
            /** @description How many papers are to renew (`DriverPaperRenewal`) over ALL the drivers of the list, not only this page. */
            renewals_total: number;
        };
        /** @description BO-11. One driver account of the back-office drivers screen: the identity, the duty, the profile fields of `DriverProfile` and the state of the papers. It carries no PIN and never the phone's secret `device_id`. */
        DriverListItem: {
            /** @description The platform of the driver's device with the most recent `last_seen_at` (`ios` needs the app open to send positions, R305). A device's platform is the one recorded when it was enrolled (`registerDriverPhone`). Null when no device is enrolled. */
            device_platform: ("android" | "ios") | null;
            driver_id: components["schemas"]["ResourceId"];
            /** @description Of the driver's vehicle, as in `Vehicle`. Null without a vehicle, or until set. */
            inspection_until: string | null;
            /** @description Of the driver's vehicle, as in `Vehicle`. Null without a vehicle, or until set. */
            insurance_until: string | null;
            /** @description The last request the driver's devices made. Null when none. */
            last_seen_at: components["schemas"]["UtcTimestamp"] | null;
            /** @description As in `DriverProfile`. Null until set. */
            licence_until: string | null;
            name: string;
            /** @description LIV-02. Never enough alone for availability (DA2, G-40): read it with `last_seen_at`. */
            on_duty: boolean;
            papers: components["schemas"]["DriverPapers"];
            phone: components["schemas"]["PhoneE164"];
            /** @description Until when the driver can register their phone with the SMS code (`openDriverPhoneRegistration`). Null when no registration is open: never opened, used, closed after too many wrong codes, or past its end. */
            phone_registration_until: components["schemas"]["UtcTimestamp"] | null;
            /** @description The papers to renew, the soonest end first. A paper with no date is not here, `papers` says `missing`. */
            renewals: components["schemas"]["DriverPaperRenewal"][];
            /** @description The vehicle the driver has (GES-03). Null when they have none. */
            vehicle: components["schemas"]["VehicleRef"] | null;
            /** @description Of the driver's vehicle. Null without a vehicle, or until set. */
            vehicle_kind: components["schemas"]["VehicleKind"] | null;
            /** @description The délégations the driver covers (the `id` of a zone of `GET /v1/zones`). */
            zones: components["schemas"]["ResourceId"][];
        };
        /** @description The signed-in driver (`GET /v1/driver/session`). It carries no phone, no e-mail and no earnings. */
        DriverMe: {
            driver_id: components["schemas"]["ResourceId"];
            first_name: string;
            /** @description LIV-02. True while the driver is available. */
            on_duty: boolean;
        };
        /**
         * @description BO-11, screen A13. The papers of a driver that have an end date: the driving licence, and the insurance and the technical inspection of their vehicle. The other papers of GOFAST's list (reponses-gofast.md) have none.
         * @enum {string}
         */
        DriverPaperKind: "licence" | "insurance" | "inspection";
        /** @description A paper to renew (BO-11, "documents à échéance"), already ended or ending within 30 days (PROVISIONAL, screen A12 "Sous 30 jours"). */
        DriverPaperRenewal: {
            /** @description Days from today in Africa/Tunis to `until`. 0 means today is the last valid day; below 0, the paper has ended. */
            days_left: number;
            paper: components["schemas"]["DriverPaperKind"];
            /**
             * Format: date
             * @description The last valid day.
             */
            until: string;
        };
        DriverPapers: {
            inspection: components["schemas"]["PaperState"];
            insurance: components["schemas"]["PaperState"];
            licence: components["schemas"]["PaperState"];
        };
        /** @description BO-11, screen A13: what a driver did over the last 30 days in Africa/Tunis, today included. Counts, never percentages. The cahier names "performance" without defining it, so every definition here is PROVISIONAL. */
        DriverPerformance: {
            /** @description Of `deliveries_timed`, those whose last parcel was handed over at or before the promised time. */
            deliveries_on_time: number;
            /** @description Of `succeeded`, the deliveries whose order has a promised time (`eta_at`). */
            deliveries_timed: number;
            driver_id: components["schemas"]["ResourceId"];
            /**
             * Format: date
             * @description The first day counted.
             */
            from: string;
            /** @description The missions the driver finished in the period with a result, pickups and deliveries. A mission taken away, withdrawn or canceled has none, nor has a delivery the staff closed before the driver handed over, failed or lost a parcel. */
            missions: number;
            /** @description ESP-07. The ratings received in the period, dated by the day they were given. */
            ratings: number;
            /** @description The sum of the stars of `ratings`. The average is `stars_total / ratings`; there is none when `ratings` is 0. */
            stars_total: number;
            /** @description Of `missions`, the pickups that did not fail and the deliveries where the driver handed over every parcel, none failed or lost. */
            succeeded: number;
            /**
             * Format: date
             * @description The last day counted (today).
             */
            to: string;
        };
        DriverPhoneRegistrationRequest: {
            /** @description The number that receives the code. It becomes the driver's number when it differs. */
            phone: components["schemas"]["PhoneE164"];
        };
        /** @description What R302 needs to know about a driver besides the duty: where, and with which vehicle. Read by Direction, Opérations, Logistique and Admin; the zones and the licence are written by Logistique and Admin (DR19). The insurance and the inspection are the papers of the vehicle (GES-03): they change with `updateVehicle`. */
        DriverProfile: {
            driver_id: components["schemas"]["ResourceId"];
            /** @description BO-11. The last day the driving licence is valid, a calendar date in Africa/Tunis. Null until set. R302 names the insurance and the inspection only: an ended or missing licence is shown to staff and never blocks an assignment. */
            licence_until: string | null;
            /** @description The vehicle the driver has. Null when they have none, which refuses every assignment (`insuranceExpired`, `inspectionExpired`). */
            vehicle: components["schemas"]["VehicleRef"] | null;
            /** @description The délégations the driver covers (the `id` of a zone of `GET /v1/zones`). An empty list covers none, so every order is refused with `zoneNotCovered`. */
            zones: components["schemas"]["ResourceId"][];
        };
        /** @description Only the fields sent change. At least one is required. Replay by state: sending the values the profile already has changes nothing and answers 200. */
        DriverProfileChange: {
            licence_until?: string | null;
            /** @description The whole list: it replaces the previous one. */
            zones?: components["schemas"]["ResourceId"][];
        };
        /** @description One rating as the staff read it. Never the name of the person who gave it. */
        DriverRating: {
            /** @description The free text of the customer; "" when none. */
            comment: string;
            id: components["schemas"]["ResourceId"];
            order_id: components["schemas"]["ResourceId"];
            rated_at: components["schemas"]["UtcTimestamp"];
            rated_by: components["schemas"]["RatingAuthor"];
            stars: components["schemas"]["RatingStars"];
            tags: components["schemas"]["RatingTags"];
            tracking_number: components["schemas"]["TrackingNumber"];
        };
        /** @description ESP-07, screen A13. The latest ratings of a driver over the last 30 days, newest first. */
        DriverRatings: {
            items: components["schemas"]["DriverRating"][];
        };
        DriverRegistrationCodeRequest: {
            phone: components["schemas"]["PhoneE164"];
        };
        /** @description The first launch of the driver app (LIV-01, */
        DriverRegistrationRequest: {
            /** @description The digits of the SMS code. Their number comes from the settings. */
            code: string;
            /** @description The random (v4) UUID the phone made at its first launch, as in `DriverSignInRequest`. */
            device_id: components["schemas"]["ResourceId"];
            phone: components["schemas"]["PhoneE164"];
            /**
             * Format: password
             * @description The PIN the driver chose, digits only. The number of digits is a server setting (team decision,
             */
            pin: string;
            /**
             * @description `ios` needs the app open to send positions (R305).
             * @enum {string}
             */
            platform: "android" | "ios";
        };
        /** @description The answer of the driver sign-in: the signed-in driver (the fields of `DriverMe`) and, for `transport: bearer` only, the session id to send as `Authorization: Bearer`. It carries no phone, no e-mail and no earnings. */
        DriverSignedIn: {
            driver_id: components["schemas"]["ResourceId"];
            first_name: string;
            /** @description LIV-02. True while the driver is available. */
            on_duty: boolean;
            /** @description The opaque Redis session id, only for `transport: bearer` (null with the cookie). Kept in the Android Keystore, never logged, never in `localStorage`. Not a JWT. */
            session_token: string | null;
        };
        /** @description The driver sign-in (LIV-01, cahier p.54), a recognised phone and a PIN. */
        DriverSignInRequest: {
            /** @description The random (v4) UUID the phone made at its first launch. It is a secret held only by the phone: no route returns it, the server keeps only a hash of it, and it is not written to the logs. */
            device_id: components["schemas"]["ResourceId"];
            /**
             * Format: password
             * @description Digits only. The number of digits is a server setting (G-31, unsourced, setting): the contract does not fix it. A PIN of another length is a wrong PIN (401), not a validation error, so the answer does not tell the length.
             */
            pin: string;
            /**
             * @description How the session comes back. `bearer` is for the Android app only: the answer carries `session_token` and no cookie is set. `cookie` (the default, the iPhone PWA) sets the session cookie and `session_token` is null.
             * @default cookie
             * @enum {string}
             */
            transport: "cookie" | "bearer";
        };
        DriversReport: {
            /** @description The drivers with at least one mission, most missions first, then by name (no name last), then by id. Each count sums to that of `total`. */
            by_driver: components["schemas"]["DriversReportDriver"][];
            /**
             * Format: date
             * @description First day of the period (Africa/Tunis), included.
             */
            from: string;
            /** @description When the figures were read. */
            generated_at: components["schemas"]["UtcTimestamp"];
            /**
             * Format: date
             * @description Last day of the period (Africa/Tunis), included.
             */
            to: string;
            /** @description All the drivers together. */
            total: components["schemas"]["DriversReportCounts"];
        };
        DriversReportCounts: {
            /** @description Of `missions`, the deliveries, failed ones included. */
            deliveries: components["schemas"]["ReportCount"];
            /** @description Of `deliveries`, those whose order has a claim, whatever its subject, its state and its date. A claim is about the order, so it is not proof of the driver's fault. */
            deliveries_claimed: components["schemas"]["ReportCount"];
            /** @description Of `deliveries_timed`, those handed over at or before the promised time. The others are late. */
            deliveries_on_time: components["schemas"]["ReportCount"];
            /** @description Of the successful deliveries, those whose order has a promised time. */
            deliveries_timed: components["schemas"]["ReportCount"];
            /** @description Missions finished in the period with a result, pickups and deliveries, as `missions` of `DriverPerformance`. */
            missions: components["schemas"]["ReportCount"];
            /** @description Of `missions`, the successful ones, as `succeeded` of `DriverPerformance`. The others failed, wholly or in part. */
            succeeded: components["schemas"]["ReportCount"];
        };
        DriversReportDriver: {
            /** @description Of `missions`, the deliveries, failed ones included. */
            deliveries: components["schemas"]["ReportCount"];
            /** @description Of `deliveries`, those whose order has a claim, whatever its subject, its state and its date. A claim is about the order, so it is not proof of the driver's fault. */
            deliveries_claimed: components["schemas"]["ReportCount"];
            /** @description Of `deliveries_timed`, those handed over at or before the promised time. The others are late. */
            deliveries_on_time: components["schemas"]["ReportCount"];
            /** @description Of the successful deliveries, those whose order has a promised time. */
            deliveries_timed: components["schemas"]["ReportCount"];
            /**
             * Format: uuid
             * @description The account of the driver. It tells two drivers of the same name apart.
             */
            driver_id: string;
            /** @description Whether the driver still has a page (screen A13). False for a closed account, for example. */
            has_page: boolean;
            /** @description Missions finished in the period with a result, pickups and deliveries, as `missions` of `DriverPerformance`. */
            missions: components["schemas"]["ReportCount"];
            /** @description The name of the driver. Null when there is none, as after the account is closed. */
            name: string | null;
            /** @description Of `missions`, the successful ones, as `succeeded` of `DriverPerformance`. The others failed, wholly or in part. */
            succeeded: components["schemas"]["ReportCount"];
        };
        DutyChange: {
            on_duty: boolean;
        };
        /** @description LIV-02. Whether the driver is available for missions. */
        DutyState: {
            on_duty: boolean;
            /** @description When `on_duty` took its current value. Null when the driver never set it. */
            since: components["schemas"]["UtcTimestamp"] | null;
        };
        /** @description FIN-03: where the invoice or credit note is with TTN (El Fatoora). `ttn_reference` and `qr_payload` are what TTN returned, stored as received and never changed; both are null until `accepted`. PROVISIONAL (INV8): their exact shape follows TTN's answer, confirmed once TTN access exists. */
        ElFatoora: {
            accepted_at: components["schemas"]["UtcTimestamp"] | null;
            /** @description The content of the QR code TTN returned, to print on the document as given. */
            qr_payload: string | null;
            status: components["schemas"]["ElFatooraStatus"];
            /** @description The unique identifier TTN gives the document. */
            ttn_reference: string | null;
        };
        /**
         * @description FIN-03, R604, of an invoice or an issued credit note. `notSent`: the document is not for TTN (an invoice issued before the TTN membership was opened; a credit note of such an invoice or of a refused one). `queued`: waiting to be sent, also while TTN is down (nothing is lost, the accountant is alerted) and, for a credit note, until its invoice is accepted. `accepted`: TTN gave its identifier and QR. `rejected`: TTN refused it; the accountant is alerted and, for an invoice, corrects it with a credit note (R602). PROVISIONAL (INV8): R604 names only the outage; `notSent` and `rejected` follow FIN-03 ("envoi activé dès que l'adhésion TTN est ouverte") and R602.
         * @enum {string}
         */
        ElFatooraStatus: "notSent" | "queued" | "accepted" | "rejected";
        EmailChange: {
            /** @description The digits of the code sent to `email`. Their number comes from the settings. */
            code: string;
            /** Format: email */
            email: string;
        };
        EmailCheckRequest: {
            /** Format: email */
            email: string;
        };
        /** @description The answer is the same whether or not another account has this e-mail. */
        EmailCheckSent: {
            expires_at: components["schemas"]["UtcTimestamp"];
            resend_at: components["schemas"]["UtcTimestamp"];
        };
        /**
         * @description The code never changes; the message follows Accept-Language. The first eleven are the cahier's table. INTERNAL_ERROR (500) is an addition, accepted on 14 Nov 2026.
         * @enum {string}
         */
        ErrorCode: "VALIDATION_FAILED" | "AUTH_REQUIRED" | "ACCESS_DENIED" | "SAME_ACTOR" | "NOT_FOUND" | "STATE_CONFLICT" | "KEY_REUSED" | "QUOTE_EXPIRED" | "RULE_REFUSED" | "TOO_MANY_ATTEMPTS" | "PROVIDER_UNAVAILABLE" | "INTERNAL_ERROR";
        /** @description The content of every error. Each response pins its own code (see the *Body schemas). */
        ErrorInfo: {
            code: components["schemas"]["ErrorCode"];
            fields: components["schemas"]["FieldError"][];
            /** @description In the language of Accept-Language (fr, ar, en; fr when missing or unsupported). */
            message: string;
            /**
             * @description The request id written in the server logs.
             * @example 01J9Z6K2M4
             */
            trace_id: string;
        };
        FailedParcel: {
            /** @description The wrong codes the phone refused offline for this parcel; the server adds them to the count (R401). */
            offline_failed_attempts: number;
            parcel_id: components["schemas"]["ResourceId"];
            photo_id: components["schemas"]["PhotoId"];
            reason_code: components["schemas"]["FailureReasonCode"];
            /** @description Required, not blank, when `reason_code` is `other` (R502); else 400 on `parcels[i].reason_note`, reason `required`. */
            reason_note?: string;
        };
        /** @description A pickup mission that failed (R502), with the fee it may cost the customer (R505). */
        FailedPickup: {
            driver_name: string | null;
            failure: components["schemas"]["ParcelFailure"];
            fee: components["schemas"]["PickupFeeStatus"];
            /** @description What `charge` bills, or billed. The amount in the price settings when the order was created. */
            fee_millimes: components["schemas"]["Money"];
            /** @description The id of the pickup mission that failed. */
            id: components["schemas"]["ResourceId"];
            order_id: components["schemas"]["ResourceId"];
            order_status: components["schemas"]["OrderStatus"];
            sender_name: string | null;
            tracking_number: components["schemas"]["TrackingNumber"];
        };
        FailedPickupList: {
            items: components["schemas"]["FailedPickup"][];
            /** @description Pass it as `cursor` for the next page. Null on the last page. */
            next_cursor: string | null;
        };
        /**
         * @description R502, GOFAST's answers of 6 Nov 2026: recipient absent, phone unreachable, recipient refuses the parcel, address incorrect or not found, other. The domain's `FAILURE_REASONS`, copied value for value (a test imports `FAILURE_REASONS` from `@fastgo/domain` and compares).
         * @enum {string}
         */
        FailureReasonCode: "recipientAbsent" | "phoneUnreachable" | "recipientRefused" | "addressIncorrect" | "other";
        FieldError: {
            /** @description Numbers the client may show, for example `attempts_left`. */
            details?: {
                [key: string]: number;
            };
            /**
             * @description Dotted path of the field, for example `sender.phone`.
             * @example departure
             */
            name: string;
            /**
             * @description A short camelCase reason the client maps to its own text, for example `outOfZone`.
             * @example outOfZone
             */
            reason: string;
        };
        /** @enum {string} */
        FreightPayer: "sender" | "recipient";
        GoogleSignInRequest: {
            /** @description The Google ID token. */
            credential: string;
            /** @description The code sent by SMS to the stored phone when the Google e-mail already has an account (R103). Absent on the first call. */
            link_code?: string | null;
            /** @description GH-212 (x-cahier: addition, Helmi 13 Dec). The language of a new account, the page the person chose (R902). When absent, the first of fr, ar, en in Accept-Language, else fr (R901). */
            locale?: components["schemas"]["Locale"] | null;
            /** @description GH-212 (x-cahier: addition). The phone that `phone_check_id` verified (purpose `googlePhone`): the check is bound to its phone, so a new Google account sends both. Ignored when the Google identity or e-mail already has an account. */
            phone?: components["schemas"]["PhoneE164"] | null;
            /** @description Required for a new Google account, whose phone is verified once (R103). */
            phone_check_id?: components["schemas"]["PhoneCheckId"] | null;
            /** @description GH-212 (x-cahier: addition, Helmi 13 Dec). Must be true when the call creates an account, otherwise 422 RULE_REFUSED with `terms_accepted` `termsRequired`; the time is stored on the account. Not needed to join an existing account. */
            terms_accepted?: boolean;
        };
        HourCount: {
            /** @description Orders created in this hour today. Null for an hour that has not started yet (future hour). The current hour counts up to `generated_at`. */
            current: components["schemas"]["DashboardCount"] | null;
            /** @description The Tunis hour (Africa/Tunis), not UTC. */
            hour: number;
            /** @description The same hour on the same weekday one week earlier. Null for a future hour of today. For the current hour it is the full hour a week earlier, not cut at the clock time. */
            last_week: components["schemas"]["DashboardCount"] | null;
        };
        /** @description The COD GOFAST holds for the merchants at `generated_at`, whatever the month asked (R707). `to_pay_out_millimes` = `to_prepare_millimes` + `to_transfer_millimes`. `with_drivers_millimes` is not in it: the cashier has not counted that money yet. */
        IndicatorCod: {
            to_pay_out_millimes: components["schemas"]["Money"];
            /** @description Collected on delivered parcels, counted by the cashier and on no payout yet. All of it up to now, so it can pass the `to_prepare_millimes` of getCodBalance, which stops at one Tuesday. */
            to_prepare_millimes: components["schemas"]["Money"];
            /** @description Net of the payouts prepared and not transferred yet. The same figure as in getCodBalance. */
            to_transfer_millimes: components["schemas"]["Money"];
            /** @description COD collected in cash sessions not counted yet. The same figure as in getCodBalance. */
            with_drivers_millimes: components["schemas"]["Money"];
        };
        IndicatorCount: number;
        /**
         * @description A calendar month in Africa/Tunis, `YYYY-MM`.
         * @example 2026-12
         */
        IndicatorMonth: string;
        /** @description The whole calendar month before, with the same definitions. */
        IndicatorPrevious: {
            month: components["schemas"]["IndicatorMonth"];
            orders_created: components["schemas"]["IndicatorCount"];
            orders_delivered: components["schemas"]["IndicatorCount"];
            revenue_millimes: components["schemas"]["IndicatorSignedMoney"];
        };
        /** @description Invoices not fully paid at `generated_at`, whatever the month asked. The amounts are what is still due (`due_millimes`). */
        IndicatorReceivables: {
            invoices: components["schemas"]["IndicatorCount"];
            overdue_invoices: components["schemas"]["IndicatorCount"];
            /** @description The part whose `due_on` is before today (Africa/Tunis). Only a monthly invoice has a due date (R211). */
            overdue_millimes: components["schemas"]["Money"];
            total_millimes: components["schemas"]["Money"];
        };
        /** @description What the month billed, before VAT and stamp. `total_millimes` = `order_invoices_millimes` + `monthly_billing_millimes` - `credit_notes_millimes`. The COD is never in it (R708). */
        IndicatorRevenue: {
            /** @description Credit notes issued in the month (R602). A proposed or approved one does not count. */
            credit_notes_millimes: components["schemas"]["Money"];
            /** @description Net of the lines of the merchants' monthly drafts of that month (FIN-02), issued or not. The invoice made from a draft is not counted again, whatever day it is issued. */
            monthly_billing_millimes: components["schemas"]["Money"];
            /** @description Net of the invoices of one order issued in the month (R601). */
            order_invoices_millimes: components["schemas"]["Money"];
            total_millimes: components["schemas"]["IndicatorSignedMoney"];
        };
        Indicators: {
            cod: components["schemas"]["IndicatorCod"];
            generated_at: components["schemas"]["UtcTimestamp"];
            month: components["schemas"]["IndicatorMonth"];
            previous: components["schemas"]["IndicatorPrevious"];
            receivables: components["schemas"]["IndicatorReceivables"];
            revenue: components["schemas"]["IndicatorRevenue"];
            volumes: components["schemas"]["IndicatorVolumes"];
        };
        /**
         * @description An amount in millimes that can be below 0 (the credit notes of a month can pass what it billed). Never a float.
         * @example 48500
         */
        IndicatorSignedMoney: number;
        IndicatorVolumes: {
            /** @description Orders created in the month, canceled ones included, whatever their state now. The same count as `total` of getOrdersReport. */
            orders_created: components["schemas"]["IndicatorCount"];
            /** @description Orders that ended in the month as `delivered` or `partially_delivered`, whenever they were created. */
            orders_delivered: components["schemas"]["IndicatorCount"];
        };
        /** @description The body of a INTERNAL_ERROR answer. The code is fixed by the status. */
        InternalErrorBody: {
            error: components["schemas"]["ErrorInfo"] & {
                /** @constant */
                code?: "INTERNAL_ERROR";
            };
        };
        /** @description Invoices with something still to pay; the amount is what is still due, not the invoice total. */
        InvoiceAmountDue: {
            due_millimes: components["schemas"]["Money"];
            invoices: components["schemas"]["InvoiceCount"];
        };
        /** @description The buyer as written when the invoice was issued (R602): never read again from the account, so it survives a closed account (R105, T37). A merchant's invoice carries the company's legal name and tax number. */
        InvoiceBuyer: {
            address: string | null;
            name: string;
            tax_number: string | null;
        };
        InvoiceCount: number;
        /** @description An invoice with its buyer and lines (`GET /v1/invoices/{id}`). */
        InvoiceDetail: components["schemas"]["InvoiceFields"] & {
            buyer: components["schemas"]["InvoiceBuyer"];
            /** @description Given to every reader of the invoice (the QR is printed on the client's invoice). Optional only until the API sends it (INV8). */
            el_fatoora?: components["schemas"]["ElFatoora"];
            lines: components["schemas"]["InvoiceLine"][];
            /** @description FIN-07: the steps already handled (sent, or given up), by `step`, for staff only: a customer's answer never has this field. Empty before the first one. Optional only until the API sends it (XA1). */
            reminders?: components["schemas"]["InvoiceReminder"][];
        };
        /** @description A draft with its lines (`GET /v1/invoice-drafts/{id}`), the lines the invoice will carry, in the order they were added. */
        InvoiceDraftDetail: components["schemas"]["InvoiceDraftFields"] & {
            lines: components["schemas"]["InvoiceLine"][];
        };
        InvoiceDraftFields: {
            company_id: components["schemas"]["ResourceId"];
            /** @description The company's legal name as it is now. The issued invoice keeps the name of the day it is issued (R602). */
            company_name: string;
            id: components["schemas"]["ResourceId"];
            /** @description The invoice it became; null while `open`. */
            invoice_id: components["schemas"]["ResourceId"] | null;
            net_millimes: components["schemas"]["Money"];
            /** @description How many orders the draft bills. A draft exists only once it has a line. */
            order_count: number;
            period: components["schemas"]["InvoicePeriod"];
            /** @description Null until the accountant gives the stamp of a grouped invoice (reponses-gofast.md:30). PROVISIONAL (MER2): the orders' own stamps are not added up, since a stamp is due per invoice. */
            stamp_millimes: components["schemas"]["Money"] | null;
            status: components["schemas"]["InvoiceDraftStatus"];
            /** @description net + vat + stamp, a null amount counting for 0. What the invoice will carry if it is issued now. */
            total_millimes: components["schemas"]["Money"];
            /** @description When the last line was added, or when it was issued. */
            updated_at: components["schemas"]["UtcTimestamp"];
            /** @description The sum of the orders' VAT as copied from their price, never computed here; null while any order has none (reponses-gofast.md:30). */
            vat_millimes: components["schemas"]["Money"] | null;
        };
        InvoiceDraftList: {
            items: components["schemas"]["InvoiceDraftSummary"][];
            /** @description Pass it as `cursor` for the next page. Null on the last page. */
            next_cursor: string | null;
        };
        /**
         * @description FIN-02 "avec contrôle du comptable". `open`: the month's lines are gathered here as the company's orders on account end (R601, "la ligne mensuelle se crée seule"); it has no number and is not an invoice. `issued`: the accountant issued it once the month was over; it became the invoice `invoice_id` (number FAC-AAAA-NNNNNNN, R603) and never changes again (R602).
         * @enum {string}
         */
        InvoiceDraftStatus: "open" | "issued";
        /** @description A draft as the list returns it. No extra field is allowed. */
        InvoiceDraftSummary: components["schemas"]["InvoiceDraftFields"];
        InvoiceFields: {
            /** @description The account that ordered (the sender's account). For a merchant, the company is in `buyer` of the detail. A monthly invoice (MER2, `period` given) bills orders of several members: its customer is the company's oldest member when it is issued (PROVISIONAL, MER2, as INV1 does for a company order whose creator is no longer a member). */
            customer_id: components["schemas"]["ResourceId"];
            /** @description What is still to pay. Equal to the total while no payment is recorded (INV3). */
            due_millimes: components["schemas"]["Money"];
            /**
             * Format: date
             * @description MER2: the date in Africa/Tunis after which the invoice is late (R211): the issue date plus the contract's `payment_terms_days`. Null on a per-order invoice, due when the order ends. Optional only until the API sends it (MER2).
             */
            due_on?: string | null;
            id: components["schemas"]["ResourceId"];
            issued_at: components["schemas"]["UtcTimestamp"];
            net_millimes: components["schemas"]["Money"];
            /**
             * @description R603. Continuous per year with no gap; the year is the year of `issued_at` in Africa/Tunis.
             * @example FAC-2026-0000001
             */
            number: string;
            /** @description RA17 (FIN-07, R211): something is still due and today (Africa/Tunis) is after `due_on`. Never true without a `due_on`: a per-order invoice has no date to pass. It is about this invoice: a customer record's "avec impayé" also counts an unpaid return fee (R605) and leaves out a company that is no longer active. Optional only until the API sends it (RA17). */
            overdue?: boolean;
            /** @description MER2 (FIN-02): given only on a merchant's monthly invoice, the month it bills. A per-order invoice (R601) has none. */
            period?: components["schemas"]["InvoicePeriod"];
            /** @description Null while the stamp is not given (reponses-gofast.md:30). Copied from the order's price. */
            stamp_millimes: components["schemas"]["Money"] | null;
            status: components["schemas"]["InvoiceStatus"];
            /** @description net + vat + stamp, a null amount counting for 0. */
            total_millimes: components["schemas"]["Money"];
            /** @description Null while VAT is not given (see VatRate). Copied from the order's price, never computed here. */
            vat_millimes: components["schemas"]["Money"] | null;
        };
        InvoiceLine: {
            /** @description CMD-10. The promo discount of a `freight` line, a positive amount already taken off `net_millimes`; null when none. A screen or PDF shows the transport before discount, then the discount. Optional until the API sends it (provisional, XA2). */
            discount_millimes?: components["schemas"]["Money"] | null;
            kind: components["schemas"]["InvoiceLineKind"];
            net_millimes: components["schemas"]["Money"];
            order_id: components["schemas"]["ResourceId"];
            /** @description The parcel a `returnFee` line is about (1 = first parcel of the order); null for a line of the whole order. */
            parcel_index: number | null;
            service: components["schemas"]["ServiceCode"];
            tracking_number: components["schemas"]["TrackingNumber"];
            vat_rate: components["schemas"]["VatRate"];
        };
        /**
         * @description What the line bills (R601): the freight of the order, the return fee of one returned parcel (R504, R605), the cancellation fee (R212), the travel fee of one pickup made impossible by the customer (R505), or the fee of the new delivery attempts of the order (R504, one line per order). COD is never a line (R708). The screen writes the label from the kind, in the reader's language.
         * @enum {string}
         */
        InvoiceLineKind: "freight" | "returnFee" | "cancelFee" | "travelFee" | "retryFee";
        InvoiceList: {
            items: components["schemas"]["InvoiceSummary"][];
            /** @description Pass it as `cursor` for the next page. Null on the last page. */
            next_cursor: string | null;
        };
        /**
         * @description The calendar month in Africa/Tunis, `YYYY-MM` (D10: monthly). An order ended in that month (its end time in Africa/Tunis) is a line of that month's draft.
         * @example 2026-12
         */
        InvoicePeriod: string;
        /** @description FIN-07: one automatic reminder of an unpaid invoice, whatever the number of people it was sent to. A step is sent once. After an outage only the latest step reached is sent, so an earlier one can be missing. */
        InvoiceReminder: {
            /** @description E-mails sent. */
            emails: components["schemas"]["InvoiceCount"];
            /** @description Messages given up after the last try. */
            failed: components["schemas"]["InvoiceCount"];
            /** @description When the first message of the step left. Null when none could be sent. */
            sent_at: components["schemas"]["UtcTimestamp"] | null;
            /** @description SMS sent. */
            sms: components["schemas"]["InvoiceCount"];
            /**
             * @description Days after the due date (`due_on`) at which the step opens. The message can leave later (`sent_at`).
             * @enum {integer}
             */
            step: 0 | 15 | 30;
        };
        /**
         * @description ESP-05 "statut de règlement", kept by the accountant (R608). An invoice is created `unpaid`; payments (INV3) move it. An invoice with nothing to pay (for example, a promo code took the whole price, R204) is `paid` from the start. Never a change of the invoice itself (R602).
         * @enum {string}
         */
        InvoiceStatus: "unpaid" | "partial" | "paid";
        /** @description An invoice as the list returns it. No extra field is allowed. */
        InvoiceSummary: components["schemas"]["InvoiceFields"] & {
            /** @description RA17 (DR25): the buyer's name as written on the invoice (R602), the same as `buyer.name` of the detail. Optional only until the API sends it (RA17). */
            customer_name?: string;
            /** @description RA17 (FIN-03), the same as `el_fatoora.status` of the detail. Optional only until the API sends it (RA17). */
            el_fatoora_status?: components["schemas"]["ElFatooraStatus"];
        };
        /** @description The tiles of A19 (RA17). `overdue` is part of `receivables`. */
        InvoiceTotals: {
            /** @description Invoices waiting to be sent to TTN (`queued`) and refused by it (`rejected`). */
            el_fatoora: {
                queued: components["schemas"]["InvoiceCount"];
                rejected: components["schemas"]["InvoiceCount"];
            };
            generated_at: components["schemas"]["UtcTimestamp"];
            /** @description The invoices issued in `month`, tax included, credit notes not taken off. */
            invoiced: {
                invoices: components["schemas"]["InvoiceCount"];
                total_millimes: components["schemas"]["Money"];
            };
            /** @description The current month in Africa/Tunis, the one `invoiced` is about. */
            month: components["schemas"]["InvoicePeriod"];
            overdue: components["schemas"]["InvoiceAmountDue"];
            receivables: components["schemas"]["InvoiceAmountDue"];
        };
        /** @description One balanced entry. The debits of its lines equal their credits. */
        JournalEntry: {
            /**
             * Format: date
             * @description The day of the entry in Africa/Tunis.
             */
            day: string;
            /** @description Stable, made of the kind and the id of the record. */
            id: string;
            journal: components["schemas"]["AccountingJournalKey"];
            lines: components["schemas"]["JournalLine"][];
            source: components["schemas"]["AccountingSource"];
        };
        /** @description One side of an entry. Exactly one of the two amounts is above 0. */
        JournalLine: {
            account: components["schemas"]["LedgerAccountKey"];
            account_code: components["schemas"]["LedgerAccountCode"];
            credit_millimes: components["schemas"]["Money"];
            debit_millimes: components["schemas"]["Money"];
        };
        /** @description The body of a KEY_REUSED answer. The code is fixed by the status. */
        KeyReusedBody: {
            error: components["schemas"]["ErrorInfo"] & {
                /** @constant */
                code?: "KEY_REUSED";
            };
        };
        /** @description The number of the account in the chart of accounts. Null while no number is agreed with the expert-comptable; the screen then shows `[COMPTE]`. */
        LedgerAccountCode: string | null;
        /**
         * @description An account of the ledger, as a stable key (its number is `account_code`). `customers`, `bank`, `revenue`, `vat` and `stamp` are those of the mockup A24. The others are PROVISIONAL and carry no number until the expert-comptable gives the chart of accounts: `cashDesk` (the cash counted by the cashier), `driverCash` (cash the drivers hold, not counted yet), `cashToAllocate` (freight a driver collected, not put on an invoice yet), `merchantCod` (COD owed to the merchants), `cashGap` (difference found at a count).
         * @enum {string}
         */
        LedgerAccountKey: "customers" | "bank" | "revenue" | "vat" | "stamp" | "cashDesk" | "driverCash" | "cashToAllocate" | "merchantCod" | "cashGap";
        /** @description A balance, as an amount and the side it is on. */
        LedgerBalance: {
            amount_millimes: components["schemas"]["Money"];
            /**
             * @description Null when the amount is 0.
             * @enum {string|null}
             */
            side: "debit" | "credit" | null;
        };
        LedgerLine: {
            /** @description The balance of the account after this line. */
            balance: components["schemas"]["LedgerBalance"];
            credit_millimes: components["schemas"]["Money"];
            /** Format: date */
            day: string;
            debit_millimes: components["schemas"]["Money"];
            /** @description The entry of the journal this line belongs to. */
            entry_id: string;
            journal: components["schemas"]["AccountingJournalKey"];
            source: components["schemas"]["AccountingSource"];
        };
        LedgerTotals: {
            credit_millimes: components["schemas"]["Money"];
            debit_millimes: components["schemas"]["Money"];
        };
        /** @description `alert.created`: the server raised an alert for staff. Sent once per alert (an alert is stored once, by its own key). The kept list is `GET /v1/alerts` (RA7). */
        LiveAlertCreated: {
            /** Format: uuid */
            alert_id: string;
            /** Format: date-time */
            created_at: string;
            /** @description The invoice or credit note of a `ttnRejected`, `ttnCreditNoteRejected` or `ttnDuplicate` alert; null for the other kinds. */
            document_number?: string | null;
            /**
             * Format: uuid
             * @description The driver concerned, if any (back-office A13 `/livreurs/{id}`).
             */
            driver_id: string | null;
            kind: components["schemas"]["StaffAlertKind"];
            /**
             * Format: uuid
             * @description The order concerned, if any. The alert stores `entity` and `entity_id`: an `order` gives it, a `parcel` gives the parcel's order, a cash session or a driver gives null.
             */
            order_id: string | null;
            /**
             * @description The role the alert is for, the only role that receives it (the roles the migrations write).
             * @enum {string}
             */
            recipient_role: "agent" | "operations" | "logistics" | "customer_service" | "accountant" | "management";
            /** @description The rule of regles.md that raised it, for example `R303`. */
            rule: string;
            /** @description The claim of a `claimAnswerLate` alert (R804); null for the other kinds. */
            ticket_ref?: string | null;
            /** @description The number of that order, to show without a read. */
            tracking_number: string | null;
            /** @description The paper of a `vehiclePaperEnding` alert (GES-03); null for the other kinds. */
            vehicle_paper?: components["schemas"]["VehiclePaperAlert"] | null;
        };
        /** @description `alert.updated` (RA7): an alert was marked handled, closed by the server, or opened again. The list and the count read `GET /v1/alerts` again; a notice still on the screen for a handled alert goes away. */
        LiveAlertUpdated: {
            /** Format: uuid */
            alert_id: string;
            /** @enum {string} */
            recipient_role: "agent" | "operations" | "logistics" | "customer_service" | "accountant" | "management";
            state: components["schemas"]["StaffAlertState"];
        };
        /** @description `driver.mission`: one of the signed-in driver's missions was created or changed state (an offer came in, was accepted, refused or expired, the driver arrived, the mission finished or staff removed him), or an agent validated a delivery of the mission by phone. Sent to that driver only. The app reads `GET /v1/missions` again at once: the offer, its stops and its countdown come from that read (`expires_at`, on the server's time), never from this frame. `expires_at` is here so a client can tell an offer with a delay from one without (null, R303 setting off). */
        LiveDriverMission: {
            /**
             * Format: date-time
             * @description The end of the offer (R303, offered + `mission_offer_seconds`); null when no delay is set or the mission was assigned by phone.
             */
            expires_at: string | null;
            kind: components["schemas"]["MissionKind"];
            /** Format: uuid */
            mission_id: string;
            status: components["schemas"]["MissionStatus"];
        };
        /** @description `driver.position` (BOR1, BO-02): a driver sent a newer position, or went on or off duty. The frame never carries the point: positions are personal data (D9), so the map reads `GET /v1/dispatch/map` again. A client that receives many of them reads at its own pace. */
        LiveDriverPosition: {
            /** Format: uuid */
            driver_id: string;
            on_duty: boolean;
        };
        /** @description One change, sent only to the sessions whose rights cover it (the same rights as the REST read of the same thing). At least once: the same `id` can arrive twice, the client ignores a repeat. Order is not promised (live.md): the client keys on what it reads by REST. */
        LiveEvent: {
            /**
             * Format: date-time
             * @description When the change was written (UTC).
             */
            at: string;
            /** @description The fields of the change, snake_case. Never a phone, a name or an address unless the REST read of the same session shows it. */
            data: {
                [key: string]: unknown;
            };
            /**
             * Format: uuid
             * @description The id of the change (its outbox row). Unique per event.
             */
            id: string;
            /**
             * @description What changed, dotted (for example `order.status`). The list and each `data` come with the slices that emit them.
             * @example order.status
             */
            name: string;
            /**
             * @description discriminator enum property added by openapi-typescript
             * @enum {string}
             */
            type: "event";
        };
        /**
         * @description The names of `LiveEvent.name` sent today. A client ignores a name it does not know. `driver.mission` is the driver app's (LIVE3).
         * @enum {string}
         */
        LiveEventName: "order.status" | "parcel.status" | "mission.status" | "alert.created" | "alert.updated" | "driver.mission" | "driver.position";
        /** @description Sent every `heartbeat_seconds`. The session is checked again at the same time; an ended session closes the socket with 4401. */
        LiveHeartbeat: {
            /** Format: date-time */
            at: string;
            /**
             * @description discriminator enum property added by openapi-typescript
             * @enum {string}
             */
            type: "heartbeat";
        };
        /** @description Every frame the server sends on /v1/live. `type` tells which one. */
        LiveMessage: components["schemas"]["LiveReady"] | components["schemas"]["LiveHeartbeat"] | components["schemas"]["LiveResync"] | components["schemas"]["LiveEvent"];
        /** @description `mission.status`: a mission was proposed, accepted, refused, expired, arrived or finished, staff removing a driver included (R303: a refusal or an expiry is followed by the offer to the next driver, a second event). The dispatch queue (A06) reads `GET /v1/dispatch/queue` again. */
        LiveMissionStatus: {
            from_status: components["schemas"]["MissionStatus"] | null;
            kind: components["schemas"]["MissionKind"];
            /** Format: uuid */
            mission_id: string;
            /** Format: uuid */
            order_id: string;
            status: components["schemas"]["MissionStatus"];
        };
        /** @description `order.status`: an order changed state (a row of its history). `from_status` is null for a first state. */
        LiveOrderStatus: {
            from_status: components["schemas"]["OrderStatus"] | null;
            /** Format: uuid */
            order_id: string;
            status: components["schemas"]["OrderStatus"];
            tracking_number: string;
        };
        /** @description `parcel.status`: one parcel changed state. Also sent with `from_status` equal to `status` when a driver asks for a phone validation of its delivery, or an agent gives it (LIV-07): the parcel did not move, the screen reads it again. */
        LiveParcelStatus: {
            from_status: components["schemas"]["ParcelStatus"] | null;
            /** Format: uuid */
            order_id: string;
            /** Format: uuid */
            parcel_id: string;
            status: components["schemas"]["ParcelStatus"];
        };
        /** @description The first frame, once the session is accepted. After it (and after every reconnect) the client reads the state it shows again by REST, then applies events. */
        LiveReady: {
            /** Format: date-time */
            at: string;
            /** @description The server sends a `heartbeat` this often (provisional 25 s). A client that hears nothing for twice this long closes and reconnects. */
            heartbeat_seconds: number;
            /**
             * @description discriminator enum property added by openapi-typescript
             * @enum {string}
             */
            type: "ready";
        };
        /** @description Events may have been lost on the server side (the event bus reconnected). The client reads its state again by REST, as after `ready`. */
        LiveResync: {
            /** Format: date-time */
            at: string;
            /**
             * @description discriminator enum property added by openapi-typescript
             * @enum {string}
             */
            type: "resync";
        };
        /**
         * @description R901. French is the default.
         * @enum {string}
         */
        Locale: "fr" | "ar" | "en";
        /** @description A declared loss. It is open while `validated_by` is null (RV-23). */
        LossDeclaration: {
            /** Format: date-time */
            declared_at: string;
            /** Format: uuid */
            declared_by: string;
            /** Format: uuid */
            id: string;
            /** Format: uuid */
            order_id: string;
            /** Format: uuid */
            parcel_id: string;
            reason: string;
            /**
             * Format: date-time
             * @description Null while the declaration is open.
             */
            validated_at: string | null;
            /**
             * Format: uuid
             * @description Null while the declaration is open.
             */
            validated_by: string | null;
        };
        /** @description DR11. `from` is the state of the parcel the agent saw (RV-25): the declaration is refused with 409 STATE_CONFLICT, reason `staleFrom`, when the parcel is elsewhere. `reason` is free text: the cahier gives no list for a loss. */
        LossDeclarationCreate: {
            from: components["schemas"]["ParcelStatus"];
            reason: components["schemas"]["StaffReason"];
        };
        LossValidate: {
            /** @description The state of the parcel the validator saw (RV-25). */
            from: components["schemas"]["ParcelStatus"];
        };
        /** @description BO-02. A driver on duty. No phone: DR07 lets Agent see the map and DR19 refuses Agent the drivers' files. */
        MapDriver: {
            driver_id: components["schemas"]["ResourceId"];
            /** @description Empty when the account has no name. */
            name: string;
            /** @description Null when no point was recorded since the driver went on duty. */
            position: components["schemas"]["MapDriverPosition"] | null;
            /**
             * @description `onRun`: a mission `accepted` or `arrived` (as `drivers_on_run` of the queue). `offered`: no such mission, one `proposed`. `free`: neither. It says nothing about papers, zones or cash: `GET /v1/dispatch/drivers` judges a driver for an order.
             * @enum {string}
             */
            state: "free" | "offered" | "onRun";
            vehicle_kind: components["schemas"]["VehicleKind"] | null;
        };
        /** @description The latest recorded point of a driver, taken since the driver went on duty. */
        MapDriverPosition: {
            /** @description The accuracy the source gave, in metres. */
            accuracy_m: number;
            /** @description When the point was taken, never later than its reception by the server. */
            at: components["schemas"]["UtcTimestamp"];
            lat: number;
            lng: number;
            /** @description True when the point is older than `driver_presence_seconds` (300 s, G-40, PROVISIONAL): the position stopped, the screen shows where the driver was last seen and says so. Any phone, not only an iPhone: it says the point is old, it is not the reason `positionLost` (R305). */
            lost: boolean;
            source: components["schemas"]["MapPositionSource"];
        };
        /** @description A point in WGS 84, in degrees. */
        MapPoint: {
            lat: number;
            lng: number;
        };
        /** @description The rings of one polygon, the outer one first, each closed. */
        MapPolygon: number[][][];
        /**
         * @description Where a position comes from. `phone`: the driver app (`POST /v1/positions`). GOFAST will later put a GPS in each car: that source is a new value here, and a client shows a value it does not know as a position with no source.
         * @enum {string}
         */
        MapPositionSource: "phone";
        /** @description BO-02 "courses en cours": a mission `accepted` or `arrived`. Its driver can be missing from `drivers`: a driver whose phone staff removed goes off duty and keeps the mission. No name, phone or address line of the customer or the recipient: the order page has them. */
        MapRide: {
            delivery: components["schemas"]["MapStop"];
            driver_id: components["schemas"]["ResourceId"];
            /** @description Empty when the account has no name. */
            driver_name: string;
            kind: components["schemas"]["MissionKind"];
            mission_id: components["schemas"]["ResourceId"];
            order_id: components["schemas"]["ResourceId"];
            pickup: components["schemas"]["MapStop"];
            service: components["schemas"]["ServiceCode"];
            /** @enum {string} */
            status: "accepted" | "arrived";
            tracking_number: components["schemas"]["TrackingNumber"];
        };
        /** @description One end of a ride. */
        MapStop: {
            /** @description Null when neither the address nor its délégation gives a point. */
            point: components["schemas"]["MapPoint"] | null;
            /** @description `pin`: the point of the address. `zone`: the address has no pin, the point is inside its délégation. Null with a null `point`. */
            precision: ("pin" | "zone") | null;
            zone_id: components["schemas"]["ResourceId"] | null;
            /** @description The French name of the délégation. Null when the address has none. */
            zone_name: string | null;
        };
        /** @description The signed-in person and their account. Also the answer of every sign-in route. */
        Me: {
            account_id: components["schemas"]["ResourceId"];
            /**
             * @description Merchant contract state (R104). Null for a customer.
             * @enum {string|null}
             */
            contract: "validated" | "pending" | null;
            /** Format: email */
            email: string | null;
            /** @description R101, ESP-01: true once a code sent to `email` was typed back, or Google proved it. Until then the e-mail joins no Google sign-in (R103), and the person who proves it takes it over. */
            email_verified: boolean;
            /** @description True while a Google account is linked (R103). */
            google: boolean;
            /** @enum {string} */
            kind: "customer" | "merchant" | "staff";
            locale: components["schemas"]["Locale"];
            name: string | null;
            notifications: components["schemas"]["NotificationPrefs"];
            phone: components["schemas"]["PhoneE164"] | null;
            phone_verified: boolean;
            /** @description Staff or team role (an `x-roles` slug); null for a customer. The cahier does not detail the roles inside a company (regles.md:193), so a merchant gets `admin` or `user`. */
            role: string | null;
            /** @description BO-10, BOR8: true while GOFAST staff have suspended this customer (for a merchant's member, the company), so a new order is refused with 422 `accountSuspended`; always false for staff; the reason is never given here. */
            suspended: boolean;
            /** @description The person signed in. The account itself for a customer, a team member for a merchant. */
            user_id: components["schemas"]["ResourceId"];
        };
        /** @description R902. Only the fields sent change. The phone is read-only in L1. */
        MeChange: {
            locale?: components["schemas"]["Locale"];
            name?: string;
            notifications?: components["schemas"]["NotificationPrefs"];
        };
        /** @description The company's COD on its way to it. `with_drivers` + `to_prepare` + `to_transfer` is what is still to be paid, after what a payout took for overdue invoices (R707). It is the merchant's money, never FastGo revenue (R708). */
        MerchantCod: {
            /** @description COD the drivers collected since the Tuesday one week before `next_payout_on` 00:00, counted or not (P04 "Collecté cette semaine"). */
            collected_week_millimes: components["schemas"]["Money"];
            /**
             * Format: date
             * @description The next Tuesday (D10, Africa/Tunis): today on a Tuesday while the company has no payout for today, else the first Tuesday after today. A Tuesday the accountant has missed is not named here, its money is in `to_prepare_millimes`.
             */
            next_payout_on: string;
            /** @description COD of delivered parcels whose cash session is counted and that is on no payout yet, whenever it was counted. The next payout pays it, except what is counted on that Tuesday itself, which waits for the one after (`createCodPayout`). Before the deduction of overdue invoices, which only the payout computes. */
            to_prepare_millimes: components["schemas"]["Money"];
            /** @description The net of the payouts already prepared whose transfer is not recorded yet (`prepared`). */
            to_transfer_millimes: components["schemas"]["Money"];
            /** @description COD collected by the drivers whose cash session is not counted yet (P04 "Encore chez les livreurs"). */
            with_drivers_millimes: components["schemas"]["Money"];
        };
        MerchantDashboard: {
            cod: components["schemas"]["MerchantCod"];
            /** @description The last 14 days, oldest first, today last. A day with no delivery is there with 0. */
            deliveries_by_day: components["schemas"]["MerchantDeliveryDay"][];
            generated_at: components["schemas"]["UtcTimestamp"];
            parcels: components["schemas"]["MerchantParcelCounts"];
            results_30d: components["schemas"]["MerchantResults"];
            /** @description Why the parcels counted in `results_30d.returned` came back, most frequent first: the reason of the last failed delivery of each (R502). A parcel sent back with no failed delivery is in no row, so the counts may add up to less than `returned`. */
            return_reasons: components["schemas"]["MerchantReturnReason"][];
        };
        MerchantDeliveryDay: {
            /**
             * Format: date
             * @description A day in Africa/Tunis.
             */
            date: string;
            /** @description Parcels handed over that day. */
            delivered: number;
        };
        MerchantParcelCounts: {
            /** @description Of these, the parcels in state `delivery_failed`, which wait for a new try or for their return (P01 "attendent une décision"). */
            delivery_failed: number;
            /** @description Parcels in state `to_collect`, `taken`, `at_depot`, `in_transit`, `delivery_failed` or `returning`. */
            in_progress: number;
            /** @description Of these, the parcels still `to_collect` whose pickup window starts today. A window missed on an earlier day is not counted. */
            to_collect_today: number;
        };
        /** @description The last 30 days. The delivery rate of P01 is `delivered / (delivered + returned)`; with both at 0 there is no rate to show. */
        MerchantResults: {
            /** @description Parcels handed over in the span. */
            delivered: number;
            /** @description Parcels whose return started in the span (state `returning`), each counted once. */
            returned: number;
        };
        MerchantReturnReason: {
            count: number;
            reason_code: components["schemas"]["FailureReasonCode"];
        };
        /** @description A mission of the signed-in driver (LIV-03, LIV-04; the `missions` table of regles.md). No customer phone and no earnings. `kind: delivery` (P1c, Helmi 14 Dec): after `pickedUp` the delivery leg is a mission of its own. It goes to the pickup driver by default, created `proposed` (he accepts it like any offer); it waits in the dispatch queue (`GET /v1/dispatch/queue`) for a new offer instead when R304 applies (the leg collects cash, COD or `cashDelivery`, and the pickup driver is at his cash ceiling or late with his cash handover; `delivery_offered` says it) or when the parcel goes through the depot. The delivery leg (P1c, regles.md lines 33-34, 47). A delivery mission covers the parcels of its order that are `taken` or `at_depot` when it is made (not `canceled`, `lost`, `handed_over`). When the driver accepts it (`POST /v1/missions/{id}/accept`), those parcels go `in_transit` and the order goes from `picked_up` (Prise en charge) to `in_transit` (En route) if it is still `picked_up` (it is already En route when a parcel is `at_depot`), in the same transaction. Taking the acceptance as the departure ("Départ vers le destinataire") is a PROVISIONAL team choice for Helmi to confirm: regles.md lines 45-46 allow it, lines 34 and 47 do not name the trigger; a parcel that goes through the depot waits `at_depot` until a delivery mission of a driver covers it. Then `arrived`, then the proofs and `deliveryFailed`; a parcel left `rejected` or `agentRequired` ends by `signatureAndPhoto` once an agent validated it (`POST /v1/parcels/{id}/validation-requests`, at the agent level or behind the R401 gate), by the driver's `deliveryFailed` (then R501, regles.md line 48) or by a loss declaration (see `POST /v1/parcels/{id}/proofs`). `deliveryFailed` needs the parcel `in_transit` and makes it `delivery_failed`. L1 has NO removal or reassignment of a delivery-leg driver: the mission keeps its driver (the return to Confirmée on removal, regles.md line 31, is for the pickup only). If the delivery driver cannot finish, he records `deliveryFailed` with a reason, and the parcel follows `delivery_failed` then a retry or a return (R501, regles.md line 48). A staff-side `deliveryFailed` does not exist in this slice (follow-up ticket): if the driver is gone, the only staff move for an `in_transit` parcel is the loss declaration (`POST /v1/parcels/{id}/loss-declarations`, Perdu from `in_transit`, regles.md line 47). The order cannot be cancelled while a parcel is `in_transit`: line 47 lets such a parcel go only to Remis, Remise ratée or Perdu, and R212 (line 86) sends the customer to a claim after pickup, so the cancel is refused. The times are UTC; `GET /v1/missions` answers the server's time so the phone can count down against `expires_at` when it is set. */
        Mission: {
            /** @description The `occurred_at` of the `arrived` event, accepted only when it is not before the acceptance and not later than the server's reception time plus a skew setting (else 400). Null until then. The reference for the cancel fee and the wait (regles.md line 57). */
            arrived_at: components["schemas"]["UtcTimestamp"] | null;
            /** @description The cash the driver collects on this mission, in millimes. Null when there is none. The leg follows the payment of the order: `cashPickup` makes the pickup leg collect the order total, `cashDelivery` (port dû, R607) makes the delivery leg collect it. The delivery leg also collects the COD of the order's parcels that are not `canceled` (PRO-04, LIV-08, `OrderParcel.cod_millimes`, #187), so a delivery mission carries that COD plus the order total when the payment is `cashDelivery`; a pickup mission carries the order total when the payment is `cashPickup` and never a COD. Null when the sum is 0. */
            cash_to_collect_millimes: components["schemas"]["Money"] | null;
            /** @description The delivery place (the recipient's address). Same shape as `pickup`; see `kind`. */
            delivery: components["schemas"]["MissionStop"];
            /** @description Only in the answer to a `pickedUp` event. True when the delivery of the same order is offered to this driver (`GET /v1/missions` carries it). False when R304 blocks him: it waits in the dispatch queue, and he keeps the parcels until the dispatcher tells him what to do with them. */
            delivery_offered?: boolean;
            /** @description The end of the acceptance delay (LIV-03). After it the mission can no longer be accepted or refused. The length of the delay is an admin setting, not a value of the contract: the cahier gives no number ("À mesurer au pilote", regles.md), so the setting `mission_offer_seconds` has the PROVISIONAL default of 120 s (G-32, GOFAST decides). Null means no delay is set and the offer does not expire: the phone shows no countdown, and `expired` is answered only when a delay exists. R303: at `expires_at` with no answer the mission becomes `expired` and the worker offers the pickup to the next eligible driver (the worker ends the offer after `mission_offer_seconds` and re-offers the pickup). After 3 refused or expired offers of one order (once per order; only offers that had an `expires_at` count as expired) the logistics manager is alerted (one `missionRefusals` alert): G-39, a team decision, PROVISIONAL, admin setting `mission_refusals_alert`. There is no second delay setting. */
            expires_at: components["schemas"]["UtcTimestamp"] | null;
            /** @description Null until the mission is finished. */
            finished_at: components["schemas"]["UtcTimestamp"] | null;
            id: components["schemas"]["ResourceId"];
            kind: components["schemas"]["MissionKind"];
            offered_at: components["schemas"]["UtcTimestamp"];
            order_id: components["schemas"]["ResourceId"];
            parcels: components["schemas"]["MissionParcels"];
            /** @description The pickup place (the sender's address). A mission always carries both legs, because the offer shows both (AL05); `kind` says which leg this mission is, and the driver acts on that one. */
            pickup: components["schemas"]["MissionStop"];
            /** @description The proof the delivery needs. It is per parcel in the data model (`OrderParcel.proof_level`); the mission takes the strongest level among its parcels. */
            proof_level: components["schemas"]["ProofLevel"];
            /** @description BO-15. Absent when the mission is in no round. The app shows the missions of a round in its order. */
            round?: components["schemas"]["MissionRound"];
            service: components["schemas"]["ServiceCode"];
            status: components["schemas"]["MissionStatus"];
            tracking_number: components["schemas"]["TrackingNumber"];
        };
        /** @description The cash of one mission as recorded on the driver's session (LIV-08). Sums of the mission's lines. */
        MissionCash: {
            collected_millimes: components["schemas"]["Money"];
            /** @description When the driver's entry was recorded (the API clock). */
            entered_at: components["schemas"]["UtcTimestamp"];
            expected_millimes: components["schemas"]["Money"];
            mission_id: components["schemas"]["ResourceId"];
            /** @description Null when the amount received is the expected one. */
            reason: components["schemas"]["MissionCashReason"] | null;
            reason_note: string | null;
            session_id: components["schemas"]["ResourceId"];
        };
        /**
         * @description AL12, R703. Why the cash received differs from the expected amount. PROVISIONAL list (the cahier and the mockup give none; team choice of 16 Dec 2026, admin-editable later): `paidLess` (the recipient or sender paid less), `paidMore` (paid more), `noChange` (the driver had no change to give), `other` (with a note).
         * @enum {string}
         */
        MissionCashReason: "paidLess" | "paidMore" | "noChange" | "other";
        /** @description LIV-08, AL12. `collected_millimes` null: the amount was received as expected. A number: the whole amount received for the mission; when it differs from the expected total a `reason` is needed (422 `reasonRequired`), and `other` needs a `reason_note` (400 VALIDATION_FAILED `required` on `reason_note`, blank after trimming). A reason or a note sent with null or with the expected total is ignored, and so is a note with a reason other than `other`. */
        MissionCashRequest: {
            /** @description Null, or at least 1 millime: 0 answers 400 VALIDATION_FAILED. A cash mission that collected nothing was not handed over against its cash (the parcel stays with the driver, failure flow); and a session whose lines all fell to 0 could never be declared (`noCash`) and would block the driver (R304). */
            collected_millimes: components["schemas"]["Money"] | null;
            reason?: components["schemas"]["MissionCashReason"];
            reason_note?: string;
        };
        /** @description The driver is at the address. Moves the mission from `accepted` to `arrived`. */
        MissionEventArrived: {
            client_sent_at?: components["schemas"]["UtcTimestamp"];
            /** @description Made by the phone. Scoped per driver, so the same id sent by two drivers is two events. */
            event_id: components["schemas"]["ResourceId"];
            /** @description When the driver did it, by the phone's clock. The server records its own reception time besides. */
            occurred_at: components["schemas"]["UtcTimestamp"];
            position?: components["schemas"]["MissionPosition"];
            /**
             * @description discriminator enum property added by openapi-typescript
             * @enum {string}
             */
            type: "arrived";
        };
        /** @description R501, R502, LIV-06. Delivery mission, `arrived`. One entry per parcel whose delivery failed, each with its own photo (a photo is usable once). The parcel becomes `delivery_failed` and its attempts count one more; the return follows R501 and the retry and return routes of 26a. */
        MissionEventDeliveryFailed: {
            client_sent_at?: components["schemas"]["UtcTimestamp"];
            event_id: components["schemas"]["ResourceId"];
            occurred_at: components["schemas"]["UtcTimestamp"];
            parcels: components["schemas"]["FailedParcel"][];
            position?: components["schemas"]["MissionPosition"];
            /**
             * @description discriminator enum property added by openapi-typescript
             * @enum {string}
             */
            type: "deliveryFailed";
        };
        /** @description LIV-05, LIV-06, BO-08. Pickup mission, `arrived`. `parcels` are the barcodes scanned, one per parcel; the order becomes `Prise en charge` when at least one is scanned (regles.md line 33), the scanned parcels become `taken`, and the pickup mission is `finished`. The parcels not scanned go to `canceled` (Annulé, "colis jamais remis au livreur", regles.md line 53) and take no part in the delivery leg; the order keeps going with the scanned ones. Whether GOFAST wants this for a parcel the sender forgot is for Helmi to confirm; the cahier text is followed. */
        MissionEventPickedUp: {
            client_sent_at?: components["schemas"]["UtcTimestamp"];
            event_id: components["schemas"]["ResourceId"];
            occurred_at: components["schemas"]["UtcTimestamp"];
            /** @description The barcodes scanned. An unknown barcode, or one of another order, answers 400 on `parcels` with the reason `unknownBarcode`. */
            parcels: string[];
            position?: components["schemas"]["MissionPosition"];
            /**
             * @description discriminator enum property added by openapi-typescript
             * @enum {string}
             */
            type: "pickedUp";
        };
        /** @description R502 for a pickup, regles.md "Collecte ratée" ("avec une photo"). Pickup mission, `arrived`. The order becomes `pickup_failed` and the pickup mission is `finished`; staff reschedule (26a) or cancel. */
        MissionEventPickupFailed: {
            client_sent_at?: components["schemas"]["UtcTimestamp"];
            event_id: components["schemas"]["ResourceId"];
            occurred_at: components["schemas"]["UtcTimestamp"];
            photo_id: components["schemas"]["PhotoId"];
            position?: components["schemas"]["MissionPosition"];
            reason_code: components["schemas"]["FailureReasonCode"];
            /** @description Free text. Required, not blank, when `reason_code` is `other` ("commentaire obligatoire"): 400 on `reason_note` with the reason `required`. Its maximum length is a server setting (unsourced). */
            reason_note?: string;
            /**
             * @description discriminator enum property added by openapi-typescript
             * @enum {string}
             */
            type: "pickupFailed";
        };
        /** @description The envelope of every driver event (cahier, "Driver event"; R402): the phone makes `event_id` and `occurred_at` at the time of the action and reuses `event_id` on a retry. One variant per `type`; all of them also take `client_sent_at` (when the phone sent this request, by its clock; the server compares it with its reception time, and a gap over the skew makes the phone's clock untrusted for the time checks of R402) and the optional `position`. */
        MissionEventRequest: components["schemas"]["MissionEventArrived"] | components["schemas"]["MissionEventPickedUp"] | components["schemas"]["MissionEventPickupFailed"] | components["schemas"]["MissionEventDeliveryFailed"];
        /**
         * @description The step a mission covers (`missions.kind`, regles.md). `pickup` goes to the sender, `delivery` to the recipient. A `delivery` mission is made after `pickedUp`: the pickup driver gets it by default, and it goes out as a new dispatch offer instead when R304 applies on a cash leg or the parcel goes through the depot (Helmi, 14 Dec).
         * @enum {string}
         */
        MissionKind: "pickup" | "delivery";
        MissionList: {
            items: components["schemas"]["Mission"][];
            /** @description Pass it as `cursor` for the next page. Null on the last page. */
            next_cursor: string | null;
            /** @description The server's clock when it answered. The phone's clock can be wrong: it keeps the offset to this value and reads the countdown against `expires_at` (when it is set) with it. */
            server_time: components["schemas"]["UtcTimestamp"];
        };
        /** @description One parcel of the mission, for the scan (LIV-05) and for the offline code check (R402). */
        MissionParcel: {
            /** @description LIV-07, R401. The request for an agent's validation of this parcel on this mission; null when the driver asked for none. */
            agent_validation: components["schemas"]["AgentValidation"] | null;
            /** @description The parcel's code-barre (BO-08, one per parcel); what `pickedUp` carries. */
            barcode: string;
            /** @description R402, the design of 15 Dec (the cahier gives no fingerprint design). Null when the parcel has no attempt left (R401), and null unless this is a `delivery` mission, owned by the signed-in driver, in `accepted` or `arrived`: never in an offer, never in a WebSocket payload, never in a log. Null for a pickup mission. */
            offline_check: components["schemas"]["OfflineCheck"] | null;
            /** @description LIV-06, LIV-07. What this delivery mission already did with the parcel, as the server knows it: `delivered` (its proof was accepted) or `failed` (a failed delivery was recorded). Null while the parcel is still to hand over, and always on a pickup mission. A phone that lost its memory reads it here instead of offering the parcel again. */
            outcome: ("delivered" | "failed") | null;
            parcel_id: components["schemas"]["ResourceId"];
        };
        /** @description What the driver carries on this mission, in total. */
        MissionParcels: {
            count: number;
            /** @description P1c: the parcels one by one (barcode and offline check). Not in `required` only so that the API can adopt it in a later slice (additive); once it does, it is always present on an `accepted` or `arrived` mission and absent while the mission is `proposed` (an offer shows the totals only). */
            items?: components["schemas"]["MissionParcel"][];
            /** @description The order's parcel size; the mission takes the order's, not one per parcel. */
            size: components["schemas"]["ParcelTypeCode"];
            /** @description The declared weight (`weight_declared_g` of the parcels), in grams. */
            weight_grams: number;
        };
        MissionPhotoCreated: {
            photo_id: components["schemas"]["ResourceId"];
        };
        /** @description A `multipart/form-data` body with one file part named `file`. */
        MissionPhotoInput: {
            /**
             * Format: binary
             * @description One jpeg or png, 5 MB at most (GOFAST answers, "Pièces jointes").
             */
            file: string;
        };
        /** @description The answer 200 of `POST /v1/missions/{id}/photos` for a queued photo that arrives after the mission can no longer take it (cancel, `finished`, or, for a pickup mission only, a reassignment, regles.md line 31; a delivery mission is never reassigned in L1): nothing is stored, the phone drops the photo and its queue drains. */
        MissionPhotoNotStored: {
            /** @constant */
            reason: "missionEnded";
            /** @constant */
            stored: false;
        };
        /** @description The driver's position when the phone has one (regles.md: "pour un livreur, sa position"). Optional, but required for a `photo` proof. For a delivery proof it is what R403 compares with the address. */
        MissionPosition: {
            /** @description The phone's estimate of the error, in metres. */
            accuracy_m: number;
            lat: number;
            lng: number;
        };
        /** @description The answer of a refusal, the mission id and its new status only, with no place and no parcel. */
        MissionRefused: {
            id: components["schemas"]["ResourceId"];
            /** @constant */
            status: "refused";
        };
        /** @description LIV-03, the motivated refusal. */
        MissionRefuseRequest: {
            /** @description Free text, required. Its minimum and maximum length are server settings (G-33, unsourced, setting): the contract only refuses an empty one. A text that breaks the settings answers 400 VALIDATION_FAILED on `reason`. */
            reason: string;
        };
        /** @description BO-15. The place of a mission in the round of the driver. */
        MissionRound: {
            name: components["schemas"]["RoundName"];
            /** @description From 1, in the order the dispatcher set; the stops `gone` are not counted. */
            position: number;
            round_id: components["schemas"]["ResourceId"];
            /** @description The planned start of the round. The app puts the rounds in the order of their starts. */
            start_at: components["schemas"]["UtcTimestamp"];
            stop_count: number;
        };
        /**
         * @description The thread of a mission (docs/spec/regles.md line 57, the domain's `MissionStatus`, same values as the `missions.status` column): proposed, accepted, refused, expired, driver arrived, finished.
         * @enum {string}
         */
        MissionStatus: "proposed" | "accepted" | "refused" | "expired" | "arrived" | "finished";
        /** @description One end of a mission: the sender's address (`Mission.pickup`) or the recipient's (`Mission.delivery`). It carries no phone number. */
        MissionStop: {
            /** @description WGS84. Null when the address has no pin (R201). The only thing a navigation link carries. */
            latitude: number | null;
            /** @description WGS84. Null when the address has no pin (R201). */
            longitude: number | null;
            /** @description Who to ask for at this stop. On the `delivery` leg it is null while the mission is `proposed` and sent only from `accepted` on (AL05 shows no recipient name in an offer). */
            name: string | null;
            /** @description The landmark of the address (free text, which can hold a phone number); on the `delivery` leg the recipient can correct it through the link (SUI-03). The order's delivery instructions are not part of it. Null while the mission is `proposed`, on both legs, like `name` on the `delivery` leg; sent from `accepted` on. Null when there is none. */
            note: string | null;
            /** @description SUI-03 (D2). The position the recipient shared through the link, on the `delivery` leg only, sent from `accepted` on like `name`; null on the `pickup` leg, while `proposed`, once the mission is finished, once the order has ended, and when the recipient shared none. It does not replace `latitude` and `longitude` (the address pin, which R403 compares with the proof). No staff route sends it, and the stored value is erased when the link stops working (R406). Optional in this version of the contract; the API sends it from SUI-03 on. */
            recipient_position?: components["schemas"]["RecipientPosition"] | null;
            street: string;
            /** @description The time window of this stop (the pickup slot, R503). Null when there is none. */
            window: components["schemas"]["TimeWindow"] | null;
            zone_id: components["schemas"]["ResourceId"];
            /** @description The délégation, in French, as `QuoteZone.zone_name`. */
            zone_name: string;
        };
        /**
         * @description An amount in millimes (48500 = 48,500 TND). Never a float.
         * @example 48500
         */
        Money: number;
        /** @description The body of a NOT_FOUND answer. The code is fixed by the status. */
        NotFoundBody: {
            error: components["schemas"]["ErrorInfo"] & {
                /** @constant */
                code?: "NOT_FOUND";
            };
        };
        NotificationPrefs: {
            email: boolean;
            offers: boolean;
            sms: boolean;
        };
        /**
         * @description What the phone gets to check the recipient's code without a network (R402). The fingerprint is truncated on purpose: a 4-digit code has 10 000 values, so no slow hash protects a full one; 8 bits leave about 39 codes in the same bucket, so whoever extracts it learns a bucket, not the code. The server's full check on reconnect is what catches a forger. The salt is fixed per code, never per mission (two salts would let a driver intersect two buckets). Derivation, the same on the phone and on the API: PBKDF2-HMAC-SHA256 with the password the 4-digit code as ASCII bytes, the salt the 16 random bytes of `salt` followed by the 16 bytes of `parcel_id` (the UUID without dashes, big-endian, as 16 bytes), `iterations` rounds, a derived key of 32 bytes (there is no `info` input in PBKDF2); the fingerprint is the first byte, as two lowercase hexadecimal characters. Test vector: code `4821`, salt bytes `00 01 02 ... 0f` (`AAECAwQFBgcICQoLDA0ODw`), parcel_id `0c8d6f2a-9b3e-4d71-8f5a-1e2b3c4d5e6f`, 100 000 iterations: derived key `b6c0da8d254d64e9524d0e82b64029110928469c7fc6eaaf7de97089478140ed`, fingerprint `b6`. The phone wipes all of it when the server answers a verified proof or `deliveryFailed`, when the mission ends, at sign-out, and at `valid_until`. Values the cahier does not give are server settings, PROVISIONAL and [À FIXER] with GOFAST: `iterations` (provisional 100 000, not yet timed on a cheap phone), the validity (provisional 12 h, the session length), the bits (provisional 8, named by `alg`) and the attempt limit of R401 (no value: GOFAST decides).
         * @example {
         *       "alg": "pbkdf2-sha256-t8",
         *       "salt": "AAECAwQFBgcICQoLDA0ODw",
         *       "iterations": 100000,
         *       "fingerprint": "b6",
         *       "max_attempts": 2,
         *       "valid_until": "2026-12-15T21:00:00Z"
         *     }
         */
        OfflineCheck: {
            /**
             * @description PBKDF2-HMAC-SHA256, password = the code as ASCII, salt = `salt` bytes then the 16 bytes of `parcel_id`, dkLen 32, the first byte kept (`t8`, 8 bits), computed by WebCrypto on Android and in the iPhone PWA. Full derivation and a test vector on `OfflineCheck`.
             * @constant
             */
            alg: "pbkdf2-sha256-t8";
            /** @description The first 8 bits of the result as two lowercase hexadecimal characters. */
            fingerprint: string;
            /** @description The PBKDF2 iteration count stored with this fingerprint, the one used to make it. Not the current setting: the setting may change later, this count stays with the code. A server setting at the time of making (PROVISIONAL, [À FIXER]). */
            iterations: number;
            /** @description The attempts left to the phone: the R401 limit minus the wrong codes already counted by the server at the time of sending (one shared budget). At least 1: when no attempt is left, `offline_check` is null and the code is checked online (agent after the limit). It is the phone's guide only: the server compares with its own count at reception (`POST /v1/parcels/{id}/proofs`), not with this value. The R401 limit is a server setting with no value yet ([À FIXER], GOFAST decides). */
            max_attempts: number;
            /** @description 16 random bytes, base64url without padding (the encoding is the contract's choice, the cahier gives none). */
            salt: string;
            /** @description After it the phone wipes the check and the code can only be verified online. A server setting (PROVISIONAL, [À FIXER]). */
            valid_until: components["schemas"]["UtcTimestamp"];
        };
        /** @description An order as the list, the create and the confirm return it. */
        Order: components["schemas"]["OrderFields"];
        /** @description What cancelling would do right now, so the screen shows what the server will do. Every reader of the order sees the same option: its owner, and the staff roles that read orders (they see `withFee` too). The amount before a cancel is the setting `cancel_fee_millimes`, read when the order is read (PROVISIONAL 5000, answer D7). A cancel sends it back as `accepted_fee_millimes`; if the setting changed in between, the cancel is refused with nothing written (RV-05, #152). */
        OrderCancelOption: {
            /** @description The fee of a `withFee` cancel. Null for every other option. */
            fee_millimes: components["schemas"]["Money"] | null;
            option: components["schemas"]["CancelOptionCode"];
            /** @description BOR5 (R505, T43). The travel fees of the failed pickups of this order that the customer still pays after a cancel made now: those staff charged and, except with `withFee`, those still `pending` (staff may charge them, see `POST /v1/failed-pickups/{id}/fee`). A cancel with the cancellation fee ends the pending ones, so `withFee` counts the charged ones only. A waived one counts 0. 0 when there is none. Staff who cancel a `pickup_failed` order with `none` waive the pending ones. Each amount is the one in the price settings when the order was created. Shown only: it is never part of `accepted_fee_millimes`. Optional until the API sends it; a reader takes a missing one as unknown. */
            travel_fees_millimes?: components["schemas"]["Money"];
        };
        OrderCancelRecord: {
            at: components["schemas"]["UtcTimestamp"];
            fee: components["schemas"]["CancelFee"];
            /** @description The amount charged, as stored when the order was canceled. Set exactly when `fee` is `applies`, otherwise null. */
            fee_millimes: components["schemas"]["Money"] | null;
        };
        /** @description What "Valider la commande" sends. The server recomputes everything from the quote and the settings (RV-05): `accepted_total_millimes` must equal the total the customer saw, or the answer is QUOTE_EXPIRED (410) or RULE_REFUSED `quoteChanged`. */
        OrderCreate: {
            accepted_total_millimes: components["schemas"]["Money"];
            /** @description BO-04. Staff only (Agent, Opérations, Admin): the customer account the order is placed for, found with `findCustomer`. Required when the caller is staff; a customer or merchant who sends it gets 400 VALIDATION_FAILED `staffOnly` on this field (so does any non-staff caller, a guest included). The order belongs to that account, its `channel` is `phone` and the staff member is the `actor` of its events. An unknown id, a closed, staff or driver account answers one 404 NOT_FOUND. */
            customer_id?: components["schemas"]["ResourceId"];
            /**
             * @description R607. True only when the sender accepts the freight-due terms (payment `cashDelivery`).
             * @default false
             */
            freight_payer_accepted: boolean;
            parcel: {
                /** @description Cash on delivery (PRO-04, LIV-08), merchant orders only: the amount the driver collects from the recipient for each parcel, one per parcel in the order of `parcels` (0 = no COD on that parcel; omitted = no COD at all). Not part of the quote and adds no price. Frozen once the order exists. A length other than the number of parcels is 400 VALIDATION_FAILED `length`; see createOrder for the 422 refusals. */
                cod_millimes?: components["schemas"]["Money"][];
                content: string;
                declared_value_millimes?: components["schemas"]["Money"] | null;
                /** @default false */
                fragile: boolean;
                /**
                 * @description GOFAST packaging, as in the quote.
                 * @default false
                 */
                packaging: boolean;
                /** @description Must be the `parcels` of the quote (same number, same weights). The maximum number comes from the settings (provisional 10); more gives RULE_REFUSED `tooManyParcels`. */
                parcels: components["schemas"]["QuoteParcels"];
                type: components["schemas"]["ParcelTypeCode"];
            };
            payment_mode: components["schemas"]["PaymentMode"];
            /** @description Proof that the sender's phone was verified for the purpose `order` (R102). Needed only while that phone is not verified on the account; without it the answer is 422 RULE_REFUSED with the field `phone_check_id` and the reason `phoneRequired`. Used once. */
            phone_check_id?: components["schemas"]["PhoneCheckId"] | null;
            quote_id: components["schemas"]["ResourceId"];
            recipient: components["schemas"]["OrderRecipientInput"];
            sender: components["schemas"]["OrderSenderInput"];
            service: {
                code: components["schemas"]["ServiceCode"];
                /** @description Delivery window of a scheduled order (no price yet, [PRIX]). */
                slot?: components["schemas"]["TimeWindow"] | null;
            };
            /** @constant */
            terms_accepted: true;
        };
        /** @description One order as `GET /v1/orders/{id}` returns it: the `Order` plus its own history (120b). The list keeps `Order`, so it stays light. */
        OrderDetail: components["schemas"]["OrderFields"] & {
            /** @description The order's own events, oldest first (order of `occurred_at`, then of writing). Only the status and the time: never where. `actor` (who) is for staff only. */
            events: {
                /** @description Null for a customer; for staff, who made the change. The API always sends it; it stays out of `required` so that older answers remain valid. */
                actor?: components["schemas"]["OrderEventActor"] | null;
                at: components["schemas"]["UtcTimestamp"];
                status: components["schemas"]["OrderStatus"];
            }[];
        };
        /** @description BO-04, `editOrder`. Every group and field is optional except `accepted_total_millimes`: what is not sent keeps its stored value. An address replaces the stored one whole (text, landmark, pin, zone). */
        OrderEdit: {
            /** @description Null asks for the new price only (nothing written). The total of that answer, sent back, writes the change. */
            accepted_total_millimes: components["schemas"]["Money"] | null;
            parcel?: {
                content?: string;
                declared_value_millimes?: components["schemas"]["Money"] | null;
                fragile?: boolean;
                packaging?: boolean;
                /** @description The weight of each parcel, in the stored order of the parcels. The number of parcels cannot change. */
                parcels?: components["schemas"]["QuoteParcels"];
                type?: components["schemas"]["ParcelTypeCode"];
            };
            recipient?: {
                address?: components["schemas"]["AddressInput"];
                instructions?: string;
                name?: string;
                phone?: components["schemas"]["PhoneE164"];
                sms_locale?: components["schemas"]["Locale"];
            };
            sender?: {
                address?: components["schemas"]["AddressInput"];
                name?: string;
                slot?: components["schemas"]["TimeWindow"];
            };
            service?: {
                code?: components["schemas"]["ServiceCode"];
                /** @description Delivery window of a scheduled order; null when the new service is not `scheduled`. */
                slot?: components["schemas"]["TimeWindow"] | null;
            };
        };
        /** @description The answer of `editOrder`. */
        OrderEditResult: {
            /** @description As on the order, after the change (R201). */
            address_unconfirmed: boolean;
            /** @description True when the change is written, or when a body with a total changes nothing; false when `accepted_total_millimes` is null (the price only). */
            applied: boolean;
            /** @description The fields whose value differs from the stored one, as dotted names of the body (`recipient.phone`, `parcel.parcels`), sorted. Empty when nothing changes. */
            changed: string[];
            /** @description Every line of the new price (R204). */
            lines: components["schemas"]["PriceLine"][];
            /** @description The total before the change. */
            previous_total_millimes: components["schemas"]["Money"];
            /** @description R207 (ADM4). Name, amount and ceiling of each surcharge in the `surcharge` line after the change, shown before the change is confirmed. Optional until the API sends it (ADM4 code); a reader takes a missing one as empty. */
            surcharges?: components["schemas"]["AppliedSurcharges"];
            /** @description The total after the change (equal to the previous one when the price does not move). */
            total_millimes: components["schemas"]["Money"];
        };
        /** @description Who made a change, for staff (A03 history, "13 h 40, Mehdi"). */
        OrderEventActor: {
            /**
             * @description `customer` covers an individual, a merchant account and its team member.
             * @enum {string}
             */
            kind: "system" | "customer" | "staff" | "driver";
            /** @description Null for `system`, and null once the account is closed (R105, RV-18). */
            name: string | null;
        };
        /** @description The fields of an order, shared by `Order` and `OrderDetail` (no extra field is allowed by either). */
        OrderFields: {
            /** @description True when an address of the quote had no pin (R201). The order stays `received` until an agent checks it, and is never confirmed automatically. */
            address_unconfirmed: boolean;
            /** @description The délégation of the delivery address, copied from the quote. */
            arrival: components["schemas"]["QuoteZone"];
            cancel: components["schemas"]["OrderCancelRecord"] | null;
            cancel_option: components["schemas"]["OrderCancelOption"];
            /** @description The COD of the parcels that are not `canceled` (PRO-04): the sum of their `cod_millimes`, the amount to collect from the recipient for the goods, on top of the freight when it is due at delivery. A delivered parcel still counts. 0 when the order has no COD, and 0 once the order is canceled (each parcel keeps its own `cod_millimes`). Never part of `total_millimes` or of GOFAST's revenue (R708). */
            cod_total_millimes: components["schemas"]["Money"];
            created_at: components["schemas"]["UtcTimestamp"];
            /** @description The délégation of the pickup address, copied from the quote. */
            departure: components["schemas"]["QuoteZone"];
            /** @description The promised time (SUI-01, GH-272), the same definition as `eta_at` of the dashboard's at-risk orders (Helmi, 15 Dec, dashboard card A; PROVISIONAL, GOFAST has not fixed it): Express = first `picked_up` status event of the order + 12 h (reponses-gofast.md:27), Standard = the next Tunis midnight after that event, Programmée = `delivery_slot_end`. Null for Express and Standard before pickup, and when there is no slot end. The 12 h and the number of days are settings (`promise_express_hours`, `promise_standard_days`, ADM3), taken at the pickup. Computed in every state, final ones included (a delivered or canceled order keeps its promise; `late` ignores final orders). Derived, not stored. */
            eta_at: components["schemas"]["UtcTimestamp"] | null;
            /** @description The sender declared the parcels fragile. */
            fragile: boolean;
            freight_payer: components["schemas"]["FreightPayer"];
            id: components["schemas"]["ResourceId"];
            lines: components["schemas"]["PriceLine"][];
            /** @description True whenever a counted parcel is lost. */
            loss_reported: boolean;
            parcels: components["schemas"]["OrderParcel"][];
            payment_mode: components["schemas"]["PaymentMode"];
            /** @description The pickup window the sender chose (`sender.slot` of the creation), returned unchanged. Every order the API creates has one (0011 `orders_pickup_slot`). */
            pickup_slot: components["schemas"]["TimeWindow"];
            /** @description CMD-10. The promo code of the order; null when none. Optional until the API sends it (provisional, XA2). */
            promo_code?: components["schemas"]["PromoCodeText"] | null;
            recipient: components["schemas"]["OrderParty"];
            sender: components["schemas"]["OrderParty"];
            service: components["schemas"]["ServiceCode"];
            /** @description BO-03. Null for a customer or merchant; for staff, the channel, the driver and the active mission. Detail only (`getOrder`), not in list items. Sent by the API from P2 (#221); until then it is absent, so it is not in `required` yet. */
            staff?: components["schemas"]["OrderStaff"] | null;
            status: components["schemas"]["OrderStatus"];
            total_millimes: components["schemas"]["Money"];
            tracking_number: components["schemas"]["TrackingNumber"];
            /** @description R208 (RA9). The new price of a merchant's order after a parcel was weighed above the tolerance: waiting, refused or accepted. Null for a private customer (who is only told, R208), when no price was asked, when the weight was corrected since, and when a price nobody accepted no longer matters (the heavy parcels went back, or the order is over). Only the customer and staff read it. The API always sends it; it stays out of `required` so that older answers remain valid. */
            weight_price?: components["schemas"]["WeightPrice"] | null;
        };
        OrderImport: {
            /** @description RA13 (R504, R505). The fees that may be added later to EACH order of the file, never part of `total_millimes`. P03 shows them before the merchant confirms; every order created by this import keeps these amounts, whatever the settings become. Null only on a report written before the import announced them. */
            announced_fees: components["schemas"]["AnnouncedFees"] | null;
            created_at: components["schemas"]["UtcTimestamp"];
            dry_run: boolean;
            /** @description The name of the uploaded file, as sent (shown on P03); at most 255 characters kept. */
            file_name: string;
            id: components["schemas"]["ResourceId"];
            /** @description Data lines read (empty lines not counted). */
            line_count: number;
            /** @description Every data line, in the order of the file. */
            lines: components["schemas"]["OrderImportLine"][];
            refused_count: number;
            /** @description R207 (ADM4). The surcharges in the price of every line that passes: `millimes` is what each adds to ONE order, not to the file. P03 shows them before the merchant confirms. Optional until the API sends it (ADM4 code); a reader takes a missing one as empty. */
            surcharges?: components["schemas"]["AppliedSurcharges"];
            /** @description The sum of `price_millimes` of the lines that pass (the estimated total of P03 in a dry run). Grid prices, on the tax basis of the */
            total_millimes: components["schemas"]["Money"];
            /** @description Lines `valid` (dry run) or `created`. */
            valid_count: number;
        };
        /** @description The import (PRO-02), as `multipart/form-data`: one file part named `file` and text fields, each sent once. The fields are shared by every line of the file (screen P02: "Tous les colis partent de ..."). PROVISIONAL (MER5): the cahier names the import, not its fields. */
        OrderImportInput: {
            /** @description Optional, for the real send (RV-05, R504): the `retry_fee_millimes` of `announced_fees` the merchant saw in the dry run, sent as `accepted_total_millimes`. When it is another amount now, the answer is 422 RULE_REFUSED `quoteChanged` on this field and nothing is created. Ignored in a dry run. */
            accepted_retry_fee_millimes?: components["schemas"]["Money"];
            /** @description Optional, for the real send (RV-05, R504): the `return_fee_millimes` of `announced_fees` the merchant saw in the dry run, sent as `accepted_total_millimes`. When it is another amount now, the answer is 422 RULE_REFUSED `quoteChanged` on this field and nothing is created. Ignored in a dry run. */
            accepted_return_fee_millimes?: components["schemas"]["Money"];
            /** @description Optional, for the real send (RV-05, R205): the `total_millimes` the merchant saw in the dry run, in millimes, sent as decimal digits (a multipart text field; the server reads digits only as an integer, anything else is 400 `type`). When the lines that pass would cost another total (the grid or the file changed), the answer is 422 RULE_REFUSED `quoteChanged` on this field and nothing is created. Ignored in a dry run. */
            accepted_total_millimes?: components["schemas"]["Money"];
            /** @description Optional, for the real send (RV-05, R505): the `travel_fee_millimes` of `announced_fees` the merchant saw in the dry run, sent as `accepted_total_millimes`. When it is another amount now, the answer is 422 RULE_REFUSED `quoteChanged` on this field and nothing is created. Ignored in a dry run. */
            accepted_travel_fee_millimes?: components["schemas"]["Money"];
            /**
             * @description "true" checks and prices every line and creates nothing (screen P03).
             * @default false
             * @enum {string}
             */
            dry_run: "true" | "false";
            /**
             * Format: binary
             * @description One CSV (UTF-8, comma or semicolon, first line = the header) or Excel .xlsx file (first sheet, first line = the header), told apart by its first bytes, not by its name. At most 10 MB and 1 000 data lines (GOFAST answers, "Import"). The columns, by header name (case, accents, spaces and dashes do not count; French or English names): `nom` or `name` (recipient), `telephone` or `phone` (8 digits or +216 and 8 digits), `adresse` or `address`, `ville` or `city` (the name of an active délégation), `contenu` or `content`, `poids_kg` or `weight_kg` (a decimal number of kilograms, dot or comma, at most 3 decimals) are required; `cod_tnd` (cash on delivery in dinars, dot or comma, at most 3 decimals, converted to integer millimes, empty or 0 = none; more decimals answer `notNumber`), `repere` or `landmark` and `instructions` are optional. Other columns are ignored. One parcel per line.
             */
            file: string;
            parcel_type: components["schemas"]["ParcelTypeCode"];
            /**
             * @description `account` needs an approved contract (R104). `cashDelivery` is not offered by the import: it needs the R607 acceptance for each order (provisional).
             * @enum {string}
             */
            payment_mode: "account" | "cashPickup";
            /** @description The pickup address of every parcel (the merchant's pickup point; pickup points are MER6). */
            pickup_address: string;
            pickup_end_at: components["schemas"]["UtcTimestamp"];
            /** @default  */
            pickup_landmark: string;
            pickup_start_at: components["schemas"]["UtcTimestamp"];
            /** @description The délégation of the pickup, from the catalog's `zones`. */
            pickup_zone_id: components["schemas"]["ResourceId"];
            /**
             * @description The service of every order. `scheduled` needs a slot per order and is not offered by the import (provisional).
             * @enum {string}
             */
            service: "express" | "standard";
        };
        OrderImportLine: {
            /** @description The `ville` cell as written (trimmed); null when empty. */
            city: string | null;
            /** @description Empty unless `refused`. Each error names the column by its English name (`name`, `phone`, `address`, `city`, `content`, `weight_kg`, `cod_tnd`, `landmark`, `instructions`) or `order` when the refusal is about the whole order. Reasons: `required` (empty cell), `invalid` (not a Tunisian phone, a NUL character), `tooLong` (more than 300 characters), `notNumber`, `tooHeavy` (above the maximum weight of the settings), `outOfZone` (no active délégation of that name), and any 422 reason of `createOrder` for the order of the line, and of `createQuote` for its price (for example `codAboveCeiling` on `cod_tnd`, `priceUnavailable` on `order` when the grid has no price for that service and délégation). */
            errors: components["schemas"]["FieldError"][];
            /** @description The line number in the file, the header being line 1, so the merchant finds the line in the spreadsheet. */
            line: number;
            order_id: components["schemas"]["ResourceId"] | null;
            /** @description The price of the order (`valid` or `created`); null for a refused line. */
            price_millimes: components["schemas"]["Money"] | null;
            /** @description The `nom` cell as written (trimmed), to tell the lines apart on screen; null when empty. */
            recipient_name: string | null;
            status: components["schemas"]["OrderImportLineStatus"];
            tracking_number: components["schemas"]["TrackingNumber"] | null;
        };
        /**
         * @description `valid`: checked and priced in a dry run, nothing created. `created`: the order exists. `refused`: the line has at least one error and nothing was created for it.
         * @enum {string}
         */
        OrderImportLineStatus: "valid" | "created" | "refused";
        OrderList: {
            items: components["schemas"]["Order"][];
            /** @description Pass it as `cursor` for the next page. Null on the last page. */
            next_cursor: string | null;
        };
        OrderParcel: {
            attempts: number;
            barcode: string;
            /** @description The cash on delivery of this parcel (PRO-04), set at order time and never changed. 0 when the parcel has none. */
            cod_millimes: components["schemas"]["Money"];
            id: components["schemas"]["ResourceId"];
            index: number;
            /** @description When the latest proof of this parcel was captured, a stored refused one included (R402). Null until a proof exists. Never the proof itself (no file, no position, no validator). The sender reads the accepted proof with `getOrderProofs`. */
            proof_at: components["schemas"]["UtcTimestamp"] | null;
            /** @description The proof the delivery of this parcel needs. */
            proof_level: components["schemas"]["ProofLevel"];
            status: components["schemas"]["ParcelStatus"];
            type: components["schemas"]["ParcelTypeCode"];
            weight_declared_g: number;
            /** @description The weight staff measured, in grams. Null until it is measured. */
            weight_measured_g: number | null;
        };
        OrderParty: {
            /** @description Null once the account is closed (R105). */
            address: string | null;
            city: string | null;
            /** @description Null once the account is closed (R105). */
            name: string | null;
            /** @description Null once the account is closed (R105). */
            phone: components["schemas"]["PhoneE164"] | null;
        };
        /** @description The accepted proof of one parcel (R401). Either the recipient's code was checked, or there are images (LIV-07); neither means that the images were erased (D9). */
        OrderProof: {
            /** @description When the driver took the proof, which can be before the server received it (R402). */
            captured_at: components["schemas"]["UtcTimestamp"];
            /** @description True when the recipient gave the right code. The code itself is never shown. */
            code_verified: boolean;
            /** @description The photo, then the signature when there is one. Empty for a proof by code, and once the images are erased (D9). */
            images: components["schemas"]["OrderProofImage"][];
            /** @description The `id` of the parcel in the order (`OrderParcel.id`). */
            parcel_id: components["schemas"]["ResourceId"];
        };
        OrderProofImage: {
            /** @description The id to read the bytes with `getProofImage`. */
            id: components["schemas"]["ResourceId"];
            /** @enum {string} */
            kind: "photo" | "signature";
        };
        /** @description SUI-05, `getOrderProofs`. One item per parcel handed over, in parcel order. */
        OrderProofs: {
            items: components["schemas"]["OrderProof"][];
        };
        /** @description ESP-07. Whether the customer can rate the delivery of the order, and what they gave. */
        OrderRating: {
            /** @description The first name of the driver of the last hand-over (mockup AC15). Null unless `state` is `open`, and when the driver's account is closed. */
            driver_first_name: string | null;
            /** @description The end of the delay, null unless `state` is `open`. */
            open_until: components["schemas"]["UtcTimestamp"] | null;
            /** @description Null unless `state` is `rated`. */
            rated_by: components["schemas"]["RatingAuthor"] | null;
            /** @description What the customer gave. Null when nobody rated, or when the recipient did. */
            rating: components["schemas"]["OrderRatingGiven"] | null;
            /**
             * @description `notDelivered`: the order has not ended with a parcel handed over. `open`: it can be rated until `open_until`. `rated`: it has its one rating. `closed`: nobody rated it in time.
             * @enum {string}
             */
            state: "notDelivered" | "open" | "rated" | "closed";
        };
        OrderRatingGiven: {
            /** @description "" when none. */
            comment: string;
            rated_at: components["schemas"]["UtcTimestamp"];
            stars: components["schemas"]["RatingStars"];
            tags: components["schemas"]["RatingTags"];
        };
        OrderRatingInput: {
            /** @description Optional free text, trimmed. Left out, it is "" (the maximum is PROVISIONAL). */
            comment?: string;
            stars: components["schemas"]["RatingStars"];
            tags?: components["schemas"]["RatingTags"];
        };
        OrderRecipientInput: {
            address: components["schemas"]["AddressInput"];
            /** @default  */
            instructions: string;
            name: string;
            phone: components["schemas"]["PhoneE164"];
            /**
             * @description Keep this recipient in the address book once the order exists (CMD-02).
             * @default false
             */
            save: boolean;
            /** @description With `save`: whether the saved recipient keeps the pin of `address`; omitted, it does. False when the text changed after the pin was placed: used later, nothing would say to check it (R209). The order keeps its pin either way. */
            save_pin?: boolean;
            /** @description R903. The language of the SMS sent to the recipient. */
            sms_locale?: components["schemas"]["Locale"];
        };
        /** @description B2, DR10. `from` is the state of the order the staff member saw (RV-25): only `pickup_failed` can be rescheduled. `slot` is the new pickup window, two UTC instants. `reason` is the staff member's optional reason (R3), stored as the note of the event and never shown to the customer or the recipient (R405). */
        OrderReschedule: {
            /** @enum {string} */
            from: "pickup_failed";
            reason?: components["schemas"]["StaffReason"];
            slot: components["schemas"]["TimeWindow"];
        };
        OrderRescheduled: {
            /** Format: uuid */
            id: string;
            pickup_slot: components["schemas"]["TimeWindow"];
            /** @enum {string} */
            status: "confirmed";
        };
        /** @description The comparison of periods (BO-01). The screen computes the change (+12 %) and shows none when `previous` is 0. */
        OrdersCreated: {
            /** @description Orders whose `orders.created_at` is in the period. */
            current: components["schemas"]["DashboardCount"];
            /** @description Orders created in the previous span, counted on `orders.created_at`, as for `current` (the orders whose `created_at` is in the period). For `today`: the same weekday last week, from Tunis midnight to the same clock time as `generated_at`. For `7d` and `30d`: `[period_start - (generated_at - period_start), period_start)`, a span as long as the current one. */
            previous: components["schemas"]["DashboardCount"];
        };
        /** @description The pickup. `slot` is the window the driver comes in. */
        OrderSenderInput: {
            address: components["schemas"]["AddressInput"];
            name: string;
            phone: components["schemas"]["PhoneE164"];
            slot: components["schemas"]["TimeWindow"];
        };
        OrdersReport: {
            /** @description The 100 customers with the most orders, most first, then by name (no name last), then by id. With `other_customers` it sums to `total`. */
            by_customer: components["schemas"]["OrdersReportCustomer"][];
            /** @description Every offer, in the order of `ServiceCode`, zero included. Sums to `total`. */
            by_service: components["schemas"]["OrdersReportService"][];
            /** @description Every order state, in the order of `OrderStatus`, zero included. Sums to `total`. */
            by_status: components["schemas"]["OrdersReportStatus"][];
            /** @description The zones with at least one order, most pickups first, then most deliveries, then by French name (no zone last), then by id. */
            by_zone: components["schemas"]["OrdersReportZone"][];
            /**
             * Format: date
             * @description First day of the period (Africa/Tunis), included.
             */
            from: string;
            /** @description When the figures were read. A state is the state at this time. */
            generated_at: components["schemas"]["UtcTimestamp"];
            /** @description The customers after the first 100, together. Both are 0 when there are none. */
            other_customers: {
                customers: components["schemas"]["ReportCount"];
                orders: components["schemas"]["ReportCount"];
            };
            /**
             * Format: date
             * @description Last day of the period (Africa/Tunis), included.
             */
            to: string;
            /** @description Orders created in the period, canceled ones included. */
            total: components["schemas"]["ReportCount"];
        };
        OrdersReportCustomer: {
            /**
             * Format: uuid
             * @description The company for a merchant, else the account of the person. It tells two customers of the same name apart.
             */
            customer_id: string;
            /** @enum {string} */
            kind: "company" | "person";
            /** @description The legal name of the company or the name of the person. Null when there is none, as after the account is closed (R105). */
            name: string | null;
            orders: components["schemas"]["ReportCount"];
        };
        OrdersReportService: {
            orders: components["schemas"]["ReportCount"];
            service: components["schemas"]["ServiceCode"];
        };
        OrdersReportStatus: {
            orders: components["schemas"]["ReportCount"];
            status: components["schemas"]["OrderStatus"];
        };
        /** @description One zone with the orders picked up in it and the orders delivered to it. An order inside one zone counts in both columns, so each column sums to `total` and the two are never added together. */
        OrdersReportZone: {
            /** @description Orders whose delivery address is in the zone. */
            delivery_orders: components["schemas"]["ReportCount"];
            /** @description The name in French. */
            name: string | null;
            name_ar: string | null;
            name_en: string | null;
            /** @description Orders whose pickup address is in the zone. */
            pickup_orders: components["schemas"]["ReportCount"];
            /** @description Null for the orders with no zone recorded; the three names are then null too. */
            zone_id: string | null;
        };
        /** @description What only staff see on an order (BO-03). */
        OrderStaff: {
            /** @description The active mission. Null when there is none. */
            active_mission: components["schemas"]["OrderStaffMission"] | null;
            /**
             * @description How the order was placed (BO-04): `phone` for an order created by staff through `createOrder`, `web` otherwise. `api` is reserved and not produced in L1.
             * @enum {string}
             */
            channel: "web" | "phone" | "api";
            /** @description The driver of the active mission. Not null as soon as a mission is `proposed`. Null when there is no active mission. */
            driver: components["schemas"]["OrderStaffDriver"] | null;
            /** @description Why the system left the order to an agent instead of confirming it (R209, BO-05), as found at the creation of the order: `latePayment` (an overdue invoice or an unpaid return fee) and `repeatedRefusals` (recipients refused several of the customer's orders recently). Empty when there is none. No amount. Only for the roles that confirm an order (DR05: Agent, Opérations, Admin); always empty for the other staff roles. */
            hold_reasons: ("latePayment" | "repeatedRefusals")[];
        };
        /** @description The driver of the active mission, as staff see it. */
        OrderStaffDriver: {
            id: components["schemas"]["ResourceId"];
            name: string;
            phone: components["schemas"]["PhoneE164"];
        };
        /** @description The active mission of the order: `proposed`, `accepted` or `arrived` (the domain's `MISSION_ACTIVE`). Not `refused`, `expired` or `finished`. */
        OrderStaffMission: {
            id: components["schemas"]["ResourceId"];
            kind: components["schemas"]["MissionKind"];
            /**
             * @description Only the active states.
             * @enum {string}
             */
            status: "proposed" | "accepted" | "arrived";
        };
        /**
         * @description States of the order (docs/spec/regles.md, "États d'une commande").
         * @enum {string}
         */
        OrderStatus: "received" | "confirmed" | "assigned" | "pickup_failed" | "picked_up" | "in_transit" | "delivered" | "partially_delivered" | "returned" | "lost" | "canceled";
        /**
         * @description The state of one paper on the drivers list, from its `*_until` date and today in Africa/Tunis (R302: "avec assurance et visite à jour"). `missing`: no date set. `expired`: the date is before today. `ok`: the date is today or later. For the insurance and the inspection, `expired` and `missing` block assignment (R302); the licence never does.
         * @enum {string}
         */
        PaperState: "ok" | "expired" | "missing";
        ParcelDeliveryMission: {
            driver_name: string | null;
            mission_id: components["schemas"]["ResourceId"];
            /** @enum {string} */
            status: "proposed" | "accepted" | "arrived";
        };
        /** @description One parcel for staff (A08, BO-08), with everything that happened to it. */
        ParcelDetail: {
            /** @description LIV-07, R401. The request for an agent's validation on the latest delivery mission of the parcel; null when that mission has none. */
            agent_validation: components["schemas"]["StaffAgentValidation"] | null;
            /** @description The delivery attempts that failed so far (R501). */
            attempts: number;
            barcode: string;
            /** @description As on `ParcelQueueItem`. */
            claim_ref: string | null;
            /** @description As on `ParcelQueueItem`. */
            deadline_at: components["schemas"]["UtcTimestamp"] | null;
            /** @description The active delivery mission of the order (proposed, accepted or arrived); null when none. */
            delivery_mission: components["schemas"]["ParcelDeliveryMission"] | null;
            /** @description Null when the parcel never failed. */
            last_failure: components["schemas"]["ParcelFailure"] | null;
            /** @description The latest loss declaration of this parcel; null when none. Open while `validated_by` is null. */
            loss_declaration: components["schemas"]["LossDeclaration"] | null;
            /** @description Every change of state of the parcel, oldest first. */
            moves: components["schemas"]["ParcelMoveEvent"][];
            next_action: components["schemas"]["ParcelNextAction"];
            order_id: components["schemas"]["ResourceId"];
            order_status: components["schemas"]["OrderStatus"];
            parcel_count: number;
            parcel_id: components["schemas"]["ResourceId"];
            /** @description Parcel n of `parcel_count`. */
            position: number;
            recipient_name: string | null;
            /** @description As on `ParcelQueueItem`. */
            recipient_slot: components["schemas"]["RecipientSlotChoice"] | null;
            /** @description R504. The return fee the order announced, charged at the hand-back unless GOFAST is at fault (R606). */
            return_fee_millimes: components["schemas"]["Money"];
            sender_name: string | null;
            status: components["schemas"]["ParcelStatus"];
            tracking_number: components["schemas"]["TrackingNumber"];
            weight_declared_g: number;
            /** @description Null until staff measure it. */
            weight_measured_g: number | null;
            /** @description R208. True when the measured weight is above the declared weight plus the tolerance (500 g up to 5 kg, 10 % above). */
            weight_over_tolerance: boolean;
            /** @description R208 (RA9). The new price of the order, as `Order.weight_price`; null for a private customer. The API always sends it; it stays out of `required` so that older answers remain valid. */
            weight_price?: components["schemas"]["WeightPrice"] | null;
        };
        /** @description The latest failure of a parcel (R502). */
        ParcelFailure: {
            at: components["schemas"]["UtcTimestamp"];
            /** @description Read with `GET /v1/photos/{id}`. Null when there is none. */
            photo_id: components["schemas"]["ResourceId"] | null;
            reason_code: components["schemas"]["FailureReasonCode"];
            reason_note: string | null;
        };
        /** @description INV4, DR10. `from` is the state the agent saw (RV-25), `returning`. `reason` is free text, required when `fault` is `gofast` (what GOFAST did wrong), stored as the note of the event. */
        ParcelHandBack: {
            fault: components["schemas"]["ReturnFault"];
            from: components["schemas"]["ParcelStatus"];
            reason?: components["schemas"]["StaffReason"];
        };
        /** @description The driver who has the parcels of a delivery that waits. */
        ParcelHolder: {
            driver_id: components["schemas"]["ResourceId"];
            name: string;
        };
        /** @description A staff move on a parcel (DR10). `from` is the state of the parcel the agent saw (RV-25). There is no target field: the target is fixed by the route (a retry goes to `at_depot`, never to `in_transit`, R2). */
        ParcelMove: {
            from: components["schemas"]["ParcelStatus"];
        };
        ParcelMoveEvent: {
            /** @description The name of a staff member or a driver; null for a customer, a merchant, the system or a closed account. */
            actor_name: string | null;
            /** @description The role of the account that made the move; null for the system. */
            actor_role: string | null;
            at: components["schemas"]["UtcTimestamp"];
            /** @description Null for the creation of the parcel. */
            from: components["schemas"]["ParcelStatus"] | null;
            /** @description The reason the driver picked from the list, for a failed delivery (R502). */
            reason_code: string | null;
            reason_note: string | null;
            to: components["schemas"]["ParcelStatus"];
        };
        ParcelMoveResult: {
            /** @description How many delivery attempts failed so far (R501). */
            attempts: number;
            /** Format: uuid */
            id: string;
            /** Format: uuid */
            order_id: string;
            status: components["schemas"]["ParcelStatus"];
        };
        /**
         * @description What staff do next with the parcel. `validateLoss`: a loss is declared and Operations has not validated it (DR11); this one comes first. `awaitRecipient`: the delivery failed, a try is left and the recipient has not answered (R503). `newAttempt`: a try is left and the recipient picked a window, or the parcel is at the depot. `decideReturn`: no try is left, the return is proposed (R501, T18). `awaitMerchant` (R208, RA9): the parcel could leave, but the merchant has not accepted the price of the measured weight; once refused it is `decideReturn`. `handBack`: the parcel goes back to the sender. Null when staff have nothing to do on this screen.
         * @enum {string|null}
         */
        ParcelNextAction: "validateLoss" | "awaitRecipient" | "awaitMerchant" | "newAttempt" | "decideReturn" | "handBack" | null;
        /** @description LIV-06, LIV-07, R401, R402. The delivery proof of one parcel (`POST /v1/parcels/{id}/proofs`): the recipient's code (checked online or offline), one photo with a position, or a signature image with a photo (`DeliveryProof`). The parcel is the path's. Which kind a parcel takes depends on its `proof_level` (see the route); the code is accepted at every level. Fields follow the `proofs` table of regles.md: the verdict is `code_verified`, the time `captured_at` (here `occurred_at`) and the place `location` (here `position`). */
        ParcelProofRequest: {
            client_sent_at: components["schemas"]["UtcTimestamp"];
            event_id: components["schemas"]["ResourceId"];
            /** @description The time of the capture (`proofs.captured_at`), made by the phone when the code was entered, or when the photo or the signature was taken; with an agent's validation it is the time of the hand-over, after the validation. */
            occurred_at: components["schemas"]["UtcTimestamp"];
            position?: components["schemas"]["MissionPosition"];
            proof: components["schemas"]["DeliveryProof"];
        };
        /** @description The parcels in every tab, sent with `queue` only. */
        ParcelQueueCounts: {
            agent_validation: number;
            at_depot: number;
            lost_damaged: number;
            price_answer: number;
            returning: number;
            undelivered: number;
        };
        /** @description A parcel of the queue of the incidents screen (26c-5, BO-08, BO-09). */
        ParcelQueueItem: {
            /** @description The delivery attempts that failed so far (R501). */
            attempts: number;
            barcode: string;
            /** @description The oldest claim of the order still open about a damage or a loss, by its reference (`T-0001`); null when none. */
            claim_ref?: string | null;
            /** @description When the parcel leaves this step (BOR6, BO-08). `awaitRecipient`: the latest failure + 24 h (R503). `newAttempt`: the start of the window the recipient picked, else the latest failure + 48 h (D2, how long the depot keeps a parcel), null when it never failed. `decideReturn` and `awaitMerchant`: the latest failure + 48 h, null when it never failed. Null for the other actions. */
            deadline_at?: components["schemas"]["UtcTimestamp"] | null;
            /** @description Null when the parcel never failed. */
            last_failure: components["schemas"]["ParcelFailure"] | null;
            next_action?: components["schemas"]["ParcelNextAction"];
            order_id: components["schemas"]["ResourceId"];
            parcel_id: components["schemas"]["ResourceId"];
            /** @description SUI-03, R503, T12. The window the recipient picked through the link after the latest failure of this parcel, with when; null when none or once dispatch moved the parcel on (a new try or a return). Optional in this version of the contract; the API sends it from SUI-03 on. */
            recipient_slot?: components["schemas"]["RecipientSlotChoice"] | null;
            /** @description The sender on the order (BOR6, A08). Null when none is stored. */
            sender_name?: string | null;
            status: components["schemas"]["ParcelStatus"];
            tracking_number: components["schemas"]["TrackingNumber"];
        };
        ParcelQueueList: {
            counts?: components["schemas"]["ParcelQueueCounts"];
            items: components["schemas"]["ParcelQueueItem"][];
            /** @description Pass it as `cursor` for the next page. Null on the last page. */
            next_cursor: string | null;
        };
        /**
         * @description One tab of A08. `undelivered`: `delivery_failed`, or `at_depot` after a failed delivery. `returning`: on the way back to the sender. `at_depot`: every parcel at the depot (one that failed is in `undelivered` too). `lost_damaged`: `lost`, or a loss declared and not validated yet, or an open claim of the order about a damage. `agent_validation`: a driver waits for an agent to validate the delivery by phone (`open` and not validated yet, see `StaffAgentValidation`). `price_answer` (R208, RA9): the parcels GOFAST holds of an order whose new price waits for the merchant or was refused.
         * @enum {string}
         */
        ParcelQueueName: "undelivered" | "returning" | "at_depot" | "lost_damaged" | "agent_validation" | "price_answer";
        /** @description DR10, R501. `from` is the state the agent saw (RV-25). `reason` is free text and required: the return is decided by staff, with a reason, at any attempt count (the cahier gives no list for it; it is stored as a note with no reason code). */
        ParcelReturn: {
            from: components["schemas"]["ParcelStatus"];
            reason: components["schemas"]["StaffReason"];
        };
        /**
         * @description States of a parcel (docs/spec/regles.md, "États d'un colis").
         * @enum {string}
         */
        ParcelStatus: "to_collect" | "taken" | "at_depot" | "in_transit" | "delivery_failed" | "returning" | "handed_over" | "returned" | "lost" | "canceled";
        /** @enum {string} */
        ParcelTypeCode: "document" | "small" | "medium" | "large";
        ParcelWeighing: {
            /** @description The state of the parcel the staff member saw (RV-25). */
            from: components["schemas"]["ParcelStatus"];
            /** @description The weight on the scale, in grams. */
            weight_g: number;
        };
        ParcelWeight: {
            id: components["schemas"]["ResourceId"];
            order_id: components["schemas"]["ResourceId"];
            /** @description R208. True: the sender is told by SMS, before the invoice, unless the weight is corrected first. */
            over_tolerance: boolean;
            weight_declared_g: number;
            weight_measured_g: number;
        };
        PasswordResetRequest: {
            /** Format: password */
            new_password: string;
            phone: components["schemas"]["PhoneE164"];
            phone_check_id: components["schemas"]["PhoneCheckId"];
        };
        Payment: {
            amount_millimes: components["schemas"]["Money"];
            /** @description The buyer as written on the invoice (A21 "Client"). */
            buyer_name: string;
            cancel_reason: string | null;
            canceled_at: components["schemas"]["UtcTimestamp"] | null;
            /** @description Null while valid, and when the platform canceled it (a driver's corrected cash amount replaces its payment). */
            canceled_by: components["schemas"]["PaymentActor"] | null;
            cash_session_id: components["schemas"]["ResourceId"] | null;
            /** @description The COD payout of a `codPayout` payment; null otherwise. Optional only until the API sends it (MER4). */
            cod_payout_id?: components["schemas"]["ResourceId"] | null;
            /** @description The driver who collected the cash of a `cashSession` payment (A21 "Caisse Sami"); null for a `manual` payment. */
            collected_by: components["schemas"]["PaymentActor"] | null;
            customer_id: components["schemas"]["ResourceId"];
            entered_at: components["schemas"]["UtcTimestamp"];
            /** @description Null when the platform wrote it (`cashSession`, `codPayout`). */
            entered_by: components["schemas"]["PaymentActor"] | null;
            id: components["schemas"]["ResourceId"];
            /** @description What is still due on the invoice now, after every valid payment. */
            invoice_due_millimes: components["schemas"]["Money"];
            invoice_id: components["schemas"]["ResourceId"];
            invoice_number: string;
            invoice_status: components["schemas"]["InvoiceStatus"];
            method: components["schemas"]["PaymentMethodRead"];
            /** Format: date */
            paid_on: string;
            /** @description Null while no proof is attached. Optional only until the API sends it (INV5). */
            proof?: components["schemas"]["PaymentProof"] | null;
            /** @description Null for a `cashSession` or `codPayout` payment. */
            reference: string | null;
            source: components["schemas"]["PaymentSource"];
            status: components["schemas"]["PaymentStatus"];
        };
        /** @description A person named on a payment. `name` is null when the account was closed (R105 erases the name, the id stays). */
        PaymentActor: {
            id: components["schemas"]["ResourceId"];
            name: string | null;
        };
        /** @description R608. Why the payment is canceled (a bounced cheque, an entry error). Kept with the payment. */
        PaymentCancelRequest: {
            reason: string;
        };
        /** @description R608: the mode, the reference and the date of each payment, assigned to one invoice (A21 "Affecter à"). PROVISIONAL (INV3): one payment pays one invoice; the proof document (FIN-05 "justificatif") is attached afterwards with `POST /v1/payments/{id}/proof`. */
        PaymentCreateRequest: {
            /** @description At least 1 millime (0 answers 400 VALIDATION_FAILED). Never more than what is still due on the invoice (422 `exceedsDue`). */
            amount_millimes: components["schemas"]["Money"];
            invoice_id: components["schemas"]["ResourceId"];
            method: components["schemas"]["PaymentMethod"];
            /**
             * Format: date
             * @description The day the money was received, a date in Africa/Tunis. Never after today (422 `futureDate`), nor in a closed accounting month (`monthClosed`).
             */
            paid_on: string;
            /** @description The transfer or cheque number, or the cash receipt number (R608). Blank after trimming is 400 VALIDATION_FAILED `required`. */
            reference: string;
        };
        PaymentList: {
            items: components["schemas"]["Payment"][];
            /** @description Pass it as `cursor` for the next page. Null on the last page. */
            next_cursor: string | null;
        };
        /**
         * @description FIN-05 "espèces, virement, chèque" (A21 "Mode"). What the accountant may enter.
         * @enum {string}
         */
        PaymentMethod: "cash" | "transfer" | "check";
        /**
         * @description The mode of a payment as read: a `PaymentMethod`, or `codOffset` (MER4, R707): an overdue invoice of a merchant paid from its COD payout (source `codPayout`), written by the platform, never entered by hand.
         * @enum {string}
         */
        PaymentMethodRead: "cash" | "transfer" | "check" | "codOffset";
        /**
         * @description Payment is cash or merchant account (online payment is L3). `account` needs a validated contract (R104).
         * @enum {string}
         */
        PaymentMode: "cashPickup" | "cashDelivery" | "account";
        /** @description The document attached to a payment (FIN-05 "justificatif"). Read the bytes with `GET /v1/payments/{id}/proof`. */
        PaymentProof: {
            /** @enum {string} */
            content_type: "application/pdf" | "image/jpeg" | "image/png";
            size_bytes: number;
            uploaded_at: components["schemas"]["UtcTimestamp"];
            uploaded_by: components["schemas"]["PaymentActor"];
        };
        /** @description A `multipart/form-data` body with one file part named `file`. */
        PaymentProofInput: {
            /**
             * Format: binary
             * @description One pdf, jpeg or png, 5 MB at most (GOFAST answers, "Pièces jointes").
             */
            file: string;
        };
        /**
         * @description `codPayout` (MER4, R707): written by the platform when an accountant prepares a COD payout that takes this overdue invoice; method `codOffset`, `entered_by` null, `cod_payout_id` names the payout, `reference` null; it is never canceled (the payout is never undone). `manual`: entered by the accountant (R608). `cashSession`: written by the platform from the freight a driver collected in cash (FIN-06), shown "Système" on A21; `entered_by` is null and `cash_session_id` names the driver's session. PROVISIONAL (INV3): the cash settles the invoice when the driver records it, not when the cashier counts it (a gap between driver and till is the session's matter, R703). The payment is at most what is still due on the invoice, so cash collected above it is not on the invoice.
         * @enum {string}
         */
        PaymentSource: "manual" | "cashSession" | "codPayout";
        /**
         * @description R608. A canceled payment stays, with who canceled it, when and why; it no longer counts in the invoice's settlement.
         * @enum {string}
         */
        PaymentStatus: "valid" | "canceled";
        /**
         * Format: uuid
         * @description Proof that a code was verified for a phone and a purpose. Valid for a short time and used once.
         */
        PhoneCheckId: string;
        /** @enum {string} */
        PhoneCheckPurpose: "order" | "signUp" | "reset" | "googlePhone";
        PhoneCheckRequest: {
            phone: components["schemas"]["PhoneE164"];
            purpose: components["schemas"]["PhoneCheckPurpose"];
        };
        /** @description The answer is the same for a known and an unknown phone (R102), so it does not tell whether the phone has an account (a choice of this contract, not a rule of the cahier). */
        PhoneCheckSent: {
            expires_at: components["schemas"]["UtcTimestamp"];
            resend_at: components["schemas"]["UtcTimestamp"];
        };
        PhoneCheckVerified: {
            phone_check_id: components["schemas"]["PhoneCheckId"];
            valid_until: components["schemas"]["UtcTimestamp"];
        };
        PhoneCheckVerifyRequest: {
            /** @description The digits of the SMS code. Their number comes from the settings. */
            code: string;
            phone: components["schemas"]["PhoneE164"];
            purpose: components["schemas"]["PhoneCheckPurpose"];
        };
        /**
         * @description Tunisian phone number in E.164 form.
         * @example +21620123456
         */
        PhoneE164: string;
        /** @description The `photo_id` of `POST /v1/missions/{id}/photos` for this mission. Usable once, in a `pickupFailed` or `deliveryFailed` event or as an image of a delivery proof (`DeliveryProof`): an unknown one, one of another mission or driver, or one already used answers 400 on `photo_id` with the reason `unknownPhoto` or `photoUsed`. */
        PhotoId: components["schemas"]["ResourceId"];
        PickupFeeDecided: {
            /** @enum {string} */
            fee: "charged" | "waived";
            /** @description The amount charged; 0 when waived. */
            fee_millimes: components["schemas"]["Money"];
            id: components["schemas"]["ResourceId"];
            order_id: components["schemas"]["ResourceId"];
        };
        PickupFeeDecision: {
            /** @enum {string} */
            decision: "charge" | "waive";
        };
        /**
         * @description `pending` waits for staff and can still be billed; `charged` and `waived` are final. A failed pickup whose order ended undecided is in none of them.
         * @enum {string}
         */
        PickupFeeStatus: "pending" | "charged" | "waived";
        /** @description MER6 (PRO-03). A pickup point of the company (`addresses.is_pickup_point`, regles.md:202). Only the text is kept, never a zone: the address is checked again when an order uses it (R201). */
        PickupPoint: {
            id: components["schemas"]["ResourceId"];
            label: string;
            landmark: string;
            text: string;
        };
        PickupPointInput: {
            label: string;
            /** @default  */
            landmark: string;
            text: string;
        };
        /** @description A point on the map, WGS84. `x` is the longitude and `y` the latitude, as in the web mock. */
        Pin: {
            x: number;
            y: number;
        };
        /** @description A batch of positions kept offline and sent together (LIV-10). Positions are personal data: they are kept for the period of D9 (90 days, PROVISIONAL, `reponses-gofast.md`), then deleted, are never shown to a customer or a recipient (R405). */
        PositionBatch: {
            /** @description At most 100 positions. A technical cap, not a business value. */
            items: components["schemas"]["PositionSample"][];
        };
        PositionBatchResult: {
            /** @description Positions not recorded: an `event_id` already received with the same content (replay by event, R402), or a point taken while the driver was off duty (judged by `occurred_at`; never stored). */
            ignored: number;
            /** @description Positions written by this request. */
            recorded: number;
        };
        /** @description One position of the driver (cahier, "Driver event"; R402). */
        PositionSample: {
            /** @description The horizontal accuracy the phone reports, in metres. */
            accuracy_m: number;
            /** @description Made by the phone, scoped per driver. A retry reuses it. */
            event_id: components["schemas"]["ResourceId"];
            /** @description WGS84 */
            lat: number;
            /** @description WGS84 */
            lng: number;
            /** @description When the phone read the position, by its clock. */
            occurred_at: components["schemas"]["UtcTimestamp"];
        };
        /** @description Only a `discount` line may be negative. */
        PriceLine: components["schemas"]["AmountLine"] | components["schemas"]["DiscountLine"];
        PriceList: {
            /**
             * Format: date-time
             * @description Null while `draft`. The first general grid carries its start.
             */
            approved_at: string | null;
            /**
             * Format: uuid
             * @description The management account that approved it (DR17), never the one that prepared it (CC4). Null while `draft`, and for the first general grid.
             */
            approved_by: string | null;
            /** @description The name of that account today. Null when `approved_by` is null, or once the identity is erased (R105). */
            approved_by_name: string | null;
            /**
             * Format: uuid
             * @description The company of the contract. Null for the general grid.
             */
            company_id: string | null;
            /** @description The company's legal name at the time of the read. Null for the general grid. */
            company_name: string | null;
            /**
             * Format: uuid
             * @description Null for the general grid.
             */
            contract_id: string | null;
            /** Format: date-time */
            created_at: string;
            /**
             * Format: uuid
             * @description The staff account that prepared it. Null for the first general grid, which came with the platform.
             */
            created_by: string | null;
            /** @description The name of that account today, so the approver sees who prepared the grid (CC4); every reader of the list sees it. Kept when the access is taken away. Null when `created_by` is null, or once the identity is erased (R105). */
            created_by_name: string | null;
            /**
             * Format: date
             * @description The start day that was asked for (Africa/Tunis).
             */
            effective_on: string;
            fees: components["schemas"]["PriceListFees"];
            id: components["schemas"]["ResourceId"];
            /** @description True for the grid that prices an order created now: the approved grid with the latest start already reached (at an equal start the last approved), for the general scope or for a contract that is itself approved. */
            in_force: boolean;
            prices: components["schemas"]["PriceListLines"];
            status: components["schemas"]["PriceListStatus"];
            /**
             * Format: date-time
             * @description The instant the grid starts to price. 00:00 in Africa/Tunis on `effective_on`, or the approval when that comes later, so a grid never applies to an order that already exists (R206, T52). Null while `draft`.
             */
            valid_from: string | null;
            /** @description Counts the grids of the general scope, or of one contract, in the order they were prepared. */
            version: number;
        };
        PriceListCreate: {
            /**
             * Format: uuid
             * @description The merchant contract the grid belongs to (R206). Absent or null for the general grid.
             */
            contract_id?: string | null;
            /**
             * Format: date
             * @description The day the grid starts, from 00:00 in Africa/Tunis (GES-01). Today or later.
             */
            effective_on: string;
            fees?: components["schemas"]["PriceListFees"];
            prices: components["schemas"]["PriceListLines"];
        };
        /** @description The extra fees of the grid (BO-13, R204: distance, weight, options). A null follows the platform's setting at the moment an order is priced (provisional, ADM2), so a grid that only changes the service prices sends no fee. Provisional (ADM2): one distance amount per order and one weight rate for every service; the mockup A25 shows a rate per km and per kg for each service, the cahier's rules and GOFAST's answers give none. The fees that are not part of a quote (second attempt, return, cancellation) are not in a grid. */
        PriceListFees: {
            /** @description Once per order (R204, line `distance`). */
            distance_millimes: components["schemas"]["Money"] | null;
            /** @description The fragile option, for one parcel. */
            fragile_millimes: components["schemas"]["Money"] | null;
            /** @description The weight of a parcel that the base price covers, in whole kilograms. */
            weight_included_g: number | null;
            /** @description Each started kilogram above `weight_included_g`. */
            weight_per_kg_millimes: components["schemas"]["Money"] | null;
        };
        /** @description The price of one service, for every zone (`zone_id` null) or for one arrival zone. In one grid the line of the zone beats the line for every zone. */
        PriceListLine: {
            /** @description The base price of one parcel (R204, line `base`). */
            base_millimes: components["schemas"]["Money"];
            /** @description The GOFAST packaging supplement of one parcel, on top of the base price. Null when the grid does not offer it. */
            packaging_millimes: components["schemas"]["Money"] | null;
            service: components["schemas"]["ServiceCode"];
            /**
             * Format: uuid
             * @description The arrival zone. Null for every zone that has no line of its own.
             */
            zone_id: string | null;
        };
        /** @description The whole grid, not a change to the one before. A service with no line is not offered under this grid (provisional, ADM2). One line per service and zone. The bound 500 is technical. */
        PriceListLines: components["schemas"]["PriceListLine"][];
        PriceListPage: {
            items: components["schemas"]["PriceList"][];
            /** @description Pass it as `cursor` for the next page. Null on the last page. */
            next_cursor: string | null;
        };
        /**
         * @description A `draft` is prepared by operations or admin and prices nothing. Management approves it (DR17); it then prices from its `valid_from`. There is no state for a replaced grid: `in_force` says which one prices now.
         * @enum {string}
         */
        PriceListStatus: "draft" | "approved";
        /** @description What the past orders of the period would cost on the simulated grid, against the grid in force now, with the same volumes. Nothing is stored. Every total counts the compared orders only: those that both grids can price. */
        PriceSimulation: {
            current_millimes: components["schemas"]["Money"];
            difference_millimes: components["schemas"]["IndicatorSignedMoney"];
            /**
             * Format: date
             * @description The first day of the period, in Africa/Tunis.
             */
            from: string;
            /** @description The orders the change moves most: those the simulated grid does not sell first, then the largest difference, then the newest. At most 50. Null for management, which reads the company's figures but not its orders (DR02, DR03). */
            items: components["schemas"]["PriceSimulationOrder"][] | null;
            /** @description The orders of the period that the grid in force cannot price, or whose data is not complete. They are in no other count. */
            left_out: number;
            /** @description The compared orders that would cost less. */
            lowered: number;
            /** @description The orders that the grid in force sells and the simulated grid does not (a service or an option without a price). */
            not_offered: {
                current_millimes: components["schemas"]["Money"];
                orders: number;
            };
            /** @description The compared orders. */
            orders: number;
            /** @description The compared orders that would cost more. */
            raised: number;
            services: components["schemas"]["PriceSimulationService"][];
            simulated_millimes: components["schemas"]["Money"];
            /**
             * Format: date
             * @description Today, in Africa/Tunis.
             */
            to: string;
            unchanged: number;
        };
        /** @description One past order at both prices. It names no customer. */
        PriceSimulationOrder: {
            created_at: components["schemas"]["UtcTimestamp"];
            /** @description The total of the order on the grid in force now, which is not always the grid it was charged on. */
            current_millimes: components["schemas"]["Money"];
            /** @description Null when `simulated_millimes` is null. */
            difference_millimes: components["schemas"]["IndicatorSignedMoney"] | null;
            id: components["schemas"]["ResourceId"];
            service: components["schemas"]["ServiceCode"];
            /** @description The total on the simulated grid. Null when that grid does not sell what the order used. */
            simulated_millimes: components["schemas"]["Money"] | null;
            tracking_number: components["schemas"]["TrackingNumber"];
        };
        /** @description A whole grid that is not stored: the content of `PriceListCreate` without its start day. The prices of a draft can be sent too. */
        PriceSimulationRequest: {
            /**
             * Format: uuid
             * @description The merchant contract the grid would belong to (R206). Absent or null for the general grid.
             */
            contract_id?: string | null;
            fees?: components["schemas"]["PriceListFees"];
            prices: components["schemas"]["PriceListLines"];
        };
        /** @description The compared orders of one service. */
        PriceSimulationService: {
            current_millimes: components["schemas"]["Money"];
            difference_millimes: components["schemas"]["IndicatorSignedMoney"];
            orders: number;
            service: components["schemas"]["ServiceCode"];
            simulated_millimes: components["schemas"]["Money"];
        };
        /** @description Its content never changes and it is never deleted. */
        PromoCode: {
            /** @description Null for a `percent` code. */
            amount_millimes: components["schemas"]["Money"] | null;
            /** Format: date-time */
            approved_at: string | null;
            /**
             * Format: uuid
             * @description Never the account that prepared it. Null while not approved.
             */
            approved_by: string | null;
            approved_by_name: string | null;
            code: components["schemas"]["PromoCodeText"];
            /** Format: date-time */
            created_at: string;
            created_by: components["schemas"]["ResourceId"];
            /** @description Null once the identity is erased (R105). */
            created_by_name: string | null;
            /** @description The discount of those orders, added up. */
            discounted_millimes: components["schemas"]["Money"];
            /** Format: date */
            ends_on: string;
            id: components["schemas"]["ResourceId"];
            kind: components["schemas"]["PromoCodeKind"];
            /** @description The ceiling of a `percent` code. Null for an `amount` code. */
            max_discount_millimes: components["schemas"]["Money"] | null;
            max_uses: number;
            max_uses_per_customer: number;
            /** @description Null for an `amount` code. */
            percent: number | null;
            /** Format: date */
            starts_on: string;
            state: components["schemas"]["PromoCodeState"];
            /** Format: date-time */
            stopped_at: string | null;
            /**
             * Format: uuid
             * @description Null while not stopped.
             */
            stopped_by: string | null;
            stopped_by_name: string | null;
            /** @description Orders with this code that are not `canceled`, so a cancellation gives the use back (provisional, XA2). */
            uses: number;
        };
        PromoCodeAmountCreate: {
            amount_millimes: components["schemas"]["Money"];
            code: components["schemas"]["PromoCodeNewText"];
            /** Format: date */
            ends_on: string;
            /** @constant */
            kind: "amount";
            /** @description For all customers together. The bound is technical. */
            max_uses: number;
            max_uses_per_customer: number;
            /** Format: date */
            starts_on: string;
        };
        /** @description A `percent` code with its mandatory ceiling, or an `amount` code, never both (provisional, XA2). The discount is taken on the transport lines only (base, distance, weight), rounded down to the millime and never above them. Never on options, packaging, surcharges, VAT, stamp, later fees or COD. `starts_on` and `ends_on` are Africa/Tunis days, both included. `max_uses_per_customer` is at most `max_uses`. */
        PromoCodeCreate: components["schemas"]["PromoCodePercentCreate"] | components["schemas"]["PromoCodeAmountCreate"];
        /** @description A code as typed. The server trims it, removes spaces and uppercases it. */
        PromoCodeInput: string;
        /** @enum {string} */
        PromoCodeKind: "percent" | "amount";
        /** @description Trimmed, spaces removed, uppercased, then 4 to 20 characters A-Z, 0-9 and hyphen (never first or last), else 400 `invalid` (provisional, XA2). */
        PromoCodeNewText: string;
        PromoCodePage: {
            items: components["schemas"]["PromoCode"][];
            /** @description Pass it as `cursor` for the next page. Null on the last page. */
            next_cursor: string | null;
        };
        PromoCodePercentCreate: {
            code: components["schemas"]["PromoCodeNewText"];
            /** Format: date */
            ends_on: string;
            /** @constant */
            kind: "percent";
            /** @description The most one order can get off. */
            max_discount_millimes: components["schemas"]["Money"];
            /** @description For all customers together. The bound is technical. */
            max_uses: number;
            max_uses_per_customer: number;
            percent: number;
            /** Format: date */
            starts_on: string;
        };
        /**
         * @description Computed by the server. `draft`: not approved yet, even past its end. `scheduled`: approved, before `starts_on`. `active`: usable. `usedUp`: `max_uses` reached. `ended`: past `ends_on`. `stopped`: stopped, final. When several fit, `stopped` wins, then `ended`, then `usedUp`.
         * @enum {string}
         */
        PromoCodeState: "draft" | "scheduled" | "active" | "usedUp" | "ended" | "stopped";
        /** @description A code as stored and returned: 4 to 20 characters, A-Z, 0-9 and hyphen (never first or last) (provisional, XA2). */
        PromoCodeText: string;
        /**
         * @description The proof the delivery of a parcel needs (the domain's `ProofLevel`, copied value for value; a test compares the two lists).
         * @enum {string}
         */
        ProofLevel: "codeOrPhotoWithPosition" | "codeOrSignatureAndPhoto" | "codeOrAgentPhoneWithSignatureAndPhoto";
        /**
         * @description Why an offline proof (a code, a photo or a signature; a photo kind carries no `checked_offline` and always follows these rules) was rejected by the server (R402): `codeInvalid` (the full check failed), `timeOutOfWindow` (`occurred_at` breaks the time checks), `clockUntrusted` (`client_sent_at` is off by more than the skew), `missionEnded` (the queued proof was captured after the end: the order cancelled, the mission finished, or the parcel no longer `in_transit`; makes no compare), `stateChanged` (the proof was captured before the parcel left `in_transit` but received after: the code was compared and stored, the parcel did not move, an agent alert goes out, R407). Only `codeInvalid` counts for R401 and closes the `agentRequired` gate (R401 "codes faux répétés"; R402 asks only for a time check): `timeOutOfWindow`, `clockUntrusted`, `missionEnded` and `stateChanged` do not count and do not close it.
         * @enum {string}
         */
        ProofRejectReason: "codeInvalid" | "timeOutOfWindow" | "clockUntrusted" | "missionEnded" | "stateChanged";
        /** @description The answer of `POST /v1/parcels/{id}/proofs`. */
        ProofResult: {
            /** @description The status of the delivery mission after this proof: `finished` once every parcel is settled (a verified proof, a `deliveryFailed` or an agent's decision). */
            mission_status: components["schemas"]["MissionStatus"];
            parcel_id: components["schemas"]["ResourceId"];
            /** @description `verified`: the parcel is `handed_over` (`code_verified` true for a code proof, false for a photo kind). `rejected`: only for an offline proof (`checked_offline: true`) or a photo kind (never `checked_offline`, always the offline rules). For `codeInvalid`, `timeOutOfWindow`, `clockUntrusted` and `missionEnded` the parcel stays `in_transit` and the proof is stored with `code_verified` false. For `stateChanged` no state changes (the parcel already left `in_transit`; `code_verified` is the result of the compare; R407 alert). An agent alert goes out. The phone does not resend that queued item. After a time rejection an online proof stays open; only `codeInvalid` closes the `agentRequired` gate (R401). */
            proof_status: components["schemas"]["ProofStatus"];
            /** @description Null when `verified`. */
            reason: components["schemas"]["ProofRejectReason"] | null;
        };
        /** @enum {string} */
        ProofStatus: "verified" | "rejected";
        /** @description The body of a PROVIDER_UNAVAILABLE answer. The code is fixed by the status. */
        ProviderUnavailableBody: {
            error: components["schemas"]["ErrorInfo"] & {
                /** @constant */
                code?: "PROVIDER_UNAVAILABLE";
            };
        };
        /** @description R405. The allowlist of what anyone holding the number may see: no name, phone, address, driver, position or handover code. */
        PublicTracking: {
            /** @description The promised time (SUI-01, GH-272), the same definition as `eta_at` of the dashboard's at-risk orders (Helmi, 15 Dec, dashboard card A; PROVISIONAL, GOFAST has not fixed it): Express = first `picked_up` status event of the order + 12 h (reponses-gofast.md:27), Standard = the next Tunis midnight after that event, Programmée = `delivery_slot_end`. Null for Express and Standard before pickup, and when there is no slot end. The 12 h and the number of days are settings (`promise_express_hours`, `promise_standard_days`, ADM3), taken at the pickup. Computed in every state, final ones included (a delivered or canceled order keeps its promise; `late` ignores final orders). Derived, not stored. The history shows when it arrived. */
            eta_at: components["schemas"]["UtcTimestamp"] | null;
            from_city: string | null;
            /** @description The order's own events, oldest first. */
            history: {
                at: components["schemas"]["UtcTimestamp"];
                status: components["schemas"]["OrderStatus"];
            }[];
            /** @description Counted parcels; canceled ones are left out. */
            parcel_count: number;
            parcel_outcomes: components["schemas"]["ParcelStatus"][];
            status: components["schemas"]["OrderStatus"];
            to_city: string | null;
        };
        /** @description The address the browser's push service gave. A secret, never logged. */
        PushEndpoint: string;
        PushSettings: {
            /** @description The public VAPID key (base64url), or null when notifications are off. */
            public_key: string | null;
        };
        PushSubscriptionInput: {
            endpoint: components["schemas"]["PushEndpoint"];
            keys: {
                /** @description The browser's shared secret, 16 bytes in base64url. */
                auth: string;
                /** @description The browser's public key, 65 bytes in base64url. */
                p256dh: string;
            };
        };
        PushSubscriptionRef: {
            endpoint: components["schemas"]["PushEndpoint"];
        };
        /** @description R204 and R205. Valid for the time in the settings (15 min), then recalculated and revalidated. */
        Quote: {
            /** @description Null while the tax basis or the VAT is unknown. */
            amount_ht_millimes: components["schemas"]["Money"] | null;
            /** @description Null while the tax basis or the VAT is unknown. */
            amount_ttc_millimes: components["schemas"]["Money"] | null;
            announced_fees: components["schemas"]["AnnouncedFees"];
            /** @description R204 (offre et zone), the délégation of the arrival address. The price is read for THIS zone: a price list of the zone beats the default. */
            arrival: components["schemas"]["QuoteZone"];
            /** @description True when the arrival address came with a pin. */
            arrival_pinned: boolean;
            /** @description R204 (offre et zone), the délégation of the departure address. */
            departure: components["schemas"]["QuoteZone"];
            /** @description True when the departure address came with a pin. Without one the order stays "à confirmer" (#22). */
            departure_pinned: boolean;
            expires_at: components["schemas"]["UtcTimestamp"];
            fragile: boolean;
            id: components["schemas"]["ResourceId"];
            /** @description R204. One entry for each of base, distance, weight, options, packaging, surcharge, discount, vat and stamp, in that order, even at 0. */
            lines: components["schemas"]["PriceLine"][];
            packaging: boolean;
            parcel_type: components["schemas"]["ParcelTypeCode"];
            parcels: components["schemas"]["QuoteParcels"];
            /** @description CMD-10. The code priced in the `discount` line, normalised; null when none. Its terms are held with the price (R205). Optional until the API sends it (provisional, XA2). */
            promo_code?: components["schemas"]["PromoCodeText"] | null;
            quoted_at: components["schemas"]["UtcTimestamp"];
            service: components["schemas"]["ServiceCode"];
            /**
             * @deprecated
             * @description Use `surcharges`. The `rain` entry of it, else null; it will be removed once no app reads it.
             */
            surcharge: null | {
                ceiling_millimes: components["schemas"]["Money"] | null;
                /** @enum {string} */
                code: "rain";
            };
            /** @description R207 (ADM4). Name, amount and ceiling of each surcharge in the `surcharge` line, shown before the customer validates; the amounts sum to that line. Optional until the API sends it (ADM4 code); a reader takes a missing one as empty. */
            surcharges?: components["schemas"]["AppliedSurcharges"];
            /** @description Whether the prices are TTC or HT. Null while the admin has not set it (the current state). */
            tax_basis: ("ttc" | "ht") | null;
            /** @description Sum (all parcels) of the lines that have a value. Whether it includes vat and stamp is open (TTC or HT). */
            total_millimes: components["schemas"]["Money"];
        };
        /** @description The body of a QUOTE_EXPIRED answer. The code is fixed by the status. */
        QuoteExpiredBody: {
            error: components["schemas"]["ErrorInfo"] & {
                /** @constant */
                code?: "QUOTE_EXPIRED";
            };
        };
        QuoteParcels: {
            /** @description Declared weight of this parcel, in grams. */
            weight_g: number;
        }[];
        QuoteRequest: {
            arrival: components["schemas"]["AddressInput"];
            /** @description ADM2 (R206, BO-04). Staff only (Agent, Opérations, Admin): the customer account a phone order is priced for, the same as `customer_id` of `createOrder`, so a member of a company gets the grid of its contract. Any other caller who sends it gets 400 VALIDATION_FAILED, reason `staffOnly`. An unknown, closed, staff or driver account answers 404, as in `createOrder`. Without it a staff quote uses the general grid. */
            customer_id?: components["schemas"]["ResourceId"];
            declared_value_millimes?: components["schemas"]["Money"] | null;
            departure: components["schemas"]["AddressInput"];
            /** @default false */
            fragile: boolean;
            /**
             * @description GOFAST packaging (reponses-gofast.md), for every parcel. Its price is in the `packaging` line.
             * @default false
             */
            packaging: boolean;
            parcel_type: components["schemas"]["ParcelTypeCode"];
            /** @description One entry for each parcel, with its own weight (the grid says how much is included in the base price, 2 kg by default). The maximum number (provisional 10) comes from the settings; more gives RULE_REFUSED `tooManyParcels` (so the schema sets no upper bound). */
            parcels: components["schemas"]["QuoteParcels"];
            /** @description ADM4 (R207). The start of the pickup slot the customer chose (`sender.slot.start_at` of `createOrder`): it decides the `night` surcharge. The order must then have a pickup slot with this start, else 422 `quoteChanged` on `sender.slot`. Without it the quote has no `night` surcharge, and an order whose slot would carry one is refused the same way. */
            pickup_start_at?: components["schemas"]["UtcTimestamp"];
            /** @description CMD-10. A promo code to price with. A code that cannot be used is refused with 422 `promoInvalid` (provisional, XA2). The price has the discount only when the answer names the code in `promo_code`. */
            promo_code?: components["schemas"]["PromoCodeInput"];
            service: components["schemas"]["ServiceCode"];
        };
        /** @description The délégation of an address of a quote. Only the id is stored; the name (French) is read from the zone. */
        QuoteZone: {
            zone_id: components["schemas"]["ResourceId"];
            zone_name: string;
        };
        /**
         * @description Who rated, the customer who ordered or the recipient through their link.
         * @enum {string}
         */
        RatingAuthor: "customer" | "recipient";
        /** @description ESP-07. One to five stars (mockups AC15 and D5). */
        RatingStars: number;
        /** @description The quick words of mockup AC15 (Rapide, Courtois, Soigneux, Retard). */
        RatingTags: ("fast" | "courteous" | "careful" | "late")[];
        /** @description A failed delivery as the recipient sees it (SUI-03, D4). */
        RecipientFailure: {
            at: components["schemas"]["UtcTimestamp"];
            reason_code: components["schemas"]["FailureReasonCode"];
        };
        /** @description SUI-02, R406. What the recipient sees through the personal link in the tracking SMS: their own delivery only. No sender phone, driver, position or internal note. The `delivery_code` of a parcel leaves the API in clear only here. */
        RecipientLink: {
            /** @description The delivery address line. */
            address: string;
            /** @description What the recipient still pays in cash at the door: the COD of the parcels not yet handed over and not returning, returned, lost or canceled, plus the freight when `freight_payer` is `recipient` and the order has not ended. 0 when nothing is due. */
            amount_due_millimes: components["schemas"]["Money"];
            /** @description SUI-03, R503. The window the recipient picked for the parcels of the current offer, with when; it stays until dispatch moves those parcels on (a new try or a return). Null when none. The same value as `ParcelQueueItem.recipient_slot`. Optional in this version of the contract; the API sends it from SUI-03 on. */
            chosen_slot?: components["schemas"]["RecipientSlotChoice"] | null;
            /** @description Same as `eta_at` of `PublicTracking`. */
            eta_at: components["schemas"]["UtcTimestamp"] | null;
            /** @description The order's own events, oldest first (same items as `PublicTracking`). */
            history: {
                at: components["schemas"]["UtcTimestamp"];
                status: components["schemas"]["OrderStatus"];
            }[];
            /** @description The delivery instructions given at the order (SUI-02 "consignes", `delivery_instructions`); "" when none. */
            instructions: string;
            landmark: string | null;
            /** @description SUI-03 (D4). The latest failed delivery of a parcel of the order that is still `delivery_failed`: the reason from the R502 list and when. No note and no photo (they are staff material). Null when no parcel is `delivery_failed`. Optional in this version of the contract; the API sends it from SUI-03 on. */
            last_failure?: components["schemas"]["RecipientFailure"] | null;
            /** @description The language of the link (R901). */
            locale: components["schemas"]["Locale"];
            /** @description The parcels of the order in position order; canceled parcels are left out. */
            parcels: {
                /** @description The handover code to give the driver. Null when there is no code yet, when it has expired, or when the parcel is in a final state. */
                delivery_code: string | null;
                position: number;
                status: components["schemas"]["ParcelStatus"];
            }[];
            /** @description SUI-03 (D2). When the recipient last shared a position through the link; null when never. The position itself is not sent back. Optional in this version of the contract; the API sends it from SUI-03 on. */
            position_shared_at?: components["schemas"]["UtcTimestamp"] | null;
            /** @description ESP-07 (level 2, mockup D5). Null until the order has ended with a parcel handed over. `open`: the recipient may send `rating`. `rated`: the delivery has its one rating; `stars` is what the recipient gave, null when the sender rated first. */
            rating?: components["schemas"]["RecipientRating"] | null;
            /** @description The company name for a merchant sender, null otherwise. */
            sender_name: string | null;
            /** @description SUI-03, R503 (D3). The windows the recipient may pick now, or null when there is nothing to pick. Optional in this version of the contract; the API sends it from SUI-03 on. */
            slot_offer?: components["schemas"]["RecipientSlotOffer"] | null;
            status: components["schemas"]["OrderStatus"];
            tracking_number: components["schemas"]["TrackingNumber"];
        };
        /** @description SUI-03. What the recipient changes through the link. At least one property. The values are checked before anything is written; see `updateRecipientLink` for the refusals. */
        RecipientLinkUpdate: {
            /** @description The corrected landmark of the delivery address ("" clears it). It replaces the landmark of this order's delivery address only (not the sender's address book, not the delivery instructions) and reaches the driver as `MissionStop.note` of the delivery leg, which is that landmark alone. */
            landmark?: string;
            /** @description R903. The language of the link and of the next SMS to the recipient (R904). */
            locale?: components["schemas"]["Locale"];
            position?: components["schemas"]["RecipientPositionInput"];
            /** @description ESP-07 (level 2, mockup D5). The stars the recipient gives to the delivery, once. */
            rating?: components["schemas"]["RatingStars"];
            /** @description R503. One of `slot_offer.windows`, as sent by the API. */
            slot?: components["schemas"]["TimeWindow"];
        };
        /** @description A position the recipient shared (SUI-03), with when. */
        RecipientPosition: {
            accuracy_m: number;
            lat: number;
            lng: number;
            shared_at: components["schemas"]["UtcTimestamp"];
        };
        /** @description SUI-03 (D2). Where the recipient is, as the phone gave it, after a tap on "Partager ma position". */
        RecipientPositionInput: {
            /** @description The phone's estimate of the error, in metres (the maximum is a technical guard). */
            accuracy_m: number;
            /** @description WGS84 */
            lat: number;
            /** @description WGS84 */
            lng: number;
        };
        RecipientRating: {
            stars: components["schemas"]["RatingStars"] | null;
            /** @enum {string} */
            state: "open" | "rated";
        };
        /** @description A window the recipient picked through the link (R503), the same value on `RecipientLink.chosen_slot`. */
        RecipientSlotChoice: {
            chosen_at: components["schemas"]["UtcTimestamp"];
            end_at: components["schemas"]["UtcTimestamp"];
            start_at: components["schemas"]["UtcTimestamp"];
        };
        /** @description R503 (D3). The offer covers every parcel of the order that is `delivery_failed` with fewer failed attempts than the R501 limit (one new try remains). Each of those parcels has a latest failure. The offer is open while the LATEST of them + the answer delay (reponses-gofast.md R503: 24 h after the failure, PROVISIONAL setting) is ahead of the server's now, also after a window was chosen, so every covered parcel gets at least the full delay. `windows` are the R503 windows of each day in Tunis time (reponses-gofast.md: 08 h-10 h, 10 h-12 h, 12 h-14 h, 14 h-16 h, 16 h-20 h, PROVISIONAL setting) that start after the server's now and end before the first covered parcel leaves the depot (the EARLIEST of those failures + the D2 keeping time, 48 h, PROVISIONAL setting), earliest first. Windows that do not fit are left out; an offer with no window left is null. */
        RecipientSlotOffer: {
            /** @description The latest failure of the covered parcels + the answer delay. After it, the return starts (R503) and the offer is null. */
            answer_by: components["schemas"]["UtcTimestamp"];
            windows: components["schemas"]["TimeWindow"][];
        };
        Refund: {
            amount_millimes: components["schemas"]["Money"];
            credit_note_id: components["schemas"]["ResourceId"];
            credit_note_number: string;
            entered_at: components["schemas"]["UtcTimestamp"];
            entered_by: components["schemas"]["PaymentActor"];
            id: components["schemas"]["ResourceId"];
            invoice_id: components["schemas"]["ResourceId"];
            invoice_number: string;
            method: components["schemas"]["PaymentMethod"];
            reference: string;
            /** Format: date */
            refunded_on: string;
        };
        /** @description R606 "un remboursement tracé", with the fields of R608 (mode, reference, date). */
        RefundCreateRequest: {
            /** @description At least 1 millime (0 answers 400 VALIDATION_FAILED). Never more than what can be refunded (422 `exceedsRefundable`). */
            amount_millimes: components["schemas"]["Money"];
            credit_note_id: components["schemas"]["ResourceId"];
            method: components["schemas"]["PaymentMethod"];
            /** @description The transfer or cheque number, or the cash receipt number. Blank after trimming is 400 VALIDATION_FAILED `required`. */
            reference: string;
            /**
             * Format: date
             * @description The day the money was paid back, a date in Africa/Tunis. Never after today (422 `futureDate`), nor in a closed accounting month (`monthClosed`).
             */
            refunded_on: string;
        };
        ReportCount: number;
        /** Format: uuid */
        ResourceId: string;
        ResultsReport: {
            /**
             * Format: date
             * @description First day of the period (Africa/Tunis), included.
             */
            from: string;
            /** @description When the figures were read. */
            generated_at: components["schemas"]["UtcTimestamp"];
            /** @description The missions of the period. Each count of either list sums to that of `total`. */
            missions: {
                /** @description The drivers with at least one mission, in the order of `DriversReport.by_driver`. */
                by_driver: components["schemas"]["ResultsReportDriver"][];
                /** @description The zones with at least one mission, most missions first, then by French name (no zone last), then by id. */
                by_zone: components["schemas"]["ResultsReportMissionZone"][];
                total: components["schemas"]["ResultsReportMissionCounts"];
            };
            /** @description The orders whose promised time passed in the period. Each count of `by_zone` sums to that of `total`. */
            orders: {
                /** @description The delivery zones with at least one order, most orders first, then by French name (no zone last), then by id. */
                by_zone: components["schemas"]["ResultsReportOrderZone"][];
                total: components["schemas"]["ResultsReportOrderCounts"];
            };
            /**
             * Format: date
             * @description Last day of the period (Africa/Tunis), included.
             */
            to: string;
        };
        /** @description The missions of one driver. */
        ResultsReportDriver: {
            /** @description Reason `addressIncorrect`. */
            address_incorrect: components["schemas"]["ReportCount"];
            /** Format: uuid */
            driver_id: string;
            /** @description The other missions, that is a failed pickup or a delivery where a parcel failed or was lost on the road, even when another was handed over. The sum of the six reasons; each of these missions has one reason, that of its last failed parcel. */
            failed: components["schemas"]["ReportCount"];
            /** @description Whether `GET /v1/drivers/{id}` finds this driver. */
            has_page: boolean;
            /** @description No reason of the driver, a parcel was lost on the road. */
            lost: components["schemas"]["ReportCount"];
            /** @description Missions finished with a result in the period, as in `DriversReportCounts`. The sum of `succeeded` and `failed`. */
            missions: components["schemas"]["ReportCount"];
            /** @description Null once the account is closed. */
            name: string | null;
            /** @description Reason `other`. */
            other: components["schemas"]["ReportCount"];
            /** @description Reason `phoneUnreachable`. */
            phone_unreachable: components["schemas"]["ReportCount"];
            /** @description Reason `recipientAbsent` of `FailureReasonCode` (on a pickup, the sender). */
            recipient_absent: components["schemas"]["ReportCount"];
            /** @description Reason `recipientRefused`. */
            recipient_refused: components["schemas"]["ReportCount"];
            /** @description Missions that succeeded, as in `DriversReportCounts`. */
            succeeded: components["schemas"]["ReportCount"];
        };
        /** @description Missions, their results and the reasons of the failures. */
        ResultsReportMissionCounts: {
            /** @description Reason `addressIncorrect`. */
            address_incorrect: components["schemas"]["ReportCount"];
            /** @description The other missions, that is a failed pickup or a delivery where a parcel failed or was lost on the road, even when another was handed over. The sum of the six reasons; each of these missions has one reason, that of its last failed parcel. */
            failed: components["schemas"]["ReportCount"];
            /** @description No reason of the driver, a parcel was lost on the road. */
            lost: components["schemas"]["ReportCount"];
            /** @description Missions finished with a result in the period, as in `DriversReportCounts`. The sum of `succeeded` and `failed`. */
            missions: components["schemas"]["ReportCount"];
            /** @description Reason `other`. */
            other: components["schemas"]["ReportCount"];
            /** @description Reason `phoneUnreachable`. */
            phone_unreachable: components["schemas"]["ReportCount"];
            /** @description Reason `recipientAbsent` of `FailureReasonCode` (on a pickup, the sender). */
            recipient_absent: components["schemas"]["ReportCount"];
            /** @description Reason `recipientRefused`. */
            recipient_refused: components["schemas"]["ReportCount"];
            /** @description Missions that succeeded, as in `DriversReportCounts`. */
            succeeded: components["schemas"]["ReportCount"];
        };
        /** @description The missions of one zone (the pickup zone of a pickup, the delivery zone of a delivery). */
        ResultsReportMissionZone: {
            /** @description Reason `addressIncorrect`. */
            address_incorrect: components["schemas"]["ReportCount"];
            /** @description The other missions, that is a failed pickup or a delivery where a parcel failed or was lost on the road, even when another was handed over. The sum of the six reasons; each of these missions has one reason, that of its last failed parcel. */
            failed: components["schemas"]["ReportCount"];
            /** @description No reason of the driver, a parcel was lost on the road. */
            lost: components["schemas"]["ReportCount"];
            /** @description Missions finished with a result in the period, as in `DriversReportCounts`. The sum of `succeeded` and `failed`. */
            missions: components["schemas"]["ReportCount"];
            /** @description The name in French. */
            name: string | null;
            name_ar: string | null;
            name_en: string | null;
            /** @description Reason `other`. */
            other: components["schemas"]["ReportCount"];
            /** @description Reason `phoneUnreachable`. */
            phone_unreachable: components["schemas"]["ReportCount"];
            /** @description Reason `recipientAbsent` of `FailureReasonCode` (on a pickup, the sender). */
            recipient_absent: components["schemas"]["ReportCount"];
            /** @description Reason `recipientRefused`. */
            recipient_refused: components["schemas"]["ReportCount"];
            /** @description Missions that succeeded, as in `DriversReportCounts`. */
            succeeded: components["schemas"]["ReportCount"];
            /** @description Null for no zone recorded; the three names are then null too. */
            zone_id: string | null;
        };
        /** @description How orders ended. */
        ResultsReportOrderCounts: {
            /** @description Not delivered yet at the time of the read, as in `DelaysReportCounts`. */
            awaited: components["schemas"]["ReportCount"];
            /** @description At least one parcel was handed over and none can be any more. `on_time` plus `late` of `DelaysReportCounts`. */
            delivered: components["schemas"]["ReportCount"];
            /** @description Nothing was or will be handed over (returned or lost). Left out of `DelaysReport`. */
            failed: components["schemas"]["ReportCount"];
            /** @description Orders whose promised time passed in the period. The sum of the three other counts. */
            orders: components["schemas"]["ReportCount"];
        };
        /** @description The orders of one delivery zone. */
        ResultsReportOrderZone: {
            /** @description Not delivered yet at the time of the read, as in `DelaysReportCounts`. */
            awaited: components["schemas"]["ReportCount"];
            /** @description At least one parcel was handed over and none can be any more. `on_time` plus `late` of `DelaysReportCounts`. */
            delivered: components["schemas"]["ReportCount"];
            /** @description Nothing was or will be handed over (returned or lost). Left out of `DelaysReport`. */
            failed: components["schemas"]["ReportCount"];
            /** @description The name in French. */
            name: string | null;
            name_ar: string | null;
            name_en: string | null;
            /** @description Orders whose promised time passed in the period. The sum of the three other counts. */
            orders: components["schemas"]["ReportCount"];
            /** @description Null for no zone recorded; the three names are then null too. */
            zone_id: string | null;
        };
        /** @description R605 (GH-182), ESP-03. What the signed-in private customer owes; the return fees are part of the amount due. */
        ReturnBalance: {
            amount_due_millimes: components["schemas"]["Money"];
            return_balance_millimes: components["schemas"]["Money"];
        };
        /**
         * @description R606. Who caused the return. `none`: the sender, the recipient (a refusal, R607) or nobody; the freight stays due and the return fee is charged. `gofast`: GOFAST is at fault; no return fee, a credit note and a traced refund follow.
         * @enum {string}
         */
        ReturnFault: "none" | "gofast";
        RoleChange: {
            /**
             * Format: date-time
             * @description The instant the role took effect. Null unless `approved`.
             */
            approved_at: string | null;
            /**
             * Format: uuid
             * @description The management account that approved, never the one that asked (CC3). Null unless `approved`.
             */
            approved_by: string | null;
            /** @description The name of that account today. Null unless `approved`, or once the identity is erased (R105). */
            approved_by_name: string | null;
            id: components["schemas"]["ResourceId"];
            /** @description True when the approval also gives access to a new or a disabled account, so the approver sees it. Always true with a null `role_before`. */
            opens_account: boolean;
            /** Format: date-time */
            requested_at: string;
            /** @description The admin account that asked (DR34). */
            requested_by: components["schemas"]["ResourceId"];
            /** @description The name of that account today, so the approver sees who asks; kept when the access is taken away. Null only once the identity is erased (R105). */
            requested_by_name: string | null;
            role_after: components["schemas"]["StaffRole"];
            /** @description The role held when the change was asked for. Null for a new or a disabled account, which holds no right. */
            role_before: components["schemas"]["StaffRole"] | null;
            status: components["schemas"]["RoleChangeStatus"];
            /** Format: email */
            user_email: string | null;
            user_id: components["schemas"]["ResourceId"];
            user_name: string | null;
        };
        RoleChangePage: {
            items: components["schemas"]["RoleChange"][];
            /** @description Pass it as `cursor` for the next page. Null on the last page. */
            next_cursor: string | null;
        };
        /**
         * @description `canceled`: overtaken before the approval, by another role asked for the same person or because the account was disabled.
         * @enum {string}
         */
        RoleChangeStatus: "pending" | "approved" | "canceled";
        Round: {
            driver: components["schemas"]["RoundDriverRef"] | null;
            /** @description False once the day of the round is over (Africa/Tunis). Every write is then refused with `roundOver`. */
            editable: boolean;
            id: components["schemas"]["ResourceId"];
            name: components["schemas"]["RoundName"];
            revision: components["schemas"]["RoundRevision"];
            start_at: components["schemas"]["UtcTimestamp"];
            status: components["schemas"]["RoundStatus"];
            stops: components["schemas"]["RoundStop"][];
        };
        RoundAssignmentCreate: {
            driver_id: components["schemas"]["ResourceId"];
            revision: components["schemas"]["RoundRevision"];
        };
        /** @description An active driver account judged for the `waiting` stops of a round, all together. */
        RoundDriver: {
            active_missions: number;
            driver_id: components["schemas"]["ResourceId"];
            /** @description True when `refusals` is empty. R304 is judged here stop by stop; the total of the round is judged when it is given, so an eligible driver can still be refused with `cashCeiling`. */
            eligible: boolean;
            name: string;
            on_duty: boolean;
            phone: components["schemas"]["PhoneE164"];
            /** @description Why not, one row per reason, with how many of the waiting stops it blocks. Never `positionLost` or `callOnly` (the dispatcher calls the driver). */
            refusals: components["schemas"]["RoundDriverRefusal"][];
            vehicle_kind: components["schemas"]["VehicleKind"] | null;
        };
        RoundDriverList: {
            /** @description The eligible ones first, then on duty, then fewest missions, then name. */
            items: components["schemas"]["RoundDriver"][];
        };
        RoundDriverRef: {
            driver_id: components["schemas"]["ResourceId"];
            name: string;
            vehicle_kind: components["schemas"]["VehicleKind"] | null;
        };
        RoundDriverRefusal: {
            reason: components["schemas"]["DispatchDriverReason"];
            stop_count: number;
        };
        /** @description The open round an order is in, for the dispatch queue. */
        RoundLabel: {
            id: components["schemas"]["ResourceId"];
            name: components["schemas"]["RoundName"];
            start_at: components["schemas"]["UtcTimestamp"];
        };
        RoundList: {
            /**
             * Format: date
             * @description The day answered, in Africa/Tunis.
             */
            day: string;
            /** @description By start, then name. */
            items: components["schemas"]["RoundSummary"][];
        };
        /** @description The name the dispatcher gives, "Lac" for example. Not unique. Never a customer's personal data. */
        RoundName: string;
        /** @description Goes up by one at every change of the round by staff. A write with an old one is refused (`roundChanged`). */
        RoundRevision: number;
        /**
         * @description Worked out from the stops, never stored. `unassigned`: no driver yet ("Sans livreur"). `planned`: given to a driver, nothing started. `inProgress`: at least one stop is `arrived`, `done` or `failed` and one is still to do. `done`: the round has a driver and no stop is left to do.
         * @enum {string}
         */
        RoundStatus: "unassigned" | "planned" | "inProgress" | "done";
        RoundStop: {
            /** @description The sender for a pickup, the recipient for a delivery. Staff only. */
            contact_name: string;
            /** @description When the mission of the stop ended, for `done` and `failed`; else null. */
            ended_at: components["schemas"]["UtcTimestamp"] | null;
            leg: components["schemas"]["MissionKind"];
            order_id: components["schemas"]["ResourceId"];
            parcel_count: number;
            /** @description Where the driver goes, the sender's address for a pickup and the recipient's for a delivery. */
            place: components["schemas"]["MapStop"];
            state: components["schemas"]["RoundStopState"];
            tracking_number: components["schemas"]["TrackingNumber"];
            /** @description The slot of the leg. On a new delivery try, the one the recipient picked (R503). Null when a delivery has none. */
            window: components["schemas"]["RoundWindow"] | null;
        };
        RoundStopRef: {
            leg: components["schemas"]["MissionKind"];
            order_id: components["schemas"]["ResourceId"];
        };
        /**
         * @description Where a stop stands. `waiting`: the order waits for a driver for this leg. `accepted`, `arrived`: the mission of the stop. `done`: the mission ended with its result (parcels picked up, or all handed over). `failed`: it ended without it (failed pickup, a parcel not delivered or lost). `gone`: the stop has no mission in this round and the order no longer waits (given to a driver outside the round, canceled, lost).
         * @enum {string}
         */
        RoundStopState: "waiting" | "accepted" | "arrived" | "done" | "failed" | "gone";
        RoundSummary: {
            /** @description The stops `done`. A `failed` stop is not one. */
            done_count: number;
            driver: components["schemas"]["RoundDriverRef"] | null;
            id: components["schemas"]["ResourceId"];
            name: components["schemas"]["RoundName"];
            start_at: components["schemas"]["UtcTimestamp"];
            status: components["schemas"]["RoundStatus"];
            /** @description Every stop but those `gone`. */
            stop_count: number;
            /** @description The stops `waiting`, which `POST /v1/rounds/{id}/driver` would give. */
            waiting_count: number;
        };
        RoundUpdate: {
            name: components["schemas"]["RoundName"];
            revision: components["schemas"]["RoundRevision"];
            start_at: components["schemas"]["UtcTimestamp"];
            stops: components["schemas"]["RoundStopRef"][];
        };
        RoundWindow: {
            end_at: components["schemas"]["UtcTimestamp"];
            start_at: components["schemas"]["UtcTimestamp"];
        };
        /** @description What the dispatcher decides about a round; the stops are in the order of the round. */
        RoundWrite: {
            name: components["schemas"]["RoundName"];
            /** @description The planned start. Its day in Africa/Tunis is the day of the round. */
            start_at: components["schemas"]["UtcTimestamp"];
            /** @description The same order and leg twice is a 400. 50 is PROVISIONAL. */
            stops: components["schemas"]["RoundStopRef"][];
        };
        /** @description The body of a RULE_REFUSED answer. The code is fixed by the status. */
        RuleRefusedBody: {
            error: components["schemas"]["ErrorInfo"] & {
                /** @constant */
                code?: "RULE_REFUSED";
            };
        };
        /** @description The body of a SAME_ACTOR answer (technique-api.md:65): the person validates their own work. Only the four-eyes steps answer it, through the response `AccessDeniedOrSameActor`. */
        SameActorBody: {
            error: components["schemas"]["ErrorInfo"] & {
                /** @constant */
                code?: "SAME_ACTOR";
            };
        };
        SavedAddress: {
            id: components["schemas"]["ResourceId"];
            label: string;
            landmark: string;
            /** @description The map pin kept with the address, null when none. */
            pin: components["schemas"]["Pin"] | null;
            text: string;
        };
        SavedAddressInput: {
            label: string;
            /** @default  */
            landmark: string;
            /** @description The map pin (CMD-02). A value replaces the stored pin; null removes it. When omitted, the stored pin is kept only if the address text (`text`, trimmed) is unchanged, otherwise it is removed (R209). On a new row, omitted means none. */
            pin?: components["schemas"]["Pin"] | null;
            text: string;
        };
        SavedRecipient: {
            address: string;
            id: components["schemas"]["ResourceId"];
            landmark: string;
            /** @description R903. The language of the SMS and the link this recipient gets. */
            locale: components["schemas"]["Locale"];
            name: string;
            phone: components["schemas"]["PhoneE164"];
            /** @description The map pin kept with the address, null when none. */
            pin: components["schemas"]["Pin"] | null;
        };
        SavedRecipientInput: {
            address: string;
            /** @default  */
            landmark: string;
            locale?: components["schemas"]["Locale"];
            name: string;
            phone: components["schemas"]["PhoneE164"];
            /** @description The map pin (CMD-02). A value replaces the stored pin; null removes it. When omitted, the stored pin is kept only if the address text (`address`, trimmed) is unchanged, otherwise it is removed (R209). On a new row, omitted means none. */
            pin?: components["schemas"]["Pin"] | null;
        };
        /** @description Prices, cut-off times, limits and fees are null until GOFAST sets them; the pages then show the placeholder ([PRIX], [HEURE], [LIMITE], [TARIF]). Nothing is invented. */
        ServiceCatalog: {
            extras: {
                /** @enum {string} */
                code: "fragile" | "declaredValue" | "retry" | "return" | "failedPickup";
                fee_millimes: components["schemas"]["Money"] | null;
            }[];
            offers: {
                code: components["schemas"]["ServiceCode"];
                /** @description Local time of day, HH:MM, Africa/Tunis. */
                cutoff_time: string | null;
                from_price_millimes: components["schemas"]["Money"] | null;
                /** @description Added per parcel when the customer asks for GOFAST packaging. Null while not set. */
                packaging_price_millimes: components["schemas"]["Money"] | null;
            }[];
            parcel_types: {
                code: components["schemas"]["ParcelTypeCode"];
                limit: string | null;
            }[];
            /** @description The active délégations, for the picker. Never a polygon. */
            zones: {
                governorate: string;
                /** @description The governorate name in Arabic (the names of packages/i18n, order.address.governorates). */
                governorate_ar: string;
                /** @description The governorate name in English (the names of packages/i18n, order.address.governorates). */
                governorate_en: string;
                id: components["schemas"]["ResourceId"];
                /** @description The name in French, the one a zone check and a quote return. */
                name: string;
                /** @description The name in Arabic (OpenStreetMap name:ar). */
                name_ar: string;
                /** @description The name in English (OpenStreetMap name:en, else the French name). */
                name_en: string;
            }[];
        };
        /** @enum {string} */
        ServiceCode: "express" | "standard" | "scheduled";
        Setting: {
            /**
             * Format: date-time
             * @description The last approved change. Null while the setting has the value that came with the platform.
             */
            changed_at: string | null;
            /**
             * Format: uuid
             * @description The management account that approved it. Null with `changed_at`.
             */
            changed_by: string | null;
            /** @description The highest value that may be asked for. A technical bound. */
            maximum: number;
            /** @description The lowest value that may be asked for. A technical bound. */
            minimum: number;
            /** @description True when null (rule off) may be asked for. */
            nullable: boolean;
            setting: components["schemas"]["SettingName"];
            unit: components["schemas"]["SettingUnit"];
            /** @description The value in force now. */
            value: components["schemas"]["SettingValue"];
        };
        SettingChange: {
            /**
             * Format: date-time
             * @description The instant the value took effect. Null while `pending`.
             */
            approved_at: string | null;
            /**
             * Format: uuid
             * @description The management account that approved, never the one that asked (CC3). Null while `pending`.
             */
            approved_by: string | null;
            /** @description The name of that account today. Null while `pending`, or once the identity is erased (R105). */
            approved_by_name: string | null;
            /**
             * Format: uuid
             * @description The company of that contract, else null.
             */
            company_id: string | null;
            /** @description The company's legal name at the time of the read, else null. */
            company_name: string | null;
            /**
             * Format: uuid
             * @description The contract of a `credit_limit_millimes` change, else null.
             */
            contract_id: string | null;
            id: components["schemas"]["ResourceId"];
            /** @description True for a `pending` change that can never be approved: another change of the same setting (or contract) was approved after this request, the value in force is not `value_before`, or the contract is no longer approved. It stays outdated when the value later comes back. Always false once approved. It does not show the case of the two confirmation delays (R210): an approval that would not keep Express strictly sooner answers 409 `outdated` while this is false, and can succeed later if the other delay changes again. */
            outdated: boolean;
            /** Format: date-time */
            requested_at: string;
            /** @description The admin account that asked (DR34). */
            requested_by: components["schemas"]["ResourceId"];
            /** @description The name of that account today, so the approver sees who asks (CC3); kept when the access is taken away. Null only once the identity is erased (R105). */
            requested_by_name: string | null;
            setting: components["schemas"]["SettingChangeName"];
            status: components["schemas"]["SettingChangeStatus"];
            unit: components["schemas"]["SettingUnit"];
            /** @description The value asked for. */
            value_after: components["schemas"]["SettingValue"];
            /** @description The value in force when the change was asked for. */
            value_before: components["schemas"]["SettingValue"];
        };
        SettingChangeCreate: {
            /**
             * Format: uuid
             * @description The merchant contract, for `credit_limit_millimes` only. Absent or null for a setting of the platform.
             */
            contract_id?: string | null;
            setting: components["schemas"]["SettingChangeName"];
            value: components["schemas"]["SettingValue"];
        };
        /** @description What a change is about. A setting of the platform, a value of a surcharge, or `credit_limit_millimes`, the credit ceiling of one merchant contract (R211). */
        SettingChangeName: components["schemas"]["SettingName"] | components["schemas"]["SurchargeSettingName"] | "credit_limit_millimes";
        SettingChangePage: {
            items: components["schemas"]["SettingChange"][];
            /** @description Pass it as `cursor` for the next page. Null on the last page. */
            next_cursor: string | null;
        };
        /**
         * @description `pending` changes nothing. `approved` is in force. There is no refusal and no withdrawal (provisional, ADM3): a request that is not approved has no effect, and `outdated` says when it can no longer be approved.
         * @enum {string}
         */
        SettingChangeStatus: "pending" | "approved";
        SettingList: {
            /** @description Every setting, once, in the order of `SettingName`. No pagination. */
            items: components["schemas"]["Setting"][];
        };
        /**
         * @description One setting of the platform. Cash: `cash_ceiling_b2b_millimes` and `cash_ceiling_b2c_millimes` (R304, the cash one driver may hold for merchants and for individuals), `cash_warn_percent` (R701, the share of the ceiling that warns), `cash_handover_cutoff_hour` (R304, the hour in Africa/Tunis, the day after, when a handover is late), `cash_answer_hours` (48 at first, the hours a driver has to answer a cash count with a gap before it is settled without them). Risk: `auto_confirm_max_millimes` (an order above it waits for a manual confirmation), `auto_confirm_refusals_count` and `auto_confirm_refusals_days` (R209, BO-05, PROVISIONAL: a customer with that many orders refused by the recipient in that many days waits for a manual confirmation; a null count turns the check off), `mission_offer_seconds` and `mission_refusals_alert` (R303), `driver_presence_seconds` (R302), `proof_distance_alert_m` (R403), `driver_alerts_escalate_count` and `driver_alerts_window_hours` (R404). Delivery promise (SUI-01): `promise_express_hours` (hours after the pickup) and `promise_standard_days` (the midnight in Africa/Tunis that many days after the day of the pickup). Confirmation (R210, 15 and 60 minutes at first): `confirm_alert_express_minutes` and `confirm_alert_standard_minutes` (every service other than Express), the minutes an order may stay `received` before the agents are alerted. Express is always strictly sooner: a request that would break this with the other value in force is refused (`VALIDATION_FAILED`, field `value`, reason `invalid`), and an approval that would break it, because the other value changed since the request, is refused (`STATE_CONFLICT`, reason `outdated`). VAT and stamp are not in the list: they wait for the accountant's written answer (reponses-gofast.md). The accounting rights of DR34 come with the staff accounts (ADM5). Fees (RA3, BO-13), 0 to 100000000 millimes, 0 is free: `cancel_fee_millimes` (R212), `retry_fee_millimes` (R504, a new delivery attempt), `return_fee_millimes` (R504, one returned parcel) and `travel_fee_millimes` (R505, a pickup made impossible by the customer). A new attempt, a return and a travel fee keep the amount the customer was shown: the quote holds them (`Quote.announced_fees`) and the order takes them from the quote, or, without one, from the settings at its creation. The cancel fee is the setting at the cancel, and the cancel is refused when it is not the amount the customer saw. Dispatch (BO-15): `auto_dispatch_lead_minutes`, 0 to 1440. Null, the value the platform comes with, switches automatic dispatch off. A number switches it on: an order is first offered that many minutes before its window starts. Documents (GES-02), in months, 1 to 1200: `document_order_months`, `document_customer_months`, `document_contract_months`, `document_driver_months` and `document_vehicle_months`, how long an uploaded document of that kind is kept after its upload, or after the end of its expiry date when that is later; then it is erased. All null at first: the periods are not decided, and while a value is null nothing of that kind is erased.
         * @enum {string}
         */
        SettingName: "cash_ceiling_b2b_millimes" | "cash_ceiling_b2c_millimes" | "cash_warn_percent" | "cash_handover_cutoff_hour" | "cash_answer_hours" | "auto_confirm_max_millimes" | "auto_confirm_refusals_count" | "auto_confirm_refusals_days" | "mission_offer_seconds" | "mission_refusals_alert" | "driver_presence_seconds" | "proof_distance_alert_m" | "driver_alerts_escalate_count" | "driver_alerts_window_hours" | "promise_express_hours" | "promise_standard_days" | "confirm_alert_express_minutes" | "confirm_alert_standard_minutes" | "cancel_fee_millimes" | "retry_fee_millimes" | "return_fee_millimes" | "travel_fee_millimes" | "auto_dispatch_lead_minutes" | "document_order_months" | "document_customer_months" | "document_contract_months" | "document_driver_months" | "document_vehicle_months";
        /**
         * @description What the integer counts. `hour` is an hour of the day (0 to 23) in Africa/Tunis; `hours`, `days`, `minutes` and `months` are durations.
         * @enum {string}
         */
        SettingUnit: "millimes" | "percent" | "hour" | "seconds" | "count" | "meters" | "hours" | "days" | "minutes" | "months";
        /** @description A whole number in the unit of the setting. Money is in millimes. Null switches the rule off, for a `nullable` setting only. */
        SettingValue: number | null;
        SignInRequest: {
            /** @description A phone number or an e-mail address. */
            identifier: string;
            /** Format: password */
            password: string;
        };
        SignUpRequest: {
            /** Format: email */
            email?: string | null;
            /** @enum {string} */
            kind: "customer" | "merchant";
            locale: components["schemas"]["Locale"];
            name: string;
            /**
             * Format: password
             * @description The minimum length is checked from the settings; a short one gives RULE_REFUSED `passwordTooShort`.
             */
            password: string;
            phone: components["schemas"]["PhoneE164"];
            phone_check_id: components["schemas"]["PhoneCheckId"];
            /** @constant */
            terms_accepted: true;
        };
        /** @description LIV-07, R401. A driver's request for an agent to validate a delivery by phone, as staff see it. */
        StaffAgentValidation: {
            driver_name: string | null;
            /** @description True when the request can be validated now. */
            open: boolean;
            request_id: components["schemas"]["ResourceId"];
            requested_at: components["schemas"]["UtcTimestamp"];
            /** @description When the driver's verified proof used the validation; null until then. */
            used_at: components["schemas"]["UtcTimestamp"] | null;
            /** @description Null until an agent validates. */
            validated_at: components["schemas"]["UtcTimestamp"] | null;
            /** @description Who validated. Null until then. Never sent to a customer. */
            validated_by_name: string | null;
        };
        StaffAlert: {
            /** Format: date-time */
            created_at: string;
            /** @description The invoice or credit note of a `ttnRejected`, `ttnCreditNoteRejected` or `ttnDuplicate` alert; null for the other kinds. */
            document_number?: string | null;
            /** @description The driver concerned, if any. */
            driver: components["schemas"]["StaffAlertPerson"] | null;
            /**
             * Format: date-time
             * @description When it was handled; null while it is open.
             */
            handled_at: string | null;
            /** @description The person who marked it handled. Null while it is open, and null on a handled alert that the server closed itself. */
            handled_by: components["schemas"]["StaffAlertPerson"] | null;
            id: components["schemas"]["ResourceId"];
            kind: components["schemas"]["StaffAlertKind"];
            /**
             * Format: uuid
             * @description The order concerned, if any (the order itself, or the order of the parcel the alert is about).
             */
            order_id: string | null;
            /**
             * @description The role the alert is for.
             * @enum {string}
             */
            recipient_role: "agent" | "operations" | "logistics" | "customer_service" | "accountant" | "management";
            /** @description The rule of regles.md that raised it, for example `R303`. */
            rule: string;
            state: components["schemas"]["StaffAlertState"];
            /** @description The claim of a `claimAnswerLate` alert (R804); null for the other kinds. */
            ticket_ref?: string | null;
            /** @description The number of that order. */
            tracking_number: string | null;
            /** @description The paper of a `vehiclePaperEnding` alert (GES-03); null for the other kinds. */
            vehicle_paper?: components["schemas"]["VehiclePaperAlert"] | null;
        };
        /**
         * @description What the alert is about, and the rule that raises it. Logistics: `missionRefusals` (R303, repeated refusals or expiries of one order), `noDriverFound` (R303, BO-15, PROVISIONAL: automatic dispatch has found no driver for an order for 10 minutes), `ceilingWarn` (R701, a driver's cash near the ceiling), `cashCeiling` and `cashNotRemitted` (R304), `vehiclePaperEnding` (GES-03, R302: the insurance or the inspection of a vehicle ends in 30 days or less, then again in 7 days or less; the alert names the vehicle and the paper in `vehicle_paper`). Agent: `proofFar` (R403, a hand-over far from the address), `proofCodeRepeated` (R401), `proofRejected` (R402), `proofStateChanged` (R407), `proofMissing` (R407: the driver reached the recipient long ago and the server still has no proof and no failed delivery for a parcel), `confirmationWaiting` (R210: an order waits too long for its confirmation, sooner for Express), `attemptsExhausted` (R501: a delivery failed for the last time allowed, the parcel must go back to the sender), `agentValidationRequested` (R401: a driver asks an agent to validate a delivery by phone; it is not a fault of the driver and does not count for R404), `weightPriceWaiting` (R208, BO-08, PROVISIONAL: the merchant refused the price asked after weighing, or left it without an answer for too long, so the delivery stays blocked). Operations: `driverAlertsRepeated` and `proofTampered` (R404). Accountant: `cashGap`, `cashCollectionGap` (R703), `ttnDown` (R604, TTN cannot be reached: the invoices wait and are sent later) and `ttnRejected` (PROVISIONAL (INV8), from FIN-03 and R602: TTN refused one invoice; the alert names its order, its invoice is in the details), `ttnCreditNoteRejected` (the same for a credit note) and `ttnDuplicate` (R604, PROVISIONAL (RA10): TTN says it already has an invoice or credit note and cannot give it back; it is not sent again, the accountant checks with TTN). Management: `cashEscalated` (R704). Customer service: `claimAnswerLate` (R804, BO-16: the customer of a claim has waited 48 h or more for an answer; the alert names the claim in `ticket_ref`. PROVISIONAL (XB2): the recipient role, and one alert per wait).
         * @enum {string}
         */
        StaffAlertKind: "missionRefusals" | "ceilingWarn" | "cashCeiling" | "cashNotRemitted" | "cashGap" | "cashCollectionGap" | "cashEscalated" | "proofFar" | "proofCodeRepeated" | "proofRejected" | "proofTampered" | "proofStateChanged" | "proofMissing" | "driverAlertsRepeated" | "ttnDown" | "ttnRejected" | "ttnCreditNoteRejected" | "ttnDuplicate" | "confirmationWaiting" | "attemptsExhausted" | "agentValidationRequested" | "weightPriceWaiting" | "noDriverFound" | "claimAnswerLate" | "vehiclePaperEnding";
        StaffAlertList: {
            items: components["schemas"]["StaffAlert"][];
            /** @description Pass it as `cursor` for the next page. Null on the last page. */
            next_cursor: string | null;
            /** @description All the open alerts of the caller's role, whatever the filters of this page (the number on the bell). */
            open_count: number;
        };
        StaffAlertPerson: {
            id: components["schemas"]["ResourceId"];
            name: string;
        };
        /**
         * @description `open` until somebody of the role marks it handled, or the server sees that the thing it is about is settled (for example the order of a `confirmationWaiting` was confirmed).
         * @enum {string}
         */
        StaffAlertState: "open" | "handled";
        StaffAlertUpdate: {
            /** @description True marks the alert handled, false opens it again. */
            handled: boolean;
        };
        /** @description The last invitation, while it has not been accepted. The link itself is never in an answer. */
        StaffInvitation: {
            /**
             * Format: date-time
             * @description After this instant the link no longer works and the admin sends another (`resendStaffInvitation`).
             */
            expires_at: string;
            /** Format: date-time */
            sent_at: string;
        };
        StaffInvitationAccept: {
            /** @description The 6 digits the authenticator app shows for the secret of `openStaffInvitation`. */
            code: string;
            /**
             * Format: password
             * @description The minimum length is checked from the settings; a short one gives RULE_REFUSED `passwordTooShort`.
             */
            password: string;
            token: components["schemas"]["StaffInvitationToken"];
        };
        StaffInvitationOpen: {
            token: components["schemas"]["StaffInvitationToken"];
        };
        StaffInvitationSetup: {
            /** Format: email */
            email: string;
            /** Format: date-time */
            expires_at: string;
            name: string | null;
            /** @description What the page draws as a QR code for the authenticator app. */
            otpauth_uri: string;
            role: components["schemas"]["StaffRole"];
            /** @description The same secret in base32, to type by hand. */
            secret: string;
        };
        /** @description The secret of the link in the invitation e-mail. Sent in the body, never in a URL the server sees. */
        StaffInvitationToken: string;
        /** @description R3, B2 (26a). A staff member's free-text reason, stored as the note of the event (`reason_note`), never shown to the customer or the recipient (R405). 1 to 500 characters: a technical cap, not a business value (RV-07); a NUL character answers 400 VALIDATION_FAILED (RV-22). */
        StaffReason: string;
        /**
         * @description ADM5 (DR33, #227). The role of a member of the internal teams, one per person, as the columns of "Rôles et droits" name them: Direction, Responsable des opérations, Agent de commandes, Responsable logistique, Service client, Comptable, Caissier, Administrateur, Gestionnaire RH (`hr`; the documents routes, DR31, are open to it; its HR files, DR36, are L2). A driver is not here: a driver has a profile and signs in to the driver app.
         * @enum {string}
         */
        StaffRole: "management" | "operations" | "agent" | "logistics" | "customer_service" | "accountant" | "cashier" | "admin" | "hr";
        /** @description The back-office sign-in (T60): the e-mail or phone, the password and the 6 digits of the authenticator app. */
        StaffSignInRequest: {
            /** @description The 6 digits of the authenticator app (TOTP, 30 s). */
            code: string;
            /** @description The staff member's e-mail address or phone number. */
            identifier: string;
            /** Format: password */
            password: string;
        };
        StaffTicket: {
            /**
             * Format: date-time
             * @description As in TicketQueueItem.
             */
            answer_due_at: string | null;
            assignee: components["schemas"]["TicketStaffRef"] | null;
            /** @description Whether the caller may write on this claim now. False for the roles that only read, for an agent when someone else has it, and once it is archived. */
            can_act: boolean;
            /** @description As in TicketQueueItem. */
            category: string;
            /** @description Who wrote a contact request; null for a claim. */
            contact: components["schemas"]["StaffTicketContact"] | null;
            /** Format: date-time */
            created_at: string;
            /** @description Null for a contact request, and for the roles that do not read credit notes (DR25: Agent and Logistique). Optional only until the API sends it (BOR3). */
            credit?: components["schemas"]["StaffTicketCredit"] | null;
            /** @description Null for a contact request. */
            customer: components["schemas"]["StaffTicketCustomer"] | null;
            /**
             * Format: date
             * @description R801. The day the damage or the loss was found, in Tunis, as stated at the opening. Null for another category, for a claim older than this field, and for one that staff moved to `damage` or `loss`.
             */
            found_on: string | null;
            /** @description HH:MM, Africa/Tunis; null when it was not given. */
            found_time: string | null;
            /** @description Why staff took it after the delay. The customer never sees it. */
            late_reason: string | null;
            /** @description Oldest first, internal notes included. */
            messages: components["schemas"]["StaffTicketMessage"][];
            /** @description Null for a contact request with no known order. */
            order: components["schemas"]["StaffTicketOrder"] | null;
            priority: components["schemas"]["TicketPriority"];
            ref: components["schemas"]["TicketRef"];
            /**
             * Format: date-time
             * @description While the claim is resolved, the end of the 30 days of R804; otherwise null.
             */
            reopenable_until: string | null;
            /**
             * Format: date-time
             * @description R801, for `damage` and `loss`: until when it could be reported, 48 hours after the latest of the stated finding, the last delivery and, for a loss, its validation by GOFAST. The claim is late when `created_at` is after it. Null when there is no date to count from.
             */
            report_due_at: string | null;
            state: components["schemas"]["ClaimState"];
            /** Format: date-time */
            updated_at: string;
        };
        StaffTicketContact: {
            email: string;
            /** @description That file, read with getTicketAttachment; null when the request had none. */
            file: components["schemas"]["StaffTicketContactFile"] | null;
            /** @description A file came with the request. */
            has_file: boolean;
            name: string;
            phone: components["schemas"]["PhoneE164"];
            /** @enum {string} */
            request_type: "question" | "quote" | "claim";
            /** @description As the person wrote it. */
            tracking_code: string | null;
        };
        StaffTicketContactFile: {
            /** @enum {string} */
            content_type: "image/jpeg" | "image/png" | "image/webp" | "application/pdf";
            id: components["schemas"]["ResourceId"];
            /** @description `<ref>.<ext>`: the form does not keep the sender's name. */
            name: string;
            size_bytes: number;
            /**
             * @description `unscanned` until a handler opens it (it is scanned then); `infected` files are refused and erased.
             * @enum {string}
             */
            state: "unscanned" | "clean" | "infected";
        };
        /** @description BOR3 (R802, R803, A16 "Geste commercial"): what customer service needs to propose a credit note from the claim (`proposeCreditNote` with `ticket_ref`). The most that can be proposed on an invoice is the lower of `left_millimes` and its `creditable_millimes`. A credit note corrects an invoice (R602), so it never exceeds it, whatever the declared value (Helmi, 22 Dec 2026). */
        StaffTicketCredit: {
            /** @description R802: the declared value of the order, 0 included; 100 DT when none was declared (null; reponses-gofast.md). */
            cap_millimes: components["schemas"]["Money"];
            /** @description The credit notes proposed from this claim only, oldest first. Another claim of the same order has its own. */
            credit_notes: components["schemas"]["StaffTicketCreditNote"][];
            /** @description The invoices with a line of this order, oldest first. Empty while the order is not invoiced; there is then nothing to correct. */
            invoices: components["schemas"]["StaffTicketCreditInvoice"][];
            /** @description The cap less every credit note proposed from ANY claim on this order, so it can be lower than the cap less `credit_notes` below. 0 when nothing is left. */
            left_millimes: components["schemas"]["Money"];
        };
        StaffTicketCreditInvoice: {
            /** @description The invoice's total less every credit note of it, proposed, approved or issued. 0 when nothing is left. */
            creditable_millimes: components["schemas"]["Money"];
            id: components["schemas"]["ResourceId"];
            number: string;
        };
        StaffTicketCreditNote: {
            id: components["schemas"]["ResourceId"];
            invoice_id: components["schemas"]["ResourceId"];
            invoice_number: string;
            /** @description Null until the credit note is issued. */
            number: string | null;
            proposed_at: components["schemas"]["UtcTimestamp"];
            status: components["schemas"]["CreditNoteStatus"];
            total_millimes: components["schemas"]["Money"];
        };
        StaffTicketCustomer: {
            /**
             * @description The language to answer in.
             * @enum {string}
             */
            locale: "fr" | "ar" | "en";
            name: string | null;
            /** @description The phone of the account that owns the order, or of the member who opened the claim. Null for a closed account, and always for Direction, Logistique and Comptable, who only read claims. */
            phone: string | null;
        };
        StaffTicketMessage: {
            /** @description In the order they were sent. Empty when none. */
            attachments: components["schemas"]["TicketAttachment"][];
            /**
             * @description `contact` is the text of a contact request, written with no account.
             * @enum {string}
             */
            author: "client" | "staff" | "contact";
            author_name: string | null;
            body: string;
            /** Format: date-time */
            created_at: string;
            id: components["schemas"]["ResourceId"];
            /** @description `true` for a note the customer never sees (T30). */
            internal: boolean;
        };
        /** @description The order as the claim needs it, the same for every reader of the claim. PROVISIONAL: Direction and Comptable have no order file (DR03), but the letter V of DR21 is read as covering these few facts. */
        StaffTicketOrder: {
            code: components["schemas"]["TrackingNumber"];
            /** @description Null when none was declared (the flat cap of R802 then applies). */
            declared_value_millimes: components["schemas"]["Money"] | null;
            /**
             * Format: date-time
             * @description When a parcel was last delivered, for the 48 hours of R801; null when none was.
             */
            delivered_at: string | null;
            /** @description The driver of the last mission a driver accepted and that staff did not take back from them (`driverRemoved`); null when none was. */
            driver_name: string | null;
            id: components["schemas"]["ResourceId"];
            /** @description The state of the order. */
            status: string;
        };
        StaffUser: {
            /** Format: date-time */
            created_at: string;
            /** Format: email */
            email: string | null;
            id: components["schemas"]["ResourceId"];
            invitation: components["schemas"]["StaffInvitation"] | null;
            /**
             * Format: date-time
             * @description The last back-office sign-in. Null when there is none since this field exists.
             */
            last_sign_in_at: string | null;
            name: string | null;
            /** @description The request that waits for management, else null. */
            pending_role_change: components["schemas"]["RoleChange"] | null;
            /** @description The role held. While `awaiting_approval` it is the role asked for, and while `disabled` the last one; neither gives a right. */
            role: components["schemas"]["StaffRole"];
            status: components["schemas"]["StaffUserStatus"];
            two_factor: components["schemas"]["TwoFactorState"];
        };
        StaffUserCreate: {
            /**
             * Format: email
             * @description The professional address. The invitation goes there and the person signs in with it. It cannot be changed later.
             */
            email: string;
            /** @description The language of the invitation and of the account. `fr` when absent (R901). */
            locale?: components["schemas"]["Locale"];
            name: string;
            role: components["schemas"]["StaffRole"];
        };
        StaffUserPage: {
            items: components["schemas"]["StaffUser"][];
            /** @description Pass it as `cursor` for the next page. Null on the last page. */
            next_cursor: string | null;
        };
        /**
         * @description `awaiting_approval`: no access and no e-mail sent until management approves the role (`approveRoleChange`). `invited`: the account is open but the person has not finished the invitation. `active`: can sign in. `disabled`: access taken away by an admin; the name and the history stay.
         * @enum {string}
         */
        StaffUserStatus: "awaiting_approval" | "invited" | "active" | "disabled";
        StaffUserUpdate: {
            /** @description False takes the access away at once and ends the sessions. True gives it back. */
            active?: boolean;
            name?: string;
            role?: components["schemas"]["StaffRole"];
        };
        /** @description The body of a STATE_CONFLICT answer. The code is fixed by the status. */
        StateConflictBody: {
            error: components["schemas"]["ErrorInfo"] & {
                /** @constant */
                code?: "STATE_CONFLICT";
            };
        };
        /** @description One surcharge as staff read it. The amount, the ceiling and the night hours are null until GOFAST gives them ([PRIX], [PLAFOND], [HEURE]); they change by request and approval (`createSettingChange`, `SurchargeSettingName`). */
        Surcharge: {
            /** @description Switched on. Never true while a value of the surcharge is missing. `rain` and `demand` are then in every new price; `night` is in the price of an order whose pickup slot starts in the night hours. */
            active: boolean;
            /** @description What it adds once to an order. A price takes the ceiling instead when the ceiling is lower. */
            amount_millimes: components["schemas"]["Money"] | null;
            /** @description The most it may add to an order (R207). */
            ceiling_millimes: components["schemas"]["Money"] | null;
            code: components["schemas"]["SurchargeCode"];
            /** @description `night` only, else null. The night ends when this hour starts. An end before the start is the next morning; equal hours are no night at all. */
            end_hour: number | null;
            /** @description `night` only, else null. The night starts at this hour in Africa/Tunis. */
            start_hour: number | null;
        };
        /**
         * @description The name of a surcharge (R207). The apps show it in the language of the reader.
         * @enum {string}
         */
        SurchargeCode: "night" | "rain" | "demand";
        SurchargeList: {
            /** @description The three surcharges, once each, in the order of `SurchargeCode`. No pagination. */
            items: components["schemas"]["Surcharge"][];
        };
        /**
         * @description ADM4 (CMD-04, R207). The amount and the ceiling of each surcharge, and the night hours in Africa/Tunis. The values in force are in `listSurcharges`, not in `listSettings`. Technical bounds: 1 to 100000000 millimes, hours 0 to 23. Null until GOFAST gives them; once set, a value is never null again (switch the surcharge off instead, `updateSurcharge`).
         * @enum {string}
         */
        SurchargeSettingName: "night_surcharge_millimes" | "night_ceiling_millimes" | "night_start_hour" | "night_end_hour" | "rain_surcharge_millimes" | "rain_ceiling_millimes" | "demand_surcharge_millimes" | "demand_ceiling_millimes";
        SurchargeSwitch: {
            active: boolean;
        };
        TeamInvite: {
            /**
             * Format: email
             * @default null
             */
            email: string | null;
            name: string;
            phone: components["schemas"]["PhoneE164"];
            role: components["schemas"]["TeamRole"];
        };
        TeamMember: {
            account_id: components["schemas"]["ResourceId"];
            /** Format: email */
            email: string | null;
            /** Format: date-time */
            joined_at: string;
            name: string | null;
            /** @description False while the person has no password: an invited person who has not chosen one yet (they do it with the reset flow on their phone, `createPasswordReset`), or a person who signs in with Google only. */
            password_set: boolean;
            phone: components["schemas"]["PhoneE164"];
            role: components["schemas"]["TeamRole"];
        };
        TeamMemberChange: {
            role: components["schemas"]["TeamRole"];
        };
        /**
         * @description MER6 (PRO-01). The role of a person inside a merchant company. The cahier does not detail the roles (regles.md:193, `company_members` has only a `role` field); the two values follow the P07 mockup ("Administratrice", "Utilisateur") and `Me.role`. PROVISIONAL (team choice, MER6): an `admin` manages the team and the pickup points (EX12), a `user` reads them and orders. The person who signed the company up is `admin`.
         * @enum {string}
         */
        TeamRole: "admin" | "user";
        TicketAssignee: {
            id: components["schemas"]["ResourceId"];
            /** @description Null when the account has no name. */
            name: string | null;
            /**
             * @description The role that lets this person handle claims.
             * @enum {string}
             */
            role: "agent" | "operations" | "customer_service" | "admin";
        };
        /** @description A file of a claim message, scanned (ClamAV) before it was stored. */
        TicketAttachment: {
            /**
             * @description Read from the first bytes of the file.
             * @enum {string}
             */
            content_type: "image/jpeg" | "image/png" | "image/webp" | "application/pdf";
            id: components["schemas"]["ResourceId"];
            /** @description The name to show and to save under, cleaned; at most 100 characters. */
            name: string;
            size_bytes: number;
        };
        /** @description A `multipart/form-data` body with one file part named `file`. */
        TicketAttachmentInput: {
            /** Format: binary */
            file: string;
        };
        TicketCreated: {
            ref: components["schemas"]["TicketRef"];
        };
        TicketDetail: {
            category: string;
            /** Format: date-time */
            created_at: string;
            /**
             * Format: date
             * @description R801. The stated day of the finding, in Tunis; null when none was asked (another category, or an older claim).
             */
            found_on: string | null;
            /** @description HH:MM, Africa/Tunis; null when it was not given. */
            found_time: string | null;
            /** @description Oldest first. Internal notes are never included (T30). */
            messages: components["schemas"]["TicketMessage"][];
            order_code: components["schemas"]["TrackingNumber"];
            ref: components["schemas"]["TicketRef"];
            /**
             * Format: date-time
             * @description R804. While the claim is resolved, the end of the 30 days in which it can be reopened, counted from its FIRST closing (a later close does not restart it); otherwise null.
             */
            reopenable_until: string | null;
            state: components["schemas"]["ClaimState"];
            /** Format: date-time */
            updated_at: string;
        };
        TicketInput: {
            /** @description Uploads of the caller (createTicketAttachment) not sent yet and at most 24 hours old; they are sent with this message, in this order. CLAIM_ATTACHMENT_MAX_FILES. */
            attachment_ids?: components["schemas"]["ResourceId"][];
            /** @description PROVISIONAL (G-14, GOFAST's list is open and becomes admin-editable): one of `damage`, `loss`, `delay`, `billing`, `other`. A plain string so that a new value does not break the generated client; another value answers 400 with the reason `categoryInvalid`. */
            category: string;
            /**
             * Format: date
             * @description R801: the day the damage or the loss was found, in Tunis, as the person who reports it states it. Required for `damage` and `loss` (400, `required`), refused for another category (400, `notAllowed`).
             */
            found_on?: string;
            /** @description The hour of the finding, HH:MM, Africa/Tunis, when it is known. Without it the delay runs from the end of the day. */
            found_time?: string;
            /** @description Staff only (400 `staffOnly` from a customer, whatever the value). Why a damage or a loss is taken after the delay of R801; kept with the claim, never shown to the customer. Not kept when the claim is in time. PROVISIONAL: the cahier is silent. */
            late_reason?: string;
            /** @description Stored trimmed. Blank after trimming answers 400 `minLength`, a NUL character `invalid`. The text as sent is at most 2 000 characters (code points): a technical limit with no source in the cahier (CLAIM_MESSAGE_MAX_CHARS). */
            message: string;
            /** @description The order the claim is about: any order of the caller (or of the caller's company), in any state, canceled included; several claims per order are allowed. An unknown order and another account's answer the same 422 (`orderNotFound`). */
            order_code: components["schemas"]["TrackingNumber"];
        };
        TicketMessage: {
            /** @description In the order they were sent. Empty when none. */
            attachments: components["schemas"]["TicketAttachment"][];
            /**
             * @description Who wrote it. Never a name or an id of a GOFAST staff member.
             * @enum {string}
             */
            author: "client" | "staff";
            body: string;
            /** Format: date-time */
            created_at: string;
            id: components["schemas"]["ResourceId"];
        };
        TicketMessageInput: {
            /** @description As in TicketInput. */
            attachment_ids?: components["schemas"]["ResourceId"][];
            /** @description Staff only (BOR2). The answer asks the customer something; `false` when absent. */
            awaits_client?: boolean;
            /** @description Staff only (BOR2). A note the customer never sees; `false` when absent. */
            internal?: boolean;
            /** @description As in TicketInput. */
            message: string;
        };
        /**
         * @description The three priorities of A15. A new claim is `normal`; only staff change it, and the customer never sees it.
         * @enum {string}
         */
        TicketPriority: "critical" | "high" | "normal";
        TicketQueueCounts: {
            due_soon: number;
            mine: number;
            open: number;
            resolved: number;
        };
        TicketQueueItem: {
            /**
             * Format: date-time
             * @description R804: 48 hours after the customer started to wait (the opening, their first message since GOFAST's last answer, or the reopening). Null once GOFAST has answered, and while the claim is resolved. An internal note is not an answer.
             */
            answer_due_at: string | null;
            /** @description Null while nobody has it. */
            assignee: components["schemas"]["TicketStaffRef"] | null;
            /** @description A category of `createTicket`, or `contact` for a contact request. */
            category: string;
            /** Format: date-time */
            created_at: string;
            /** @description The company of the order, else its owner; the name given in a contact request. Null for a closed account. */
            customer_name: string | null;
            /** @description The declared value of the order (the cap of R802); null when none was declared, and with no order. */
            declared_value_millimes: components["schemas"]["Money"] | null;
            /** @description Null for a contact request with no known order. */
            order_code: components["schemas"]["TrackingNumber"] | null;
            priority: components["schemas"]["TicketPriority"];
            ref: components["schemas"]["TicketRef"];
            state: components["schemas"]["ClaimState"];
            /**
             * Format: date-time
             * @description The last change the customer can see.
             */
            updated_at: string;
        };
        TicketQueuePage: {
            counts: components["schemas"]["TicketQueueCounts"];
            items: components["schemas"]["TicketQueueItem"][];
            /** @description Pass it as `cursor` for the next page. Null on the last page. */
            next_cursor: string | null;
        };
        /**
         * @description `open`: not resolved (waiting for the customer included). `mine`: the open ones given to the caller. `due_soon`: the open ones whose answer is late or due within 4 hours (PROVISIONAL, the cahier gives no figure). `resolved`: closed and still reopenable. `archived`: resolved, and 30 days or more after the first closing (R804); a claim reopened in time stays `open` whatever its age.
         * @enum {string}
         */
        TicketQueueView: "open" | "mine" | "due_soon" | "resolved" | "archived";
        /**
         * @description The claim's reference, `T-` and at least 4 digits, set by the database. Not a secret; another account's answers 404.
         * @example T-2041
         */
        TicketRef: string;
        TicketStaffRef: {
            id: components["schemas"]["ResourceId"];
            /** @description Null when the account has no name. */
            name: string | null;
        };
        TicketSummary: {
            category: string;
            /** Format: date-time */
            created_at: string;
            order_code: components["schemas"]["TrackingNumber"];
            ref: components["schemas"]["TicketRef"];
            state: components["schemas"]["ClaimState"];
            /**
             * Format: date-time
             * @description The last change (a message, a reopen, an answer of GOFAST). The list is sorted by it, newest first.
             */
            updated_at: string;
        };
        TicketTemplate: {
            active: boolean;
            body_ar: components["schemas"]["TicketTemplateBodyOrNull"];
            body_en: components["schemas"]["TicketTemplateBodyOrNull"];
            body_fr: components["schemas"]["TicketTemplateBody"];
            id: components["schemas"]["ResourceId"];
            title: components["schemas"]["TicketTemplateTitle"];
        };
        /** @description The text to insert in an answer, at most the length of a message. */
        TicketTemplateBody: string;
        /** @description Null when this language has no text; the screen then offers the French one. */
        TicketTemplateBodyOrNull: components["schemas"]["TicketTemplateBody"] | null;
        TicketTemplateCreate: {
            body_ar?: components["schemas"]["TicketTemplateBodyOrNull"];
            body_en?: components["schemas"]["TicketTemplateBodyOrNull"];
            body_fr: components["schemas"]["TicketTemplateBody"];
            title: components["schemas"]["TicketTemplateTitle"];
        };
        TicketTemplateTitle: string;
        TicketTemplateUpdate: {
            active?: boolean;
            body_ar?: components["schemas"]["TicketTemplateBodyOrNull"];
            body_en?: components["schemas"]["TicketTemplateBodyOrNull"];
            body_fr?: components["schemas"]["TicketTemplateBody"];
            title?: components["schemas"]["TicketTemplateTitle"];
        };
        TicketUpdate: {
            /** @description Who handles it; null gives it back to the queue. */
            assignee_id?: components["schemas"]["ResourceId"] | null;
            category?: string;
            priority?: components["schemas"]["TicketPriority"];
            /** @enum {string} */
            state?: "open" | "resolved";
        };
        /** @description A pickup window, as two UTC instants (R503 lists the windows GOFAST offers). */
        TimeWindow: {
            end_at: components["schemas"]["UtcTimestamp"];
            start_at: components["schemas"]["UtcTimestamp"];
        };
        /** @description The body of a TOO_MANY_ATTEMPTS answer. The code is fixed by the status. */
        TooManyAttemptsBody: {
            error: components["schemas"]["ErrorInfo"] & {
                /** @constant */
                code?: "TOO_MANY_ATTEMPTS";
            };
        };
        /**
         * @description R203. The cahier gives the FG-XXXX-XXXX shape and no alphabet; letters and digits are an assumption shared with apps/web.
         * @example FG-7K4M-2QXP
         */
        TrackingNumber: string;
        /**
         * @description The second factor (screen A31 "Double auth."). `to_configure`: no authenticator app is linked, so the person cannot sign in. `locked`: too many wrong codes in a row; an operator resets it with `staff:totp reset` (T60).
         * @enum {string}
         */
        TwoFactorState: "to_configure" | "active" | "locked";
        /**
         * Format: date-time
         * @description An instant in UTC. The client shows it in Africa/Tunis.
         * @example 2026-11-20T09:30:00Z
         */
        UtcTimestamp: string;
        /** @description The body of a VALIDATION_FAILED answer. The code is fixed by the status. */
        ValidationFailedBody: {
            error: components["schemas"]["ErrorInfo"] & {
                /** @constant */
                code?: "VALIDATION_FAILED";
            };
        };
        /** @description The VAT rate in hundredths of a percent (1250 = 12.5 %, an example only). Null while the rate is not given: VAT and stamp are not coded before the accountant's written answer (reponses-gofast.md:30); the screen shows `[TVA]`. */
        VatRate: number | null;
        /** @description GES-03. A vehicle of the fleet, a driver's own or GOFAST's (the cahier does not tell them apart). PROVISIONAL: a vehicle has one driver at most, and a driver one vehicle at most. Its kind is shown and never checked against a parcel (G-41). */
        Vehicle: {
            /** @description Who drives it. Null when nobody does. */
            driver: components["schemas"]["VehicleDriver"] | null;
            id: components["schemas"]["ResourceId"];
            /** @description False once taken out of service. It then has no driver and raises no alert. */
            in_service: boolean;
            /** @description The last day the technical inspection is valid (R302), same rules as `insurance_until` (`inspectionExpired`). */
            inspection_until: string | null;
            /** @description The last day the insurance is valid (R302), a calendar date in Africa/Tunis. Null until set, which counts as not up to date: its driver is refused every assignment (`insuranceExpired`). */
            insurance_until: string | null;
            /** @description Null until set, on a vehicle made from the papers a driver had before the vehicles existed. */
            kind: components["schemas"]["VehicleKind"] | null;
            /** @description The make and model as staff call it, for example `Moto Sym`. Null until typed. */
            name: string | null;
            papers: components["schemas"]["VehiclePapers"];
            /** @description The registration number, in capital letters with single spaces, for example `123 TU 4567`. Null until typed, on a vehicle made by the acceptance of a driver application or from the papers a driver had before the vehicles existed. */
            plate: string | null;
            /** @description The papers to renew, the soonest end first. A paper with no date is not here, `papers` says `missing`. */
            renewals: components["schemas"]["VehiclePaperRenewal"][];
        };
        /** @description Only the fields sent change. At least one is required. Replay by state: sending the values the vehicle already has changes nothing and answers 200. */
        VehicleChange: {
            /** @description Null takes the vehicle from its driver, who is then refused every assignment (R302). A mission already given or offered stays. */
            driver_id?: components["schemas"]["ResourceId"] | null;
            /** @description False takes it out of service and from its driver; a mission already given or offered stays. True puts it back, with no driver unless `driver_id` is sent too. */
            in_service?: boolean;
            inspection_until?: string | null;
            insurance_until?: string | null;
            kind?: components["schemas"]["VehicleKind"];
            name?: components["schemas"]["VehicleName"] | null;
            plate?: components["schemas"]["VehiclePlate"];
        };
        VehicleCreate: {
            driver_id?: components["schemas"]["ResourceId"] | null;
            inspection_until?: string | null;
            insurance_until?: string | null;
            kind: components["schemas"]["VehicleKind"];
            name?: components["schemas"]["VehicleName"] | null;
            plate: components["schemas"]["VehiclePlate"];
        };
        VehicleDriver: {
            id: components["schemas"]["ResourceId"];
            name: string;
        };
        /**
         * @description The driver's vehicle (R302). GOFAST's list, `docs/spec/reponses-gofast.md` (page "Devenir livreur"): scooter, moto, voiture, utilitaire léger. The mapping from a vehicle to the parcels it may carry waits for GOFAST (G-41, Partie B of gofast-questions.md): until then the server stores the kind, shows it on the dispatch screen and never checks it against a parcel.
         * @enum {string}
         */
        VehicleKind: "scooter" | "moto" | "voiture" | "utilitaire_leger";
        VehicleList: {
            items: components["schemas"]["Vehicle"][];
            /** @description Pass it as `cursor` for the next page. Null on the last page. */
            next_cursor: string | null;
            /** @description How many papers are to renew (`VehiclePaperRenewal`) over ALL the vehicles in service, whatever the page and the filter. */
            renewals_total: number;
        };
        /** @description Trimmed. */
        VehicleName: string;
        /**
         * @description The papers R302 checks: the insurance and the technical inspection (visite).
         * @enum {string}
         */
        VehiclePaper: "insurance" | "inspection";
        /** @description The paper a `vehiclePaperEnding` alert is about, as it was when the alert was raised. */
        VehiclePaperAlert: {
            paper: components["schemas"]["VehiclePaper"];
            plate: string | null;
            /**
             * Format: date
             * @description The last valid day.
             */
            until: string;
            vehicle_id: components["schemas"]["ResourceId"];
        };
        /** @description A paper to renew, already ended or ending within 30 days (GES-03). */
        VehiclePaperRenewal: {
            /** @description Days from today in Africa/Tunis to `until`. 0 means today is the last valid day; below 0, the paper has ended. */
            days_left: number;
            paper: components["schemas"]["VehiclePaper"];
            /**
             * Format: date
             * @description The last valid day.
             */
            until: string;
        };
        VehiclePapers: {
            inspection: components["schemas"]["PaperState"];
            insurance: components["schemas"]["PaperState"];
        };
        /** @description Letters, digits, spaces and dashes, 2 to 20 letters and digits. Stored in capital letters with single spaces. Two vehicles never have the same one, case, spaces and dashes ignored. PROVISIONAL: no Tunisian format is imposed. */
        VehiclePlate: string;
        /** @description A vehicle as named on the page of its driver. */
        VehicleRef: {
            id: components["schemas"]["ResourceId"];
            /** @description As in `Vehicle`. */
            name: string | null;
            /** @description As in `Vehicle`. */
            plate: string | null;
        };
        /** @description A payment canceled in the week (R608). */
        WeeklyCanceledPayment: {
            amount_millimes: components["schemas"]["Money"];
            cancel_reason: string;
            canceled_at: components["schemas"]["UtcTimestamp"];
            /** @description Null when the platform canceled it (a driver's corrected cash amount replaces the payment, reason `cashCorrected`). */
            canceled_by: components["schemas"]["CashParty"] | null;
            /** @description Null for the cash of a driver, which the platform enters itself. */
            entered_by: components["schemas"]["CashParty"] | null;
            invoice_id: components["schemas"]["ResourceId"];
            invoice_number: string;
            /** @enum {string} */
            method: "cash" | "transfer" | "check";
            /** Format: date */
            paid_on: string;
            payment_id: components["schemas"]["ResourceId"];
            reference: string | null;
        };
        /** @description A cash session with a gap (R703): counted in the week with an amount other than the expected one, or counted as expected and disputed by the driver, who answered in the week. */
        WeeklyCashGap: {
            /** @description The cashier's reason (R703). Null when the cashier gave none, as for a count equal to the expected amount. */
            count_reason: string | null;
            counted_at: components["schemas"]["UtcTimestamp"];
            counted_by: components["schemas"]["CashParty"];
            counted_millimes: components["schemas"]["Money"];
            driver: components["schemas"]["CashParty"];
            /** @description The driver's answer to the count. Null while they have not answered. */
            driver_agreed: boolean | null;
            /** @description When the driver answered the count. Null while they have not. */
            driver_confirmed_at: components["schemas"]["UtcTimestamp"] | null;
            /** @description What the driver wrote with their answer. Always there when they disagree (R702). */
            driver_reason: string | null;
            /** @description The accountant's unjustified decision (R704), when there was one. */
            escalation: components["schemas"]["CashEscalation"] | null;
            expected_millimes: components["schemas"]["Money"];
            /**
             * @description Counted minus expected, 0 when only the driver disputes the count. Below 0 when the driver is short. Never a float.
             * @example -5000
             */
            gap_millimes: number;
            /** @description The decision that closed the gap. Null while it is open. */
            resolution: components["schemas"]["CashResolution"] | null;
            session_id: components["schemas"]["ResourceId"];
            /** @description True when the gap was decided because the driver had not answered in time. Stays true when they answer later. */
            settled_without_driver: boolean;
            status: components["schemas"]["CashSessionStatus"];
        };
        WeeklyControl: {
            /** @description Active staff accounts with the accountant role, now. */
            active_accountants: number;
            /** @description Oldest cancellation first. */
            canceled_payments: components["schemas"]["WeeklyCanceledPayment"][];
            /** @description Oldest first by the date that puts each gap in the week (`counted_at`, or `driver_confirmed_at` for a count equal to the expected amount and disputed), then by `session_id`. */
            cash_gaps: components["schemas"]["WeeklyCashGap"][];
            /** @description The mark of management on this week. Null while it is not checked. */
            check: components["schemas"]["WeeklyControlCheck"] | null;
            /** @description By number. */
            credit_notes: components["schemas"]["WeeklyCreditNote"][];
            /** @description The week was over at `generated_at`, so it can be checked. */
            ended: boolean;
            generated_at: components["schemas"]["UtcTimestamp"];
            /** @description The 26 last ended weeks (PROVISIONAL, RB1), newest first, whatever the week asked for. A week with items and no `check` is still to check; a week with none needs no mark. */
            recent_weeks: components["schemas"]["WeeklyControlWeek"][];
            /** @description R706 asks for the control, that is `active_accountants` below 2 (PROVISIONAL, RB1, none counts as one). The lists are given either way. */
            required: boolean;
            /**
             * Format: date
             * @description The Sunday.
             */
            week_end: string;
            /**
             * Format: date
             * @description The Monday.
             */
            week_start: string;
        };
        /** @description The mark of management on a week. */
        WeeklyControlCheck: {
            at: components["schemas"]["UtcTimestamp"];
            by: components["schemas"]["CashParty"];
        };
        WeeklyControlWeek: {
            /** @description Null while the week is not checked. */
            check: components["schemas"]["WeeklyControlCheck"] | null;
            /** @description Cash gaps, canceled payments and credit notes of that week, together. */
            items: number;
            /** Format: date */
            week_start: string;
        };
        /** @description A credit note issued in the week, with its three people (R803). */
        WeeklyCreditNote: {
            approved_by: components["schemas"]["CashParty"];
            credit_note_id: components["schemas"]["ResourceId"];
            invoice_id: components["schemas"]["ResourceId"];
            invoice_number: string;
            issued_at: components["schemas"]["UtcTimestamp"];
            issued_by: components["schemas"]["CashParty"];
            number: string;
            proposed_by: components["schemas"]["CashParty"];
            reason: string;
            total_millimes: components["schemas"]["Money"];
        };
        /** @description R208 (RA9). The price a merchant accepts before the delivery. `pending` and `refused` are open: no delivery is offered and the order keeps `previous_total_millimes`. `accepted`: the order is at `total_millimes`. */
        WeightPrice: {
            /** @description Null while `pending`. */
            answered_at: components["schemas"]["UtcTimestamp"] | null;
            asked_at: components["schemas"]["UtcTimestamp"];
            /** @description The total of the order before this price. */
            previous_total_millimes: components["schemas"]["Money"];
            /** @enum {string} */
            status: "pending" | "refused" | "accepted";
            /** @description The total at the measured weights. Only the weight line moves. */
            total_millimes: components["schemas"]["Money"];
        };
        WeightPriceAnswer: {
            /** @enum {string} */
            decision: "accept" | "refuse";
            /** @description The new total the merchant saw (`weight_price.total_millimes`). Another one gives RULE_REFUSED `quoteChanged` (RV-05). */
            total_millimes: components["schemas"]["Money"];
        };
        /** @description R201. `zone_id` and `zone_name` are null when out of zone, and then `services` is empty and `reason` is `outOfZone` (an `apiErrors` key in fr, ar and en). */
        ZoneCheck: {
            reason: "outOfZone" | null;
            services: components["schemas"]["ServiceCode"][];
            /** @enum {string} */
            status: "in_zone" | "out_of_zone";
            zone_id: components["schemas"]["ResourceId"] | null;
            zone_name: string | null;
        };
        /** @description Exactly one of `pin` or `zone_id`. */
        ZoneCheckRequest: {
            pin: components["schemas"]["Pin"];
        } | {
            zone_id: components["schemas"]["ResourceId"];
        };
        ZoneCreate: {
            /**
             * @description False to prepare a zone before it opens.
             * @default true
             */
            active: boolean;
            governorate: components["schemas"]["ZoneGovernorate"];
            /** @description The name in French. */
            name: components["schemas"]["ZoneName"];
            name_ar: components["schemas"]["ZoneName"];
            name_en: components["schemas"]["ZoneName"];
            points: components["schemas"]["ZonePoints"];
        };
        /**
         * @description D1: the Grand Tunis, the only area served today.
         * @enum {string}
         */
        ZoneGovernorate: "Tunis" | "Ariana" | "Ben Arous" | "Manouba";
        ZoneList: {
            items: components["schemas"]["ZoneStaff"][];
            /** @description Pass it as `cursor` for the next page. Null on the last page. */
            next_cursor: string | null;
        };
        ZoneMap: {
            /** @description By French name. Not paged, the map needs all of them. */
            items: components["schemas"]["ZoneOnMap"][];
        };
        /** @description Spaces at both ends are removed. No other zone has it, in any of the three languages. */
        ZoneName: string;
        ZoneOnMap: {
            active: boolean;
            /** @description A point inside the zone, to place its name. Null while the zone has no outline. */
            center: components["schemas"]["MapPoint"] | null;
            /** @description The drivers whose profile covers the zone (R302). */
            drivers: number;
            governorate: string;
            governorate_ar: string;
            governorate_en: string;
            id: components["schemas"]["ResourceId"];
            /** @description The name in French. */
            name: string;
            name_ar: string;
            name_en: string;
            /** @description PROVISIONAL definition. The orders created today (Tunis time) whose pickup address is in the zone, canceled ones left out. */
            orders_today: number;
            /** @description The coordinates of a GeoJSON MultiPolygon, simplified for display. Never use it to decide in which zone a point is. Null while the zone has no outline. */
            outline: components["schemas"]["MapPolygon"][] | null;
            /** @description The exact corners, ready to edit and send back, when the zone is one shape with no hole and at most 200 corners. Null for a larger outline such as most délégations: it can only be drawn again. */
            points: components["schemas"]["ZonePoints"] | null;
        };
        ZoneOutline: {
            governorate: string;
            governorate_ar: string;
            governorate_en: string;
            /** @description The `id` of the same zone in `ServiceCatalog.zones`, to use as `zone_id` of a zone check or a quote. */
            id: components["schemas"]["ResourceId"];
            /** @description The name in French. */
            name: string;
            name_ar: string;
            name_en: string;
            /** @description The coordinates of a GeoJSON MultiPolygon, simplified for display. Never use it to decide in which zone a point is. Null while the zone has no outline: it is served all the same. */
            outline: components["schemas"]["MapPolygon"][] | null;
        };
        ZoneOutlines: {
            /** @description By governorate, then by French name. Not paged, the map needs all of them. */
            items: components["schemas"]["ZoneOutline"][];
        };
        /** @description The corners of the zone in order, one shape with no hole. The first point is not repeated at the end: the server closes the shape. At most 200. A shape wider or higher than 2 degrees is refused. */
        ZonePoints: components["schemas"]["MapPoint"][];
        /** @description The zone after the change, and the active zones it now overlaps. */
        ZoneSaved: {
            /** @description The other active zones that share more than one hectare with it, by French name; empty when the zone is switched off. A point in two active zones belongs to the smaller one (the cahier says nothing of overlaps: provisional). */
            overlaps: {
                id: components["schemas"]["ResourceId"];
                name: string;
                name_ar: string;
                name_en: string;
            }[];
            zone: components["schemas"]["ZoneOnMap"];
        };
        /** @description DR18. One zone as staff read it (`GET /v1/zones`). It has the fields of the zones of the service catalog (`ServiceCatalog.zones`, same names) and `active`, because staff also see the zones that are switched off. No polygon. */
        ZoneStaff: {
            /** @description Only active zones are offered to customers and can be given to a driver. */
            active: boolean;
            governorate: string;
            governorate_ar: string;
            governorate_en: string;
            id: components["schemas"]["ResourceId"];
            /** @description The name in French. */
            name: string;
            name_ar: string;
            name_en: string;
        };
        ZoneUpdate: {
            active?: boolean;
            governorate?: components["schemas"]["ZoneGovernorate"];
            /** @description The name in French. */
            name?: components["schemas"]["ZoneName"];
            name_ar?: components["schemas"]["ZoneName"];
            name_en?: components["schemas"]["ZoneName"];
            points?: components["schemas"]["ZonePoints"];
        };
    };
    responses: {
        /** @description 403 ACCESS_DENIED. The role lacks the right. */
        AccessDenied: {
            headers: {
                [name: string]: unknown;
            };
            content: {
                "application/json": components["schemas"]["AccessDeniedBody"];
            };
        };
        /** @description 403 ACCESS_DENIED or SAME_ACTOR. The role lacks the right (ACCESS_DENIED), or the person validates their own work (SAME_ACTOR, technique-api.md:65). The only 403 with two bodies, both of the cahier's error table; used by the four-eyes steps only: `validateLoss`, `resolveCashGap`, `approveCreditNote`, `issueCreditNote`, `approvePriceList`, `approvePromoCode`, `approveSettingChange` and `approveRoleChange` (the contract test lists this exception). */
        AccessDeniedOrSameActor: {
            headers: {
                [name: string]: unknown;
            };
            content: {
                "application/json": components["schemas"]["AccessDeniedBody"] | components["schemas"]["SameActorBody"];
            };
        };
        /** @description 401 AUTH_REQUIRED. The session is missing or expired, or the sign-in credentials are wrong. */
        AuthRequired: {
            headers: {
                [name: string]: unknown;
            };
            content: {
                "application/json": components["schemas"]["AuthRequiredBody"];
            };
        };
        /** @description 500 INTERNAL_ERROR. Nothing else is said (addition, accepted 14 Nov 2026). */
        InternalError: {
            headers: {
                [name: string]: unknown;
            };
            content: {
                "application/json": components["schemas"]["InternalErrorBody"];
            };
        };
        /** @description 404 NOT_FOUND. The resource is missing or belongs to someone else (regles.md:153). */
        NotFound: {
            headers: {
                [name: string]: unknown;
            };
            content: {
                "application/json": components["schemas"]["NotFoundBody"];
            };
        };
        /** @description 503 PROVIDER_UNAVAILABLE. An outside service is down; retry. */
        ProviderUnavailable: {
            headers: {
                [name: string]: unknown;
            };
            content: {
                "application/json": components["schemas"]["ProviderUnavailableBody"];
            };
        };
        /** @description 410 QUOTE_EXPIRED. The price is to be revalidated (R205). */
        QuoteExpired: {
            headers: {
                [name: string]: unknown;
            };
            content: {
                "application/json": components["schemas"]["QuoteExpiredBody"];
            };
        };
        /** @description 422 RULE_REFUSED. A business rule is not met; `fields` gives the reason. */
        RuleRefused: {
            headers: {
                [name: string]: unknown;
            };
            content: {
                "application/json": components["schemas"]["RuleRefusedBody"];
            };
        };
        /** @description 409 STATE_CONFLICT. The state change is not allowed. With `fields: [{ name: request, reason: busy }]` the database was busy (a lock not given in time, or a deadlock after one retry, #139): nothing was written, ask again. */
        StateConflict: {
            headers: {
                [name: string]: unknown;
            };
            content: {
                "application/json": components["schemas"]["StateConflictBody"];
            };
        };
        /** @description 409 STATE_CONFLICT or KEY_REUSED. On every keyed route, STATE_CONFLICT is a state refusal named in the route's description (a reason in `fields`), or `fields: [{ name: request, reason: busy }]`: the call with the same Idempotency-Key is still running after the wait, or the database was busy (#139, #193); ask again with the same key; the first call may have been written. KEY_REUSED is the Idempotency-Key already used with other content. */
        StateConflictOrKeyReused: {
            headers: {
                [name: string]: unknown;
            };
            content: {
                "application/json": components["schemas"]["StateConflictBody"] | components["schemas"]["KeyReusedBody"];
            };
        };
        /** @description 429 TOO_MANY_ATTEMPTS. The attempt limit is reached. */
        TooManyAttempts: {
            headers: {
                /** @description Seconds before the next attempt. */
                "Retry-After"?: number;
                [name: string]: unknown;
            };
            content: {
                "application/json": components["schemas"]["TooManyAttemptsBody"];
            };
        };
        /** @description 400 VALIDATION_FAILED. A field is missing or invalid; `fields` says which. */
        ValidationFailed: {
            headers: {
                [name: string]: unknown;
            };
            content: {
                "application/json": components["schemas"]["ValidationFailedBody"];
            };
        };
    };
    parameters: {
        AddressId: string;
        /** @description The state of the mission the staff member saw (RV-25). Another state answers 409 STATE_CONFLICT, reason `staleFrom`. */
        AssignmentFrom: "proposed" | "accepted" | "arrived";
        /** @description The mission to take back. */
        AssignmentMissionId: string;
        /** @description R3, B2. The staff member's optional reason for taking the mission back, stored as the note of the events. */
        AssignmentReason: components["schemas"]["StaffReason"];
        CashSessionId: string;
        CodPayoutId: string;
        CompanyId: string;
        ContractId: string;
        CreditNoteId: string;
        /** @description The `next_cursor` of the previous page. */
        Cursor: string;
        CustomerRecordId: string;
        DeviceId: string;
        /** @description The order. For `GET /v1/dispatch/drivers` it must be `confirmed`, else 409 STATE_CONFLICT, reason `notAssignable` (the only case of that code); an order that already has an active pickup mission answers 409 STATE_CONFLICT, reason `alreadyAssigned`. `GET /v1/dispatch/choices` takes an order in any state. */
        DispatchOrderId: string;
        /** @description Keeps the orders of this service. */
        DispatchService: components["schemas"]["ServiceCode"];
        /** @description Keeps the orders whose pickup (`departure`) is in this délégation (a `zone_id`). */
        DispatchZone: string;
        /** @description The language of the document's labels (R901): `fr` (default), `ar` (right to left) or `en`. The client sends the reader's chosen language (R902); the server does not read a saved preference. The data (names, numbers, amounts) is printed as stored. */
        DocumentLang: components["schemas"]["Locale"];
        /** @description The random (v4) UUID the phone made at its first launch. A secret held only by the phone, which makes the public lookup acceptable: it cannot be guessed. The server does not write it to its logs. */
        DriverDeviceId: string;
        /** @description The id of a driver account. */
        DriverId: string;
        /** @description A UUID chosen by the client for one attempt. Kept 24 h with a fingerprint of the request. Same key and same content returns the first answer and does nothing again (R202). Same key and other content gives 409 KEY_REUSED. A second call that arrives while the first is running waits for it and gets the same answer; if the first is still running after the wait (30 s), 409 STATE_CONFLICT with the field `request` and the reason `busy` (#193): ask again with the same key. */
        IdempotencyKey: string;
        InvoiceDraftId: string;
        /** @description Page size. Default 20, maximum 100. Both are provisional values of the settings; the schema keeps the provisional maximum. */
        Limit: number;
        LossDeclarationId: string;
        /** @description The account of the team member. */
        MemberAccountId: string;
        MissionId: string;
        OrderId: string;
        ParcelId: string;
        /** @description A pickup point of the signed-in merchant's company. */
        PickupPointId: string;
        PriceListId: string;
        PromoCodeId: string;
        QuoteId: string;
        RecipientId: string;
        /** @description The bearer secret of the link (16 random bytes, 128 bits, as 22 base64url characters without padding). Never log it. */
        RecipientLinkTokenPath: string;
        RoleChangeId: string;
        /** @description A day in Africa/Tunis. Today when absent. */
        RoundDay: string;
        /** @description The round. */
        RoundId: string;
        SettingChangeId: string;
        StaffUserId: string;
        /** @description A surcharge. */
        SurchargeCode: components["schemas"]["SurchargeCode"];
        /** @description The claim's reference `T-NNNN` (the cahier's `{id}`). */
        TicketRef: components["schemas"]["TicketRef"];
        /** @description A reply template of the claims. */
        TicketTemplateId: string;
        TrackingNumberPath: components["schemas"]["TrackingNumber"];
        /** @description The id of a vehicle. */
        VehicleId: string;
        /** @description A delivery zone. */
        ZoneId: string;
    };
    requestBodies: never;
    headers: never;
    pathItems: never;
}
export type $defs = Record<string, never>;
export interface operations {
    getAccountingBalance: {
        parameters: {
            query: {
                /** @description First day of the period (Africa/Tunis), included. */
                from: string;
                /** @description Last day of the period (Africa/Tunis), included. */
                to: string;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The trial balance. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AccountingBalance"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    exportAccounting: {
        parameters: {
            query: {
                /** @description First day of the period (Africa/Tunis), included. */
                from: string;
                /** @description The kind of record in the file. */
                kind: components["schemas"]["AccountingExportKind"];
                /** @description Last day of the period (Africa/Tunis), included. */
                to: string;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The CSV file. `Content-Disposition: attachment; filename="gofast-<kind>-<from>-<to>.csv"`. A period with no record gives the header row only. */
            200: {
                headers: {
                    /** @description The file name, `gofast-<kind>-<from>-<to>.csv`. */
                    "Content-Disposition"?: string;
                    [name: string]: unknown;
                };
                content: {
                    "text/csv": string;
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    getAccountingJournal: {
        parameters: {
            query: {
                /** @description The `next_cursor` of the previous page. */
                cursor?: components["parameters"]["Cursor"];
                /** @description First day of the period (Africa/Tunis), included. */
                from: string;
                /** @description Keeps one journal. */
                journal?: components["schemas"]["AccountingJournalKey"];
                /** @description Page size. Default 20, maximum 100. Both are provisional values of the settings; the schema keeps the provisional maximum. */
                limit?: components["parameters"]["Limit"];
                /** @description Last day of the period (Africa/Tunis), included. */
                to: string;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description One page. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AccountingJournal"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    getAccountingLedger: {
        parameters: {
            query: {
                /** @description The account to read. */
                account: components["schemas"]["LedgerAccountKey"];
                /** @description The `next_cursor` of the previous page. */
                cursor?: components["parameters"]["Cursor"];
                /** @description First day of the period (Africa/Tunis), included. */
                from: string;
                /** @description Page size. Default 20, maximum 100. Both are provisional values of the settings; the schema keeps the provisional maximum. */
                limit?: components["parameters"]["Limit"];
                /** @description Last day of the period (Africa/Tunis), included. */
                to: string;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description One page. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AccountingLedger"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    listAccountingMonths: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The months. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AccountingMonths"];
                };
            };
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    closeAccountingMonth: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description The month, `YYYY-MM` (Africa/Tunis), from 2000 on. */
                month: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["AccountingMonthClose"];
            };
        };
        responses: {
            /** @description The closing of the month. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AccountingClosing"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            409: components["responses"]["StateConflict"];
            422: components["responses"]["RuleRefused"];
            500: components["responses"]["InternalError"];
        };
    };
    reopenAccountingMonth: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description The month, `YYYY-MM` (Africa/Tunis), from 2000 on. */
                month: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["AccountingMonthReopen"];
            };
        };
        responses: {
            /** @description The closing, now reopened. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AccountingClosing"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            409: components["responses"]["StateConflict"];
            500: components["responses"]["InternalError"];
        };
    };
    createAccount: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["SignUpRequest"];
            };
        };
        responses: {
            /** @description The account exists and is signed in. */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Me"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            403: components["responses"]["AccessDenied"];
            422: components["responses"]["RuleRefused"];
            429: components["responses"]["TooManyAttempts"];
            500: components["responses"]["InternalError"];
        };
    };
    createAddressSearch: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["AddressSearchRequest"];
            };
        };
        responses: {
            /** @description The places found. Empty when nothing matches. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AddressSearch"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            429: components["responses"]["TooManyAttempts"];
            500: components["responses"]["InternalError"];
        };
    };
    listStaffAlerts: {
        parameters: {
            query?: {
                /** @description The `next_cursor` of the previous page. */
                cursor?: components["parameters"]["Cursor"];
                /** @description Keeps one kind of alert. */
                kind?: components["schemas"]["StaffAlertKind"];
                /** @description Page size. Default 20, maximum 100. Both are provisional values of the settings; the schema keeps the provisional maximum. */
                limit?: components["parameters"]["Limit"];
                /** @description Keeps the open or the handled alerts. Without it, both. */
                state?: components["schemas"]["StaffAlertState"];
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description One page. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["StaffAlertList"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    updateStaffAlert: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["schemas"]["ResourceId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["StaffAlertUpdate"];
            };
        };
        responses: {
            /** @description The alert as it is now. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["StaffAlert"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflict"];
            500: components["responses"]["InternalError"];
        };
    };
    listAuditEvents: {
        parameters: {
            query?: {
                /** @description Keeps one action, by its exact code. */
                action?: string;
                /** @description Keeps the actions of this account. */
                actor_id?: components["schemas"]["ResourceId"];
                /** @description The `next_cursor` of the previous page. */
                cursor?: components["parameters"]["Cursor"];
                /** @description Keeps the actions on one kind of item, by its exact code. */
                entity?: string;
                /** @description Keeps the actions on one item, by its exact id. Given without `entity`, it is a 400 (`invalid` on `entity_id`). */
                entity_id?: string;
                /** @description First day to keep (Africa/Tunis), included. */
                from?: string;
                /** @description Page size. Default 20, maximum 100. Both are provisional values of the settings; the schema keeps the provisional maximum. */
                limit?: components["parameters"]["Limit"];
                /** @description Last day to keep (Africa/Tunis), included. Before `from` is a 400 (`invalid` on `to`). */
                to?: string;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description One page. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AuditEventList"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    listAuditFilters: {
        parameters: {
            query: {
                /** @description First day to look at (Africa/Tunis), included. */
                from: string;
                /** @description Last day to look at (Africa/Tunis), included. Before `from` is a 400 (`invalid` on `to`). */
                to: string;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The choices. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AuditFilters"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    getAuditIntegrity: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The result of the check. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AuditIntegrity"];
                };
            };
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    getCaptchaChallenge: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description A new challenge. */
            200: {
                headers: {
                    /** @description Always `no-store`. */
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["CaptchaChallenge"];
                };
            };
            429: components["responses"]["TooManyAttempts"];
            500: components["responses"]["InternalError"];
        };
    };
    listCashSessions: {
        parameters: {
            query?: {
                /** @description The `next_cursor` of the previous page. */
                cursor?: components["parameters"]["Cursor"];
                /** @description Keeps one driver's sessions. Staff only. */
                driver_id?: string;
                /** @description True keeps the `open` or `declared` sessions past their handover time, false the others (R304, D8). */
                late?: boolean;
                /** @description Page size. Default 20, maximum 100. Both are provisional values of the settings; the schema keeps the provisional maximum. */
                limit?: components["parameters"]["Limit"];
                /** @description True keeps the sessions settled without the driver (`settled_without_driver`) that they have not answered yet, false the others. The driver app finds with it the counts that can still take a late answer. */
                settled_unanswered?: boolean;
                /** @description Repeatable. Keeps the sessions in any of these states. */
                status?: components["schemas"]["CashSessionStatus"][];
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description One page. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["CashSessionList"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    getCashSession: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["parameters"]["CashSessionId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The session. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["CashSessionDetail"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            500: components["responses"]["InternalError"];
        };
    };
    confirmCashCount: {
        parameters: {
            query?: never;
            header: {
                /** @description A UUID chosen by the client for one attempt. Kept 24 h with a fingerprint of the request. Same key and same content returns the first answer and does nothing again (R202). Same key and other content gives 409 KEY_REUSED. A second call that arrives while the first is running waits for it and gets the same answer; if the first is still running after the wait (30 s), 409 STATE_CONFLICT with the field `request` and the reason `busy` (#193): ask again with the same key. */
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
            };
            path: {
                id: components["parameters"]["CashSessionId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["CashConfirmRequest"];
            };
        };
        responses: {
            /** @description The session is `closed` or `gapPending` (`escalated` too for a late answer). A replay with the same key and content answers 200 with the same body. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["CashSession"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflictOrKeyReused"];
            422: components["responses"]["RuleRefused"];
            500: components["responses"]["InternalError"];
        };
    };
    countCashSession: {
        parameters: {
            query?: never;
            header: {
                /** @description A UUID chosen by the client for one attempt. Kept 24 h with a fingerprint of the request. Same key and same content returns the first answer and does nothing again (R202). Same key and other content gives 409 KEY_REUSED. A second call that arrives while the first is running waits for it and gets the same answer; if the first is still running after the wait (30 s), 409 STATE_CONFLICT with the field `request` and the reason `busy` (#193): ask again with the same key. */
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
            };
            path: {
                id: components["parameters"]["CashSessionId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["CashCountRequest"];
            };
        };
        responses: {
            /** @description The session is `counted`. A replay with the same key and content answers 200 with the same body. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["CashSession"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflictOrKeyReused"];
            422: components["responses"]["RuleRefused"];
            500: components["responses"]["InternalError"];
        };
    };
    declareCashHandover: {
        parameters: {
            query?: never;
            header: {
                /** @description A UUID chosen by the client for one attempt. Kept 24 h with a fingerprint of the request. Same key and same content returns the first answer and does nothing again (R202). Same key and other content gives 409 KEY_REUSED. A second call that arrives while the first is running waits for it and gets the same answer; if the first is still running after the wait (30 s), 409 STATE_CONFLICT with the field `request` and the reason `busy` (#193): ask again with the same key. */
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
            };
            path: {
                id: components["parameters"]["CashSessionId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["CashHandoverRequest"];
            };
        };
        responses: {
            /** @description The session is `declared`. A replay with the same key and content answers 200 with the same body. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["CashSession"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflictOrKeyReused"];
            422: components["responses"]["RuleRefused"];
            500: components["responses"]["InternalError"];
        };
    };
    resolveCashGap: {
        parameters: {
            query?: never;
            header: {
                /** @description A UUID chosen by the client for one attempt. Kept 24 h with a fingerprint of the request. Same key and same content returns the first answer and does nothing again (R202). Same key and other content gives 409 KEY_REUSED. A second call that arrives while the first is running waits for it and gets the same answer; if the first is still running after the wait (30 s), 409 STATE_CONFLICT with the field `request` and the reason `busy` (#193): ask again with the same key. */
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
            };
            path: {
                id: components["parameters"]["CashSessionId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["CashResolveRequest"];
            };
        };
        responses: {
            /** @description The session is `closed` or `escalated`. A replay with the same key and content answers 200 with the same body. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["CashSession"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDeniedOrSameActor"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflictOrKeyReused"];
            422: components["responses"]["RuleRefused"];
            500: components["responses"]["InternalError"];
        };
    };
    getCodBalance: {
        parameters: {
            query: {
                /** @description Keeps one company, in the items and in the totals. An unknown company gives zeros. */
                company_id?: components["schemas"]["ResourceId"];
                /** @description The `next_cursor` of the previous page. */
                cursor?: components["parameters"]["Cursor"];
                /** @description Page size. Default 20, maximum 100. Both are provisional values of the settings; the schema keeps the provisional maximum. */
                limit?: components["parameters"]["Limit"];
                /** @description A Tuesday, a date in Africa/Tunis (D10). Another weekday is 400 VALIDATION_FAILED `notTuesday`. */
                payout_on: string;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The totals and one page of companies, by legal name then id. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["CodBalance"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    listCodPayouts: {
        parameters: {
            query?: {
                /** @description Staff only (`staffOnly` for a merchant). Keeps one company's payouts. */
                company_id?: components["schemas"]["ResourceId"];
                /** @description The `next_cursor` of the previous page. */
                cursor?: components["parameters"]["Cursor"];
                /** @description Page size. Default 20, maximum 100. Both are provisional values of the settings; the schema keeps the provisional maximum. */
                limit?: components["parameters"]["Limit"];
                /** @description Keeps the payouts of one Tuesday. */
                payout_on?: string;
                /** @description Keeps the payouts in this state. */
                status?: components["schemas"]["CodPayoutStatus"];
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description One page. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["CodPayoutList"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    createCodPayout: {
        parameters: {
            query?: never;
            header: {
                /** @description A UUID chosen by the client for one attempt. Kept 24 h with a fingerprint of the request. Same key and same content returns the first answer and does nothing again (R202). Same key and other content gives 409 KEY_REUSED. A second call that arrives while the first is running waits for it and gets the same answer; if the first is still running after the wait (30 s), 409 STATE_CONFLICT with the field `request` and the reason `busy` (#193): ask again with the same key. */
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["CodPayoutCreate"];
            };
        };
        responses: {
            /** @description The payout with its statement. A replay with the same key and content answers 201 with the same body. */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["CodPayoutDetail"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflictOrKeyReused"];
            500: components["responses"]["InternalError"];
        };
    };
    getCodPayout: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["parameters"]["CodPayoutId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The payout. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["CodPayoutDetail"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            500: components["responses"]["InternalError"];
        };
    };
    getCodPayoutPdf: {
        parameters: {
            query?: {
                /** @description The language of the document's labels (R901): `fr` (default), `ar` (right to left) or `en`. The client sends the reader's chosen language (R902); the server does not read a saved preference. The data (names, numbers, amounts) is printed as stored. */
                lang?: components["parameters"]["DocumentLang"];
            };
            header?: never;
            path: {
                id: components["parameters"]["CodPayoutId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The PDF. `Content-Disposition: attachment; filename="cod-<payout_on>.pdf"`, `Cache-Control: no-store`. */
            200: {
                headers: {
                    /** @description Always `no-store`. */
                    "Cache-Control"?: "no-store";
                    /** @description The file name, `cod-<payout_on>.pdf`. */
                    "Content-Disposition"?: string;
                    [name: string]: unknown;
                };
                content: {
                    "application/pdf": string;
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            500: components["responses"]["InternalError"];
        };
    };
    transferCodPayout: {
        parameters: {
            query?: never;
            header: {
                /** @description A UUID chosen by the client for one attempt. Kept 24 h with a fingerprint of the request. Same key and same content returns the first answer and does nothing again (R202). Same key and other content gives 409 KEY_REUSED. A second call that arrives while the first is running waits for it and gets the same answer; if the first is still running after the wait (30 s), 409 STATE_CONFLICT with the field `request` and the reason `busy` (#193): ask again with the same key. */
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
            };
            path: {
                id: components["parameters"]["CodPayoutId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["CodPayoutTransfer"];
            };
        };
        responses: {
            /** @description The payout is `transferred`. A replay with the same key and content answers 200 with the same body. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["CodPayoutDetail"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflictOrKeyReused"];
            422: components["responses"]["RuleRefused"];
            500: components["responses"]["InternalError"];
        };
    };
    listCompanies: {
        parameters: {
            query?: {
                /** @description The `next_cursor` of the previous page. */
                cursor?: components["parameters"]["Cursor"];
                /** @description Page size. Default 20, maximum 100. Both are provisional values of the settings; the schema keeps the provisional maximum. */
                limit?: components["parameters"]["Limit"];
                /** @description Keeps the companies whose legal name contains this text, or whose tax number starts with it, letter case ignored. Trimmed; only spaces is no filter. */
                q?: string;
                /** @description Keeps the companies in this state. */
                status?: components["schemas"]["CompanyStatus"];
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description One page. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["CompanyList"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    getCompany: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["parameters"]["CompanyId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The company. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Company"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            500: components["responses"]["InternalError"];
        };
    };
    createContactRequest: {
        parameters: {
            query?: never;
            header: {
                /** @description A UUID chosen by the client for one attempt. Kept 24 h with a fingerprint of the request. Same key and same content returns the first answer and does nothing again (R202). Same key and other content gives 409 KEY_REUSED. A second call that arrives while the first is running waits for it and gets the same answer; if the first is still running after the wait (30 s), 409 STATE_CONFLICT with the field `request` and the reason `busy` (#193): ask again with the same key. */
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "multipart/form-data": components["schemas"]["ContactRequestInput"];
            };
        };
        responses: {
            /** @description The ticket is open. */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ContactRequestCreated"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            409: components["responses"]["StateConflictOrKeyReused"];
            422: components["responses"]["RuleRefused"];
            429: components["responses"]["TooManyAttempts"];
            500: components["responses"]["InternalError"];
            503: components["responses"]["ProviderUnavailable"];
        };
    };
    listContracts: {
        parameters: {
            query?: {
                /** @description Staff only (`staffOnly` for a merchant). Keeps one company's contracts. */
                company_id?: components["schemas"]["ResourceId"];
                /** @description The `next_cursor` of the previous page. */
                cursor?: components["parameters"]["Cursor"];
                /** @description Page size. Default 20, maximum 100. Both are provisional values of the settings; the schema keeps the provisional maximum. */
                limit?: components["parameters"]["Limit"];
                /** @description Repeatable. Keeps the contracts in any of these states. */
                status?: components["schemas"]["ContractStatus"][];
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description One page. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ContractList"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    createContract: {
        parameters: {
            query?: never;
            header: {
                /** @description A UUID chosen by the client for one attempt. Kept 24 h with a fingerprint of the request. Same key and same content returns the first answer and does nothing again (R202). Same key and other content gives 409 KEY_REUSED. A second call that arrives while the first is running waits for it and gets the same answer; if the first is still running after the wait (30 s), 409 STATE_CONFLICT with the field `request` and the reason `busy` (#193): ask again with the same key. */
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ContractCreate"];
            };
        };
        responses: {
            /** @description The contract is `draft`. A replay with the same key and content answers 201 with the same body. */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Contract"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflictOrKeyReused"];
            500: components["responses"]["InternalError"];
        };
    };
    approveContract: {
        parameters: {
            query?: never;
            header: {
                /** @description A UUID chosen by the client for one attempt. Kept 24 h with a fingerprint of the request. Same key and same content returns the first answer and does nothing again (R202). Same key and other content gives 409 KEY_REUSED. A second call that arrives while the first is running waits for it and gets the same answer; if the first is still running after the wait (30 s), 409 STATE_CONFLICT with the field `request` and the reason `busy` (#193): ask again with the same key. */
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
            };
            path: {
                id: components["parameters"]["ContractId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The contract is `approved`. A replay with the same key answers 200 with the same body. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Contract"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflictOrKeyReused"];
            500: components["responses"]["InternalError"];
        };
    };
    getCreditBalance: {
        parameters: {
            query?: {
                /** @description Staff only, and required for staff (`staffOnly` for a merchant). The company to read. */
                company_id?: components["schemas"]["ResourceId"];
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The balance at the time of the read. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["CreditBalance"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            500: components["responses"]["InternalError"];
        };
    };
    listCreditNotes: {
        parameters: {
            query?: {
                /** @description The `next_cursor` of the previous page. */
                cursor?: components["parameters"]["Cursor"];
                /** @description Keeps the credit notes of one invoice. */
                invoice_id?: components["schemas"]["ResourceId"];
                /** @description Page size. Default 20, maximum 100. Both are provisional values of the settings; the schema keeps the provisional maximum. */
                limit?: components["parameters"]["Limit"];
                /** @description Repeatable. Keeps the credit notes in any of these states. */
                status?: components["schemas"]["CreditNoteStatus"][];
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description One page. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["CreditNoteList"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    proposeCreditNote: {
        parameters: {
            query?: never;
            header: {
                /** @description A UUID chosen by the client for one attempt. Kept 24 h with a fingerprint of the request. Same key and same content returns the first answer and does nothing again (R202). Same key and other content gives 409 KEY_REUSED. A second call that arrives while the first is running waits for it and gets the same answer; if the first is still running after the wait (30 s), 409 STATE_CONFLICT with the field `request` and the reason `busy` (#193): ask again with the same key. */
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["CreditNoteCreate"];
            };
        };
        responses: {
            /** @description The credit note is `proposed`. A replay with the same key and content answers 201 with the same body. */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["CreditNote"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflictOrKeyReused"];
            422: components["responses"]["RuleRefused"];
            500: components["responses"]["InternalError"];
        };
    };
    approveCreditNote: {
        parameters: {
            query?: never;
            header: {
                /** @description A UUID chosen by the client for one attempt. Kept 24 h with a fingerprint of the request. Same key and same content returns the first answer and does nothing again (R202). Same key and other content gives 409 KEY_REUSED. A second call that arrives while the first is running waits for it and gets the same answer; if the first is still running after the wait (30 s), 409 STATE_CONFLICT with the field `request` and the reason `busy` (#193): ask again with the same key. */
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
            };
            path: {
                id: components["parameters"]["CreditNoteId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The credit note is `approved`. A replay with the same key answers 200 with the same body. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["CreditNote"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDeniedOrSameActor"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflictOrKeyReused"];
            500: components["responses"]["InternalError"];
        };
    };
    issueCreditNote: {
        parameters: {
            query?: never;
            header: {
                /** @description A UUID chosen by the client for one attempt. Kept 24 h with a fingerprint of the request. Same key and same content returns the first answer and does nothing again (R202). Same key and other content gives 409 KEY_REUSED. A second call that arrives while the first is running waits for it and gets the same answer; if the first is still running after the wait (30 s), 409 STATE_CONFLICT with the field `request` and the reason `busy` (#193): ask again with the same key. */
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
            };
            path: {
                id: components["parameters"]["CreditNoteId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The credit note is `issued` with its number. A replay with the same key answers 200 with the same body. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["CreditNote"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDeniedOrSameActor"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflictOrKeyReused"];
            500: components["responses"]["InternalError"];
        };
    };
    getCreditNotePdf: {
        parameters: {
            query?: {
                /** @description The language of the document's labels (R901): `fr` (default), `ar` (right to left) or `en`. The client sends the reader's chosen language (R902); the server does not read a saved preference. The data (names, numbers, amounts) is printed as stored. */
                lang?: components["parameters"]["DocumentLang"];
            };
            header?: never;
            path: {
                id: components["parameters"]["CreditNoteId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The PDF. `Content-Disposition: attachment; filename="<number>.pdf"`, `Cache-Control: no-store`. */
            200: {
                headers: {
                    /** @description Always `no-store`. */
                    "Cache-Control"?: "no-store";
                    /** @description The file name, `<number>.pdf`. */
                    "Content-Disposition"?: string;
                    [name: string]: unknown;
                };
                content: {
                    "application/pdf": string;
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            500: components["responses"]["InternalError"];
        };
    };
    listCustomerRecords: {
        parameters: {
            query?: {
                /** @description The `next_cursor` of the previous page. */
                cursor?: components["parameters"]["Cursor"];
                /** @description Page size. Default 20, maximum 100. Both are provisional values of the settings; the schema keeps the provisional maximum. */
                limit?: components["parameters"]["Limit"];
                /** @description Keeps the records whose name contains this text, whose tax number starts with it, or whose phone (a member's phone for a company) is exactly this number, local (8 digits) or E.164; letter case ignored. Trimmed; only spaces is no filter. Not limited and not audited: these roles read every customer here (DR12). */
                q?: string;
                /** @description The chips of A10. `merchant` and `individual` keep one kind. `overdue` ("Avec impayé") keeps the companies with a monthly invoice unpaid after its `due_on` (R211) and the private customers with an unpaid return balance (R605). `to_approve` ("À valider") keeps the companies with a contract in `draft` (R104; PROVISIONAL reading of the mockup). Both leave closed companies out. `suspended` ("Suspendus") keeps the companies and the private customers suspended now (BOR8); it is open to every role of DR12 (no money in it) and leaves closed records out. Absent: every record. */
                view?: components["schemas"]["CustomerRecordView"];
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description One page. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["CustomerRecordPage"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    createCustomerRecord: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["CustomerRecordCreate"];
            };
        };
        responses: {
            /** @description Created. */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["CustomerRecord"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            409: components["responses"]["StateConflict"];
            422: components["responses"]["RuleRefused"];
            500: components["responses"]["InternalError"];
        };
    };
    getCustomerRecord: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["parameters"]["CustomerRecordId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The customer. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["CustomerRecord"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            500: components["responses"]["InternalError"];
        };
    };
    updateCustomerRecord: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["parameters"]["CustomerRecordId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["CustomerRecordUpdate"];
            };
        };
        responses: {
            /** @description The customer after the call. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["CustomerRecord"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflict"];
            422: components["responses"]["RuleRefused"];
            500: components["responses"]["InternalError"];
        };
    };
    reopenCustomerRecord: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["parameters"]["CustomerRecordId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["CustomerSuspensionReason"];
            };
        };
        responses: {
            /** @description The customer, no longer suspended. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["CustomerRecord"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflict"];
            500: components["responses"]["InternalError"];
        };
    };
    suspendCustomerRecord: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["parameters"]["CustomerRecordId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["CustomerSuspensionReason"];
            };
        };
        responses: {
            /** @description The customer, suspended. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["CustomerRecord"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflict"];
            500: components["responses"]["InternalError"];
        };
    };
    findCustomer: {
        parameters: {
            query: {
                /** @description The customer's phone, E.164. */
                phone: components["schemas"]["PhoneE164"];
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The account. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["CustomerLookup"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            429: components["responses"]["TooManyAttempts"];
            500: components["responses"]["InternalError"];
        };
    };
    getDashboard: {
        parameters: {
            query?: {
                /** @description The span to count. Default `today`. */
                period?: "today" | "7d" | "30d";
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The dashboard. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Dashboard"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    listDevices: {
        parameters: {
            query?: {
                /** @description The `next_cursor` of the previous page. */
                cursor?: components["parameters"]["Cursor"];
                /** @description Optional. Narrows the list to the devices enrolled for that driver. It only filters what the caller may already see (a driver sees only their own devices; Logistique and Admin see any driver's). An unknown driver_id, or a driver passing another driver's id, gets 200 with an empty page, never 403 or 404, so the answer never reveals whether a driver id exists. */
                driver_id?: components["schemas"]["ResourceId"];
                /** @description Page size. Default 20, maximum 100. Both are provisional values of the settings; the schema keeps the provisional maximum. */
                limit?: components["parameters"]["Limit"];
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description One page. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DeviceList"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    deleteDevice: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["parameters"]["DeviceId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The device is removed (or was already). */
            204: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            500: components["responses"]["InternalError"];
        };
    };
    assignMission: {
        parameters: {
            query?: never;
            header: {
                /** @description A UUID chosen by the client for one attempt. Kept 24 h with a fingerprint of the request. Same key and same content returns the first answer and does nothing again (R202). Same key and other content gives 409 KEY_REUSED. A second call that arrives while the first is running waits for it and gets the same answer; if the first is still running after the wait (30 s), 409 STATE_CONFLICT with the field `request` and the reason `busy` (#193): ask again with the same key. */
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["AssignmentCreate"];
            };
        };
        responses: {
            /** @description The mission is `proposed` (`via: app`) or `accepted` (`via: phone`). A replay with the same key and content answers 201 with the same body. */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Assignment"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflictOrKeyReused"];
            422: components["responses"]["RuleRefused"];
            500: components["responses"]["InternalError"];
        };
    };
    unassignMission: {
        parameters: {
            query: {
                /** @description The state of the mission the staff member saw (RV-25). Another state answers 409 STATE_CONFLICT, reason `staleFrom`. */
                from: components["parameters"]["AssignmentFrom"];
                /** @description The mission to take back. */
                mission_id: components["parameters"]["AssignmentMissionId"];
                /** @description R3, B2. The staff member's optional reason for taking the mission back, stored as the note of the events. */
                reason?: components["parameters"]["AssignmentReason"];
            };
            header: {
                /** @description A UUID chosen by the client for one attempt. Kept 24 h with a fingerprint of the request. Same key and same content returns the first answer and does nothing again (R202). Same key and other content gives 409 KEY_REUSED. A second call that arrives while the first is running waits for it and gets the same answer; if the first is still running after the wait (30 s), 409 STATE_CONFLICT with the field `request` and the reason `busy` (#193): ask again with the same key. */
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The mission is finished. A replay with the same key answers 200 with the same body. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AssignmentEnd"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflictOrKeyReused"];
            500: components["responses"]["InternalError"];
        };
    };
    listDispatchChoices: {
        parameters: {
            query: {
                /** @description The order. For `GET /v1/dispatch/drivers` it must be `confirmed`, else 409 STATE_CONFLICT, reason `notAssignable` (the only case of that code); an order that already has an active pickup mission answers 409 STATE_CONFLICT, reason `alreadyAssigned`. `GET /v1/dispatch/choices` takes an order in any state. */
                order_id: components["parameters"]["DispatchOrderId"];
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The choices. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AutoDispatchChoiceList"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            500: components["responses"]["InternalError"];
        };
    };
    listDispatchDrivers: {
        parameters: {
            query: {
                /** @description The order. For `GET /v1/dispatch/drivers` it must be `confirmed`, else 409 STATE_CONFLICT, reason `notAssignable` (the only case of that code); an order that already has an active pickup mission answers 409 STATE_CONFLICT, reason `alreadyAssigned`. `GET /v1/dispatch/choices` takes an order in any state. */
                order_id: components["parameters"]["DispatchOrderId"];
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The ranked drivers. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DispatchDriverList"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflict"];
            500: components["responses"]["InternalError"];
        };
    };
    getDispatchMap: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The map as it is now. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DispatchMap"];
                };
            };
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    listDispatchOffers: {
        parameters: {
            query?: {
                /** @description The `next_cursor` of the previous page. */
                cursor?: components["parameters"]["Cursor"];
                /** @description Page size. Default 20, maximum 100. Both are provisional values of the settings; the schema keeps the provisional maximum. */
                limit?: components["parameters"]["Limit"];
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description One page. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DispatchOfferList"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    listDispatchQueue: {
        parameters: {
            query?: {
                /** @description The `next_cursor` of the previous page. */
                cursor?: components["parameters"]["Cursor"];
                /** @description Page size. Default 20, maximum 100. Both are provisional values of the settings; the schema keeps the provisional maximum. */
                limit?: components["parameters"]["Limit"];
                /** @description Keeps the orders of this service. */
                service?: components["parameters"]["DispatchService"];
                /** @description Keeps the orders whose pickup (`departure`) is in this délégation (a `zone_id`). */
                zone?: components["parameters"]["DispatchZone"];
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description One page. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DispatchQueue"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    listDispatchZones: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Every active délégation that has an outline. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DispatchZoneList"];
                };
            };
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    listDocumentLinks: {
        parameters: {
            query: {
                /** @description The kind of the document to add. */
                kind: components["schemas"]["DocumentUploadKind"];
                /** @description The text to look for. Trimmed; only spaces finds nothing. */
                q: string;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description At most 10 matches. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DocumentLinkOptionList"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    listDocuments: {
        parameters: {
            query?: {
                /** @description The `next_cursor` of the previous page. */
                cursor?: components["parameters"]["Cursor"];
                /** @description Repeatable. Keeps the documents of any of these kinds. */
                kind?: components["schemas"]["DocumentKind"][];
                /** @description Page size. Default 20, maximum 100. Both are provisional values of the settings; the schema keeps the provisional maximum. */
                limit?: components["parameters"]["Limit"];
                /** @description The id of that order, customer record, driver or vehicle. Goes with `link_type`. */
                link_id?: components["schemas"]["ResourceId"];
                /** @description With `link_id`, keeps the documents of one order, customer, driver or vehicle. One without the other is 400. */
                link_type?: components["schemas"]["DocumentLinkType"];
                /** @description Repeatable. The kinds whose label, in the reader's language, matches the typed text: a document of one of them matches as well as one that matches `q`. Ignored without `q`. */
                match_kind?: components["schemas"]["DocumentKind"][];
                /** @description Keeps the documents whose name, number or link label contains this text, letter case ignored. Trimmed; only spaces is no filter. */
                q?: string;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description One page. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DocumentPage"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    createDocument: {
        parameters: {
            query?: never;
            header: {
                /** @description A UUID chosen by the client for one attempt. Kept 24 h with a fingerprint of the request. Same key and same content returns the first answer and does nothing again (R202). Same key and other content gives 409 KEY_REUSED. A second call that arrives while the first is running waits for it and gets the same answer; if the first is still running after the wait (30 s), 409 STATE_CONFLICT with the field `request` and the reason `busy` (#193): ask again with the same key. */
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "multipart/form-data": components["schemas"]["DocumentInput"];
            };
        };
        responses: {
            /** @description The file is scanned, stored and linked. */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Document"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            409: components["responses"]["StateConflictOrKeyReused"];
            422: components["responses"]["RuleRefused"];
            429: components["responses"]["TooManyAttempts"];
            500: components["responses"]["InternalError"];
            503: components["responses"]["ProviderUnavailable"];
        };
    };
    removeDocument: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["schemas"]["ResourceId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Removed. */
            204: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            500: components["responses"]["InternalError"];
        };
    };
    getDocumentFile: {
        parameters: {
            query?: {
                /** @description The language of the document's labels (R901): `fr` (default), `ar` (right to left) or `en`. The client sends the reader's chosen language (R902); the server does not read a saved preference. The data (names, numbers, amounts) is printed as stored. */
                lang?: components["parameters"]["DocumentLang"];
            };
            header?: never;
            path: {
                id: components["schemas"]["ResourceId"];
                source: components["schemas"]["DocumentSource"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The file. `lang` is used for `invoice` and `credit_note` only, whose PDF is made on each call. */
            200: {
                headers: {
                    "Cache-Control"?: "private, no-store";
                    "Content-Disposition"?: string;
                    "X-Content-Type-Options"?: "nosniff";
                    [name: string]: unknown;
                };
                content: {
                    "application/pdf": string;
                    "image/jpeg": string;
                    "image/png": string;
                    "image/webp": string;
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            500: components["responses"]["InternalError"];
            503: components["responses"]["ProviderUnavailable"];
        };
    };
    startDriverApplication: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["DriverApplicationStart"];
            };
        };
        responses: {
            /** @description The token. */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DriverApplicationUpload"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            422: components["responses"]["RuleRefused"];
            429: components["responses"]["TooManyAttempts"];
            500: components["responses"]["InternalError"];
        };
    };
    addDriverApplicationDocument: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "multipart/form-data": components["schemas"]["DriverApplicationDocumentInput"];
            };
        };
        responses: {
            /** @description Stored. */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DriverApplicationDocumentStored"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            422: components["responses"]["RuleRefused"];
            429: components["responses"]["TooManyAttempts"];
            500: components["responses"]["InternalError"];
            503: components["responses"]["ProviderUnavailable"];
        };
    };
    listDriverApplications: {
        parameters: {
            query?: {
                /** @description The `next_cursor` of the previous page. */
                cursor?: components["parameters"]["Cursor"];
                /** @description Page size. Default 20, maximum 100. Both are provisional values of the settings; the schema keeps the provisional maximum. */
                limit?: components["parameters"]["Limit"];
                status?: components["schemas"]["DriverApplicationStatus"];
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description One page. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DriverApplicationList"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    createDriverApplication: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["DriverApplicationRequest"];
            };
        };
        responses: {
            /** @description Received. */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DriverApplicationCreated"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            422: components["responses"]["RuleRefused"];
            429: components["responses"]["TooManyAttempts"];
            500: components["responses"]["InternalError"];
        };
    };
    getDriverApplication: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["schemas"]["ResourceId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The application. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DriverApplication"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            500: components["responses"]["InternalError"];
        };
    };
    acceptDriverApplication: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["schemas"]["ResourceId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["DriverApplicationAccept"];
            };
        };
        responses: {
            /** @description Accepted. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DriverApplication"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflict"];
            422: components["responses"]["RuleRefused"];
            429: components["responses"]["TooManyAttempts"];
            500: components["responses"]["InternalError"];
        };
    };
    getDriverApplicationDocument: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["schemas"]["ResourceId"];
                kind: components["schemas"]["DriverApplicationKind"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The file. */
            200: {
                headers: {
                    "Cache-Control"?: "private, no-store";
                    "Content-Disposition"?: string;
                    "X-Content-Type-Options"?: "nosniff";
                    [name: string]: unknown;
                };
                content: {
                    "application/pdf": string;
                    "image/jpeg": string;
                    "image/png": string;
                    "image/webp": string;
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            500: components["responses"]["InternalError"];
            503: components["responses"]["ProviderUnavailable"];
        };
    };
    refuseDriverApplication: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["schemas"]["ResourceId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["DriverApplicationRefuse"];
            };
        };
        responses: {
            /** @description Refused. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DriverApplication"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflict"];
            500: components["responses"]["InternalError"];
        };
    };
    getDriverDevice: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description The random (v4) UUID the phone made at its first launch. A secret held only by the phone, which makes the public lookup acceptable: it cannot be guessed. The server does not write it to its logs. */
                device_id: components["parameters"]["DriverDeviceId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The device is known. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DriverDeviceHint"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            404: components["responses"]["NotFound"];
            429: components["responses"]["TooManyAttempts"];
            500: components["responses"]["InternalError"];
        };
    };
    getDriverDuty: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The current state. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DutyState"];
                };
            };
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    setDriverDuty: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["DutyChange"];
            };
        };
        responses: {
            /** @description The new state. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DutyState"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            409: components["responses"]["StateConflict"];
            500: components["responses"]["InternalError"];
        };
    };
    registerDriverPhone: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["DriverRegistrationRequest"];
            };
        };
        responses: {
            /** @description The phone is enrolled. The same body as `getDriverDevice`. */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DriverDeviceHint"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            403: components["responses"]["AccessDenied"];
            409: components["responses"]["StateConflict"];
            422: components["responses"]["RuleRefused"];
            429: components["responses"]["TooManyAttempts"];
            500: components["responses"]["InternalError"];
        };
    };
    sendDriverRegistrationCode: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["DriverRegistrationCodeRequest"];
            };
        };
        responses: {
            /** @description Accepted. It does not say whether an SMS leaves. */
            202: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["PhoneCheckSent"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            403: components["responses"]["AccessDenied"];
            429: components["responses"]["TooManyAttempts"];
            500: components["responses"]["InternalError"];
        };
    };
    getDriverSession: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The signed-in driver. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DriverMe"];
                };
            };
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    createDriverSession: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["DriverSignInRequest"];
            };
        };
        responses: {
            /** @description Signed in. */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DriverSignedIn"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            429: components["responses"]["TooManyAttempts"];
            500: components["responses"]["InternalError"];
        };
    };
    listDrivers: {
        parameters: {
            query?: {
                /** @description The `next_cursor` of the previous page. */
                cursor?: components["parameters"]["Cursor"];
                /** @description Page size. Default 20, maximum 100. Both are provisional values of the settings; the schema keeps the provisional maximum. */
                limit?: components["parameters"]["Limit"];
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description One page. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DriverList"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    createDriver: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["DriverCreate"];
            };
        };
        responses: {
            /** @description Created, with no phone enrolled. */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DriverListItem"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            409: components["responses"]["StateConflict"];
            422: components["responses"]["RuleRefused"];
            429: components["responses"]["TooManyAttempts"];
            500: components["responses"]["InternalError"];
        };
    };
    getDriver: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description The id of a driver account. */
                id: components["parameters"]["DriverId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The driver row. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DriverListItem"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            500: components["responses"]["InternalError"];
        };
    };
    getDriverCash: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description The id of a driver account. */
                id: components["parameters"]["DriverId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The cash position now. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DriverCash"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            500: components["responses"]["InternalError"];
        };
    };
    getDriverPerformance: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description The id of a driver account. */
                id: components["parameters"]["DriverId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The counts. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DriverPerformance"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            500: components["responses"]["InternalError"];
        };
    };
    openDriverPhoneRegistration: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description The id of a driver account. */
                id: components["parameters"]["DriverId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["DriverPhoneRegistrationRequest"];
            };
        };
        responses: {
            /** @description The driver, with `phone_registration_until` set. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DriverListItem"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflict"];
            422: components["responses"]["RuleRefused"];
            429: components["responses"]["TooManyAttempts"];
            500: components["responses"]["InternalError"];
        };
    };
    getDriverProfile: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description The id of a driver account. */
                id: components["parameters"]["DriverId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The profile. A driver never set up has empty `zones` and null fields. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DriverProfile"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            500: components["responses"]["InternalError"];
        };
    };
    updateDriverProfile: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description The id of a driver account. */
                id: components["parameters"]["DriverId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["DriverProfileChange"];
            };
        };
        responses: {
            /** @description The profile as it is now. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DriverProfile"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            500: components["responses"]["InternalError"];
        };
    };
    getDriverRatings: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description The id of a driver account. */
                id: components["parameters"]["DriverId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The ratings, `items` empty when there is none. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DriverRatings"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            500: components["responses"]["InternalError"];
        };
    };
    listFailedPickups: {
        parameters: {
            query: {
                /** @description The `next_cursor` of the previous page. */
                cursor?: components["parameters"]["Cursor"];
                /** @description Keeps the failed pickups whose fee is in this state. */
                fee: components["schemas"]["PickupFeeStatus"];
                /** @description Page size. Default 20, maximum 100. Both are provisional values of the settings; the schema keeps the provisional maximum. */
                limit?: components["parameters"]["Limit"];
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description One page. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["FailedPickupList"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    decidePickupFee: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description The `id` of the failed pickup. */
                id: components["schemas"]["ResourceId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["PickupFeeDecision"];
            };
        };
        responses: {
            /** @description The fee is decided. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["PickupFeeDecided"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflict"];
            500: components["responses"]["InternalError"];
        };
    };
    getHealth: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The process is up. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /** @enum {string} */
                        status: "ok";
                    };
                };
            };
            500: components["responses"]["InternalError"];
        };
    };
    getIndicators: {
        parameters: {
            query: {
                /** @description The month, `YYYY-MM` in Africa/Tunis, from 2000-01. The running month gives its figures so far. */
                month: string;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The indicators. A month with nothing gives zeros. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Indicators"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    listInvoiceDrafts: {
        parameters: {
            query?: {
                /** @description Keeps one company. */
                company_id?: components["schemas"]["ResourceId"];
                /** @description The `next_cursor` of the previous page. */
                cursor?: components["parameters"]["Cursor"];
                /** @description Page size. Default 20, maximum 100. Both are provisional values of the settings; the schema keeps the provisional maximum. */
                limit?: components["parameters"]["Limit"];
                /** @description Keeps one month. */
                period?: components["schemas"]["InvoicePeriod"];
                /** @description Keeps the drafts in this state. */
                status?: components["schemas"]["InvoiceDraftStatus"];
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description One page. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["InvoiceDraftList"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    getInvoiceDraft: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["parameters"]["InvoiceDraftId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The draft. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["InvoiceDraftDetail"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            500: components["responses"]["InternalError"];
        };
    };
    issueInvoiceDraft: {
        parameters: {
            query?: never;
            header: {
                /** @description A UUID chosen by the client for one attempt. Kept 24 h with a fingerprint of the request. Same key and same content returns the first answer and does nothing again (R202). Same key and other content gives 409 KEY_REUSED. A second call that arrives while the first is running waits for it and gets the same answer; if the first is still running after the wait (30 s), 409 STATE_CONFLICT with the field `request` and the reason `busy` (#193): ask again with the same key. */
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
            };
            path: {
                id: components["parameters"]["InvoiceDraftId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The invoice it became. A replay with the same key answers 200 with the same body. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["InvoiceDetail"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflictOrKeyReused"];
            500: components["responses"]["InternalError"];
        };
    };
    getInvoiceTotals: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The totals now. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["InvoiceTotals"];
                };
            };
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    listInvoices: {
        parameters: {
            query?: {
                /** @description The `next_cursor` of the previous page. */
                cursor?: components["parameters"]["Cursor"];
                /** @description Staff only (`staffOnly` for a customer). Keeps one customer account's invoices. */
                customer_id?: components["schemas"]["ResourceId"];
                /** @description Repeatable. Keeps the invoices in any of these states with TTN (FIN-03). */
                el_fatoora_status?: components["schemas"]["ElFatooraStatus"][];
                /** @description First issue date to keep, a date in Africa/Tunis. */
                from?: string;
                /** @description Page size. Default 20, maximum 100. Both are provisional values of the settings; the schema keeps the provisional maximum. */
                limit?: components["parameters"]["Limit"];
                /** @description Exact invoice number. */
                number?: string;
                /** @description `true` keeps the late invoices (`overdue` of the row), `false` the others. */
                overdue?: boolean;
                /** @description Repeatable. Keeps the invoices in any of these settlement states. */
                status?: components["schemas"]["InvoiceStatus"][];
                /** @description Last issue date to keep, a date in Africa/Tunis. */
                to?: string;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description One page. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["InvoiceList"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    getInvoice: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["schemas"]["ResourceId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The invoice. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["InvoiceDetail"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            500: components["responses"]["InternalError"];
        };
    };
    getInvoicePdf: {
        parameters: {
            query?: {
                /** @description The language of the document's labels (R901): `fr` (default), `ar` (right to left) or `en`. The client sends the reader's chosen language (R902); the server does not read a saved preference. The data (names, numbers, amounts) is printed as stored. */
                lang?: components["parameters"]["DocumentLang"];
            };
            header?: never;
            path: {
                id: components["schemas"]["ResourceId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The PDF. `Content-Disposition: attachment; filename="<number>.pdf"`, `Cache-Control: no-store`. */
            200: {
                headers: {
                    /** @description Always `no-store`. */
                    "Cache-Control"?: "no-store";
                    /** @description The file name, `<number>.pdf`. */
                    "Content-Disposition"?: string;
                    [name: string]: unknown;
                };
                content: {
                    "application/pdf": string;
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            500: components["responses"]["InternalError"];
        };
    };
    getInvoiceReceipt: {
        parameters: {
            query?: {
                /** @description The language of the document's labels (R901): `fr` (default), `ar` (right to left) or `en`. The client sends the reader's chosen language (R902); the server does not read a saved preference. The data (names, numbers, amounts) is printed as stored. */
                lang?: components["parameters"]["DocumentLang"];
            };
            header?: never;
            path: {
                id: components["schemas"]["ResourceId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The PDF. `Content-Disposition: attachment; filename="receipt-<number>.pdf"`, `Cache-Control: no-store`. */
            200: {
                headers: {
                    /** @description Always `no-store`. */
                    "Cache-Control"?: "no-store";
                    /** @description The file name, `receipt-<number>.pdf`. */
                    "Content-Disposition"?: string;
                    [name: string]: unknown;
                };
                content: {
                    "application/pdf": string;
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflict"];
            500: components["responses"]["InternalError"];
        };
    };
    validateLoss: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["parameters"]["LossDeclarationId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["LossValidate"];
            };
        };
        responses: {
            /** @description The loss is validated. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["LossDeclaration"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDeniedOrSameActor"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflict"];
            500: components["responses"]["InternalError"];
        };
    };
    getMe: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The profile. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Me"];
                };
            };
            401: components["responses"]["AuthRequired"];
            500: components["responses"]["InternalError"];
        };
    };
    closeMe: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The account is closed. */
            204: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            409: components["responses"]["StateConflict"];
            500: components["responses"]["InternalError"];
        };
    };
    updateMe: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["MeChange"];
            };
        };
        responses: {
            /** @description The profile after the change. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Me"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    listAddresses: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The saved addresses. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["SavedAddress"][];
                };
            };
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    createAddress: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["SavedAddressInput"];
            };
        };
        responses: {
            /** @description Saved. */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["SavedAddress"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    deleteAddress: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["parameters"]["AddressId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Deleted. Deleting it again answers 204. */
            204: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            500: components["responses"]["InternalError"];
        };
    };
    updateAddress: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["parameters"]["AddressId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["SavedAddressInput"];
            };
        };
        responses: {
            /** @description Saved. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["SavedAddress"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            500: components["responses"]["InternalError"];
        };
    };
    getMyBalance: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The two figures. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ReturnBalance"];
                };
            };
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    getMyCompany: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The company. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Company"];
                };
            };
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    setMyEmail: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["EmailChange"];
            };
        };
        responses: {
            /** @description The profile after the change. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Me"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            422: components["responses"]["RuleRefused"];
            429: components["responses"]["TooManyAttempts"];
            500: components["responses"]["InternalError"];
        };
    };
    createMyEmailCheck: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["EmailCheckRequest"];
            };
        };
        responses: {
            /** @description A code was sent. */
            202: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["EmailCheckSent"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            429: components["responses"]["TooManyAttempts"];
            500: components["responses"]["InternalError"];
        };
    };
    getMerchantDashboard: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The figures at the time of the read. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["MerchantDashboard"];
                };
            };
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    listPickupPoints: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The pickup points. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["PickupPoint"][];
                };
            };
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    createPickupPoint: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["PickupPointInput"];
            };
        };
        responses: {
            /** @description Saved. */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["PickupPoint"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    deletePickupPoint: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description A pickup point of the signed-in merchant's company. */
                id: components["parameters"]["PickupPointId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Deleted. */
            204: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            500: components["responses"]["InternalError"];
        };
    };
    updatePickupPoint: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description A pickup point of the signed-in merchant's company. */
                id: components["parameters"]["PickupPointId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["PickupPointInput"];
            };
        };
        responses: {
            /** @description Saved. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["PickupPoint"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            500: components["responses"]["InternalError"];
        };
    };
    getMyPushSettings: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The public key, or null. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["PushSettings"];
                };
            };
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    createMyPushSubscription: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["PushSubscriptionInput"];
            };
        };
        responses: {
            /** @description Stored. */
            204: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
            503: components["responses"]["ProviderUnavailable"];
        };
    };
    deleteMyPushSubscription: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["PushSubscriptionRef"];
            };
        };
        responses: {
            /** @description No notification is sent to this browser any more. */
            204: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    listRecipients: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The saved recipients. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["SavedRecipient"][];
                };
            };
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    createRecipient: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["SavedRecipientInput"];
            };
        };
        responses: {
            /** @description Saved. */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["SavedRecipient"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    deleteRecipient: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["parameters"]["RecipientId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Deleted. Deleting it again answers 204. */
            204: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            500: components["responses"]["InternalError"];
        };
    };
    updateRecipient: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["parameters"]["RecipientId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["SavedRecipientInput"];
            };
        };
        responses: {
            /** @description Saved. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["SavedRecipient"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            500: components["responses"]["InternalError"];
        };
    };
    listTeamMembers: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The members. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["TeamMember"][];
                };
            };
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    inviteTeamMember: {
        parameters: {
            query?: never;
            header: {
                /** @description A UUID chosen by the client for one attempt. Kept 24 h with a fingerprint of the request. Same key and same content returns the first answer and does nothing again (R202). Same key and other content gives 409 KEY_REUSED. A second call that arrives while the first is running waits for it and gets the same answer; if the first is still running after the wait (30 s), 409 STATE_CONFLICT with the field `request` and the reason `busy` (#193): ask again with the same key. */
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["TeamInvite"];
            };
        };
        responses: {
            /** @description Added. A replay with the same key and content answers 201 with the same body. */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["TeamMember"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            409: components["responses"]["StateConflictOrKeyReused"];
            422: components["responses"]["RuleRefused"];
            429: components["responses"]["TooManyAttempts"];
            500: components["responses"]["InternalError"];
        };
    };
    removeTeamMember: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description The account of the team member. */
                account_id: components["parameters"]["MemberAccountId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Removed. */
            204: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflict"];
            500: components["responses"]["InternalError"];
        };
    };
    updateTeamMember: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description The account of the team member. */
                account_id: components["parameters"]["MemberAccountId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["TeamMemberChange"];
            };
        };
        responses: {
            /** @description Saved. Sending the same role again answers 200 and changes nothing. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["TeamMember"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflict"];
            500: components["responses"]["InternalError"];
        };
    };
    listMissions: {
        parameters: {
            query?: {
                /** @description The `next_cursor` of the previous page. */
                cursor?: components["parameters"]["Cursor"];
                /** @description Page size. Default 20, maximum 100. Both are provisional values of the settings; the schema keeps the provisional maximum. */
                limit?: components["parameters"]["Limit"];
                /** @description Repeatable. Keeps the missions in any of these states; only the three live ones are accepted. Without it, all three are returned. */
                status?: ("proposed" | "accepted" | "arrived")[];
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description One page. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["MissionList"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    acceptMission: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["parameters"]["MissionId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The mission is accepted. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Mission"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflict"];
            422: components["responses"]["RuleRefused"];
            500: components["responses"]["InternalError"];
        };
    };
    enterMissionCash: {
        parameters: {
            query?: never;
            header: {
                /** @description A UUID chosen by the client for one attempt. Kept 24 h with a fingerprint of the request. Same key and same content returns the first answer and does nothing again (R202). Same key and other content gives 409 KEY_REUSED. A second call that arrives while the first is running waits for it and gets the same answer; if the first is still running after the wait (30 s), 409 STATE_CONFLICT with the field `request` and the reason `busy` (#193): ask again with the same key. */
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
            };
            path: {
                id: components["parameters"]["MissionId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["MissionCashRequest"];
            };
        };
        responses: {
            /** @description The mission's cash as recorded. A replay with the same key and content answers 200 with the same body. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["MissionCash"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflictOrKeyReused"];
            422: components["responses"]["RuleRefused"];
            500: components["responses"]["InternalError"];
        };
    };
    createMissionEvent: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["parameters"]["MissionId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["MissionEventRequest"];
            };
        };
        responses: {
            /** @description The event is recorded (or was already). The mission. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Mission"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflict"];
            500: components["responses"]["InternalError"];
        };
    };
    createMissionPhoto: {
        parameters: {
            query?: never;
            header: {
                /** @description A UUID chosen by the client for one attempt. Kept 24 h with a fingerprint of the request. Same key and same content returns the first answer and does nothing again (R202). Same key and other content gives 409 KEY_REUSED. A second call that arrives while the first is running waits for it and gets the same answer; if the first is still running after the wait (30 s), 409 STATE_CONFLICT with the field `request` and the reason `busy` (#193): ask again with the same key. */
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
            };
            path: {
                id: components["parameters"]["MissionId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "multipart/form-data": components["schemas"]["MissionPhotoInput"];
            };
        };
        responses: {
            /** @description The mission can no longer take the photo (cancel, finished, or a pickup reassignment); nothing is stored. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["MissionPhotoNotStored"];
                };
            };
            /** @description The photo is scanned and stored. */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["MissionPhotoCreated"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflictOrKeyReused"];
            422: components["responses"]["RuleRefused"];
            500: components["responses"]["InternalError"];
            503: components["responses"]["ProviderUnavailable"];
        };
    };
    refuseMission: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["parameters"]["MissionId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["MissionRefuseRequest"];
            };
        };
        responses: {
            /** @description The mission is refused. A replay answers the same body. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["MissionRefused"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflict"];
            500: components["responses"]["InternalError"];
        };
    };
    createOrderImport: {
        parameters: {
            query?: never;
            header: {
                /** @description A UUID chosen by the client for one attempt. Kept 24 h with a fingerprint of the request. Same key and same content returns the first answer and does nothing again (R202). Same key and other content gives 409 KEY_REUSED. A second call that arrives while the first is running waits for it and gets the same answer; if the first is still running after the wait (30 s), 409 STATE_CONFLICT with the field `request` and the reason `busy` (#193): ask again with the same key. */
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "multipart/form-data": components["schemas"]["OrderImportInput"];
            };
        };
        responses: {
            /** @description The file is read and every line has its answer. A replay with the same key and content answers 201 with the same body. */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["OrderImport"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            409: components["responses"]["StateConflictOrKeyReused"];
            422: components["responses"]["RuleRefused"];
            429: components["responses"]["TooManyAttempts"];
            500: components["responses"]["InternalError"];
        };
    };
    getOrderImport: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["schemas"]["ResourceId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The report. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["OrderImport"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            500: components["responses"]["InternalError"];
        };
    };
    listOrders: {
        parameters: {
            query?: {
                /** @description The `next_cursor` of the previous page. */
                cursor?: components["parameters"]["Cursor"];
                /** @description Staff only: a customer who sends it gets 400 VALIDATION_FAILED `staffOnly`. The `id` of a customer record (BOR7, A11): keeps the orders of this private customer or of this company. An unknown id answers an empty page. */
                customer_record_id?: components["schemas"]["ResourceId"];
                /** @description Staff only. From P2 (#221), a customer who sends it gets 400 VALIDATION_FAILED `staffOnly`. Keeps the orders whose active mission (proposed, accepted or arrived) belongs to this driver. */
                driver_id?: components["schemas"]["ResourceId"];
                /** @description First creation date to keep, a UTC date. */
                from?: string;
                /** @description Staff only. From P2 (#221), a customer who sends it gets 400 VALIDATION_FAILED `staffOnly`. With `true`, keeps the orders whose `eta_at` is past and that are not in a final state (`delivered`, `partially_delivered`, `returned`, `lost`, `canceled`), at the API clock. No threshold is added. An order with a null `eta_at` is never late (GH-272). `false` or absent: no filter. */
                late?: boolean;
                /** @description Page size. Default 20, maximum 100. Both are provisional values of the settings; the schema keeps the provisional maximum. */
                limit?: components["parameters"]["Limit"];
                /** @description Staff only. From P2 (#221), a customer who sends it gets 400 VALIDATION_FAILED `staffOnly`. The search box of the list (A02, "numéro, client, téléphone"): a tracking number or its prefix, or an E.164 phone (exact, sender or recipient). Names (at least 3 characters, trigram index) are searched from P2. A `q` of 1 or 2 characters that is not a tracking prefix answers an empty page (no 400). */
                q?: string;
                /** @description Staff only. From P2 (#221), a customer who sends it gets 400 VALIDATION_FAILED `staffOnly`. Repeatable. Keeps the orders of any of these services. */
                service?: components["schemas"]["ServiceCode"][];
                /** @description Repeatable. Keeps the orders in any of these states. */
                status?: components["schemas"]["OrderStatus"][];
                /** @description Last creation date to keep, a UTC date. */
                to?: string;
                /** @description Exact tracking number. */
                tracking?: components["schemas"]["TrackingNumber"];
                /** @description Staff only. From P2 (#221), a customer who sends it gets 400 VALIDATION_FAILED `staffOnly`. With `true`, keeps the `confirmed` orders that have no active pickup mission ("Sans livreur"). A mission still `proposed` is active, so that order is not "Sans livreur". `false` or absent: no filter. */
                unassigned?: boolean;
                /** @description R208 (RA9). `pending`: only the orders whose new price waits for the merchant's answer (`weight_price.status`). */
                weight_price?: "pending";
                /** @description Staff only. From P2 (#221), a customer who sends it gets 400 VALIDATION_FAILED `staffOnly`. A délégation id: keeps the orders that leave from it or arrive in it (`departure` or `arrival`). */
                zone?: components["schemas"]["ResourceId"];
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description One page. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["OrderList"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    createOrder: {
        parameters: {
            query?: never;
            header: {
                /** @description A UUID chosen by the client for one attempt. Kept 24 h with a fingerprint of the request. Same key and same content returns the first answer and does nothing again (R202). Same key and other content gives 409 KEY_REUSED. A second call that arrives while the first is running waits for it and gets the same answer; if the first is still running after the wait (30 s), 409 STATE_CONFLICT with the field `request` and the reason `busy` (#193): ask again with the same key. */
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["OrderCreate"];
            };
        };
        responses: {
            /** @description The order exists. A replay with the same key and content answers 201 with the same body. */
            201: {
                headers: {
                    /** @description Only for a guest (#181): the session of the light account, the same cookie as a sign-in. A replay sets none. */
                    "Set-Cookie"?: string;
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Order"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflictOrKeyReused"];
            410: components["responses"]["QuoteExpired"];
            422: components["responses"]["RuleRefused"];
            500: components["responses"]["InternalError"];
        };
    };
    getOrder: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["parameters"]["OrderId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The order, with its own history. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["OrderDetail"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            500: components["responses"]["InternalError"];
        };
    };
    editOrder: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["parameters"]["OrderId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["OrderEdit"];
            };
        };
        responses: {
            /** @description The new price, and the order changed (`applied`) or not yet. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["OrderEditResult"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflict"];
            422: components["responses"]["RuleRefused"];
            500: components["responses"]["InternalError"];
        };
    };
    cancelOrder: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["parameters"]["OrderId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["CancelRequest"];
            };
        };
        responses: {
            /** @description The order is canceled. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["CancelResult"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflict"];
            422: components["responses"]["RuleRefused"];
            500: components["responses"]["InternalError"];
        };
    };
    confirmOrder: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["parameters"]["OrderId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The order is confirmed. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Order"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflict"];
            500: components["responses"]["InternalError"];
        };
    };
    getOrderProofs: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["parameters"]["OrderId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The proofs, `items` empty while no parcel is handed over. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["OrderProofs"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            500: components["responses"]["InternalError"];
        };
    };
    getOrderRating: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["parameters"]["OrderId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The state of the rating. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["OrderRating"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            500: components["responses"]["InternalError"];
        };
    };
    rateOrder: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["parameters"]["OrderId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["OrderRatingInput"];
            };
        };
        responses: {
            /** @description The rating is stored. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["OrderRating"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflict"];
            500: components["responses"]["InternalError"];
        };
    };
    rescheduleOrder: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["parameters"]["OrderId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["OrderReschedule"];
            };
        };
        responses: {
            /** @description The order is `confirmed` with the new window. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["OrderRescheduled"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflict"];
            422: components["responses"]["RuleRefused"];
            500: components["responses"]["InternalError"];
        };
    };
    getOrderSlip: {
        parameters: {
            query?: {
                /** @description The language of the document's labels (R901): `fr` (default), `ar` (right to left) or `en`. The client sends the reader's chosen language (R902); the server does not read a saved preference. The data (names, numbers, amounts) is printed as stored. */
                lang?: components["parameters"]["DocumentLang"];
            };
            header?: never;
            path: {
                id: components["parameters"]["OrderId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The PDF. `Content-Disposition: attachment; filename="<tracking number>.pdf"`, `Cache-Control: no-store`. */
            200: {
                headers: {
                    /** @description Always `no-store`. */
                    "Cache-Control"?: "no-store";
                    /** @description The file name, `<tracking number>.pdf`. */
                    "Content-Disposition"?: string;
                    [name: string]: unknown;
                };
                content: {
                    "application/pdf": string;
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            500: components["responses"]["InternalError"];
        };
    };
    answerWeightPrice: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["parameters"]["OrderId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["WeightPriceAnswer"];
            };
        };
        responses: {
            /** @description The answer is stored. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["WeightPrice"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflict"];
            422: components["responses"]["RuleRefused"];
            500: components["responses"]["InternalError"];
        };
    };
    getParcelLabels: {
        parameters: {
            query: {
                /** @description The language of the document's labels (R901): `fr` (default), `ar` (right to left) or `en`. The client sends the reader's chosen language (R902); the server does not read a saved preference. The data (names, numbers, amounts) is printed as stored. */
                lang?: components["parameters"]["DocumentLang"];
                /** @description Repeatable. The orders to print, each once. */
                order_id: components["schemas"]["ResourceId"][];
                /** @description Print only this parcel. It must belong to one of the orders sent. */
                parcel_id?: components["schemas"]["ResourceId"];
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The PDF. `Content-Disposition: attachment; filename="labels.pdf"`, `Cache-Control: no-store`. */
            200: {
                headers: {
                    /** @description Always `no-store`. */
                    "Cache-Control"?: "no-store";
                    /** @description The file name, `labels.pdf`. */
                    "Content-Disposition"?: string;
                    [name: string]: unknown;
                };
                content: {
                    "application/pdf": string;
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflict"];
            500: components["responses"]["InternalError"];
        };
    };
    listParcels: {
        parameters: {
            query?: {
                /** @description The `next_cursor` of the previous page. */
                cursor?: components["parameters"]["Cursor"];
                /** @description Page size. Default 20, maximum 100. Both are provisional values of the settings; the schema keeps the provisional maximum. */
                limit?: components["parameters"]["Limit"];
                /** @description A parcel barcode or a tracking number. */
                q?: string;
                /** @description One tab of the parcels screen (A08). */
                queue?: components["schemas"]["ParcelQueueName"];
                /** @description Repeatable. Keeps the parcels in any of these states. */
                status?: components["schemas"]["ParcelStatus"][];
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description One page. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ParcelQueueList"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    getParcel: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["parameters"]["ParcelId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The parcel. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ParcelDetail"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            500: components["responses"]["InternalError"];
        };
    };
    validateDelivery: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["parameters"]["ParcelId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["DeliveryValidation"];
            };
        };
        responses: {
            /** @description The request, validated. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["StaffAgentValidation"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflict"];
            500: components["responses"]["InternalError"];
        };
    };
    receiveParcel: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["parameters"]["ParcelId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ParcelMove"];
            };
        };
        responses: {
            /** @description The parcel is in `at_depot`. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ParcelMoveResult"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflict"];
            500: components["responses"]["InternalError"];
        };
    };
    foundParcel: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["parameters"]["ParcelId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ParcelMove"];
            };
        };
        responses: {
            /** @description The parcel is in `at_depot`. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ParcelMoveResult"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflict"];
            500: components["responses"]["InternalError"];
        };
    };
    handBackParcel: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["parameters"]["ParcelId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ParcelHandBack"];
            };
        };
        responses: {
            /** @description The parcel is `returned`. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ParcelMoveResult"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflict"];
            500: components["responses"]["InternalError"];
        };
    };
    declareLoss: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["parameters"]["ParcelId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["LossDeclarationCreate"];
            };
        };
        responses: {
            /** @description The same person had already declared it; the open declaration is returned. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["LossDeclaration"];
                };
            };
            /** @description The declaration is filed. */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["LossDeclaration"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflict"];
            500: components["responses"]["InternalError"];
        };
    };
    createParcelProof: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["parameters"]["ParcelId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ParcelProofRequest"];
            };
        };
        responses: {
            /** @description The proof is recorded (or was already): `verified`, or `rejected` for an offline proof the server refused. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ProofResult"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflict"];
            422: components["responses"]["RuleRefused"];
            500: components["responses"]["InternalError"];
        };
    };
    retryParcel: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["parameters"]["ParcelId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ParcelMove"];
            };
        };
        responses: {
            /** @description The parcel is in `at_depot`. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ParcelMoveResult"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflict"];
            422: components["responses"]["RuleRefused"];
            500: components["responses"]["InternalError"];
        };
    };
    returnParcel: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["parameters"]["ParcelId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ParcelReturn"];
            };
        };
        responses: {
            /** @description The parcel is `returning`. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ParcelMoveResult"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflict"];
            500: components["responses"]["InternalError"];
        };
    };
    requestAgentValidation: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["parameters"]["ParcelId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request of this parcel on this delivery mission, made now or before. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AgentValidation"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflict"];
            500: components["responses"]["InternalError"];
        };
    };
    weighParcel: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["parameters"]["ParcelId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ParcelWeighing"];
            };
        };
        responses: {
            /** @description The weight is stored. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ParcelWeight"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflict"];
            500: components["responses"]["InternalError"];
        };
    };
    createPasswordReset: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["PasswordResetRequest"];
            };
        };
        responses: {
            /** @description Done. */
            204: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            400: components["responses"]["ValidationFailed"];
            403: components["responses"]["AccessDenied"];
            422: components["responses"]["RuleRefused"];
            429: components["responses"]["TooManyAttempts"];
            500: components["responses"]["InternalError"];
        };
    };
    listPayments: {
        parameters: {
            query?: {
                /** @description The `next_cursor` of the previous page. */
                cursor?: components["parameters"]["Cursor"];
                /** @description Keeps the payments of one customer account's invoices. */
                customer_id?: components["schemas"]["ResourceId"];
                /** @description First `paid_on` day to keep. */
                from?: string;
                /** @description Keeps the payments of one invoice. */
                invoice_id?: components["schemas"]["ResourceId"];
                /** @description Page size. Default 20, maximum 100. Both are provisional values of the settings; the schema keeps the provisional maximum. */
                limit?: components["parameters"]["Limit"];
                /** @description Keeps the payments of one mode (A21 "Mode"). */
                method?: components["schemas"]["PaymentMethod"];
                /** @description Keeps valid or canceled payments. */
                status?: components["schemas"]["PaymentStatus"];
                /** @description Last `paid_on` day to keep. */
                to?: string;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description One page. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["PaymentList"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    createPayment: {
        parameters: {
            query?: never;
            header: {
                /** @description A UUID chosen by the client for one attempt. Kept 24 h with a fingerprint of the request. Same key and same content returns the first answer and does nothing again (R202). Same key and other content gives 409 KEY_REUSED. A second call that arrives while the first is running waits for it and gets the same answer; if the first is still running after the wait (30 s), 409 STATE_CONFLICT with the field `request` and the reason `busy` (#193): ask again with the same key. */
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["PaymentCreateRequest"];
            };
        };
        responses: {
            /** @description The payment is recorded. A replay with the same key and content answers 201 with the same body. */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Payment"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            409: components["responses"]["StateConflictOrKeyReused"];
            422: components["responses"]["RuleRefused"];
            500: components["responses"]["InternalError"];
        };
    };
    cancelPayment: {
        parameters: {
            query?: never;
            header: {
                /** @description A UUID chosen by the client for one attempt. Kept 24 h with a fingerprint of the request. Same key and same content returns the first answer and does nothing again (R202). Same key and other content gives 409 KEY_REUSED. A second call that arrives while the first is running waits for it and gets the same answer; if the first is still running after the wait (30 s), 409 STATE_CONFLICT with the field `request` and the reason `busy` (#193): ask again with the same key. */
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
            };
            path: {
                id: components["schemas"]["ResourceId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["PaymentCancelRequest"];
            };
        };
        responses: {
            /** @description The payment is canceled. A replay with the same key and content answers 200 with the same body. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Payment"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflictOrKeyReused"];
            500: components["responses"]["InternalError"];
        };
    };
    getPaymentProof: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["schemas"]["ResourceId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The file. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/pdf": string;
                    "image/jpeg": string;
                    "image/png": string;
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            500: components["responses"]["InternalError"];
        };
    };
    uploadPaymentProof: {
        parameters: {
            query?: never;
            header: {
                /** @description A UUID chosen by the client for one attempt. Kept 24 h with a fingerprint of the request. Same key and same content returns the first answer and does nothing again (R202). Same key and other content gives 409 KEY_REUSED. A second call that arrives while the first is running waits for it and gets the same answer; if the first is still running after the wait (30 s), 409 STATE_CONFLICT with the field `request` and the reason `busy` (#193): ask again with the same key. */
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
            };
            path: {
                id: components["schemas"]["ResourceId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "multipart/form-data": components["schemas"]["PaymentProofInput"];
            };
        };
        responses: {
            /** @description The proof is scanned and stored. The payment answers with `proof` set. A replay with the same key and file answers 201 with the same body. */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Payment"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflictOrKeyReused"];
            422: components["responses"]["RuleRefused"];
            500: components["responses"]["InternalError"];
            503: components["responses"]["ProviderUnavailable"];
        };
    };
    createPhoneCheck: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["PhoneCheckRequest"];
            };
        };
        responses: {
            /** @description A code was sent. */
            202: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["PhoneCheckSent"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            403: components["responses"]["AccessDenied"];
            429: components["responses"]["TooManyAttempts"];
            500: components["responses"]["InternalError"];
            503: components["responses"]["ProviderUnavailable"];
        };
    };
    verifyPhoneCheck: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["PhoneCheckVerifyRequest"];
            };
        };
        responses: {
            /** @description The code is right. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["PhoneCheckVerified"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            403: components["responses"]["AccessDenied"];
            422: components["responses"]["RuleRefused"];
            429: components["responses"]["TooManyAttempts"];
            500: components["responses"]["InternalError"];
        };
    };
    getPhoto: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["schemas"]["ResourceId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The image. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "image/jpeg": string;
                    "image/png": string;
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            500: components["responses"]["InternalError"];
        };
    };
    createPositions: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["PositionBatch"];
            };
        };
        responses: {
            /** @description The batch is processed (the new positions are recorded, the known ones ignored). */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["PositionBatchResult"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            409: components["responses"]["StateConflict"];
            500: components["responses"]["InternalError"];
        };
    };
    listPriceLists: {
        parameters: {
            query?: {
                /** @description Keeps the grids of one contract. */
                contract_id?: components["schemas"]["ResourceId"];
                /** @description The `next_cursor` of the previous page. */
                cursor?: components["parameters"]["Cursor"];
                /** @description `true` keeps only the grids that price an order created now. */
                in_force?: boolean;
                /** @description Page size. Default 20, maximum 100. Both are provisional values of the settings; the schema keeps the provisional maximum. */
                limit?: components["parameters"]["Limit"];
                /** @description Keeps the general grids, or the grids of the contracts. */
                scope?: "general" | "contract";
                /** @description Repeatable. Keeps the grids in any of these states. */
                status?: components["schemas"]["PriceListStatus"][];
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description One page. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["PriceListPage"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    createPriceList: {
        parameters: {
            query?: never;
            header: {
                /** @description A UUID chosen by the client for one attempt. Kept 24 h with a fingerprint of the request. Same key and same content returns the first answer and does nothing again (R202). Same key and other content gives 409 KEY_REUSED. A second call that arrives while the first is running waits for it and gets the same answer; if the first is still running after the wait (30 s), 409 STATE_CONFLICT with the field `request` and the reason `busy` (#193): ask again with the same key. */
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["PriceListCreate"];
            };
        };
        responses: {
            /** @description The grid is `draft`. A replay with the same key and content answers 201 with the same body. */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["PriceList"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflictOrKeyReused"];
            422: components["responses"]["RuleRefused"];
            500: components["responses"]["InternalError"];
        };
    };
    approvePriceList: {
        parameters: {
            query?: never;
            header: {
                /** @description A UUID chosen by the client for one attempt. Kept 24 h with a fingerprint of the request. Same key and same content returns the first answer and does nothing again (R202). Same key and other content gives 409 KEY_REUSED. A second call that arrives while the first is running waits for it and gets the same answer; if the first is still running after the wait (30 s), 409 STATE_CONFLICT with the field `request` and the reason `busy` (#193): ask again with the same key. */
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
            };
            path: {
                id: components["parameters"]["PriceListId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The grid is `approved`. A replay with the same key answers 200 with the same body. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["PriceList"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDeniedOrSameActor"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflictOrKeyReused"];
            500: components["responses"]["InternalError"];
        };
    };
    createPriceSimulation: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["PriceSimulationRequest"];
            };
        };
        responses: {
            /** @description The effect of the grid on the orders of the period. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["PriceSimulation"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflict"];
            422: components["responses"]["RuleRefused"];
            500: components["responses"]["InternalError"];
        };
    };
    listPromoCodes: {
        parameters: {
            query?: {
                /** @description The `next_cursor` of the previous page. */
                cursor?: components["parameters"]["Cursor"];
                /** @description Page size. Default 20, maximum 100. Both are provisional values of the settings; the schema keeps the provisional maximum. */
                limit?: components["parameters"]["Limit"];
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description One page. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["PromoCodePage"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    createPromoCode: {
        parameters: {
            query?: never;
            header: {
                /** @description A UUID chosen by the client for one attempt. Kept 24 h with a fingerprint of the request. Same key and same content returns the first answer and does nothing again (R202). Same key and other content gives 409 KEY_REUSED. A second call that arrives while the first is running waits for it and gets the same answer; if the first is still running after the wait (30 s), 409 STATE_CONFLICT with the field `request` and the reason `busy` (#193): ask again with the same key. */
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["PromoCodeCreate"];
            };
        };
        responses: {
            /** @description The code is `draft`. A replay with the same key and content answers 201 with the same body. */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["PromoCode"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            409: components["responses"]["StateConflictOrKeyReused"];
            422: components["responses"]["RuleRefused"];
            500: components["responses"]["InternalError"];
        };
    };
    approvePromoCode: {
        parameters: {
            query?: never;
            header: {
                /** @description A UUID chosen by the client for one attempt. Kept 24 h with a fingerprint of the request. Same key and same content returns the first answer and does nothing again (R202). Same key and other content gives 409 KEY_REUSED. A second call that arrives while the first is running waits for it and gets the same answer; if the first is still running after the wait (30 s), 409 STATE_CONFLICT with the field `request` and the reason `busy` (#193): ask again with the same key. */
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
            };
            path: {
                id: components["parameters"]["PromoCodeId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The code is approved. A replay with the same key answers 200 with the same body. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["PromoCode"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDeniedOrSameActor"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflictOrKeyReused"];
            500: components["responses"]["InternalError"];
        };
    };
    stopPromoCode: {
        parameters: {
            query?: never;
            header: {
                /** @description A UUID chosen by the client for one attempt. Kept 24 h with a fingerprint of the request. Same key and same content returns the first answer and does nothing again (R202). Same key and other content gives 409 KEY_REUSED. A second call that arrives while the first is running waits for it and gets the same answer; if the first is still running after the wait (30 s), 409 STATE_CONFLICT with the field `request` and the reason `busy` (#193): ask again with the same key. */
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
            };
            path: {
                id: components["parameters"]["PromoCodeId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The code is `stopped`. A replay with the same key answers 200 with the same body. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["PromoCode"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflictOrKeyReused"];
            500: components["responses"]["InternalError"];
        };
    };
    getProofImage: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["schemas"]["ResourceId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The image. `Cache-Control: private, no-store`: a personal image is never kept by a cache. */
            200: {
                headers: {
                    /** @description Always `private, no-store`. */
                    "Cache-Control"?: "private, no-store";
                    [name: string]: unknown;
                };
                content: {
                    "image/jpeg": string;
                    "image/png": string;
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            500: components["responses"]["InternalError"];
        };
    };
    createQuote: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["QuoteRequest"];
            };
        };
        responses: {
            /** @description The price. */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Quote"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            404: components["responses"]["NotFound"];
            422: components["responses"]["RuleRefused"];
            429: components["responses"]["TooManyAttempts"];
            500: components["responses"]["InternalError"];
        };
    };
    getQuote: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["parameters"]["QuoteId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The quote. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Quote"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            404: components["responses"]["NotFound"];
            410: components["responses"]["QuoteExpired"];
            500: components["responses"]["InternalError"];
        };
    };
    getRecipientLink: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description The bearer secret of the link (16 random bytes, 128 bits, as 22 base64url characters without padding). Never log it. */
                token: components["parameters"]["RecipientLinkTokenPath"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The recipient's view of the delivery. */
            200: {
                headers: {
                    /** @description Always `no-store`. */
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["RecipientLink"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            404: components["responses"]["NotFound"];
            429: components["responses"]["TooManyAttempts"];
            500: components["responses"]["InternalError"];
        };
    };
    updateRecipientLink: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description The bearer secret of the link (16 random bytes, 128 bits, as 22 base64url characters without padding). Never log it. */
                token: components["parameters"]["RecipientLinkTokenPath"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["RecipientLinkUpdate"];
            };
        };
        responses: {
            /** @description Applied; the link as it is now. */
            200: {
                headers: {
                    /** @description Always `no-store`. */
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["RecipientLink"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflict"];
            422: components["responses"]["RuleRefused"];
            429: components["responses"]["TooManyAttempts"];
            500: components["responses"]["InternalError"];
        };
    };
    createRefund: {
        parameters: {
            query?: never;
            header: {
                /** @description A UUID chosen by the client for one attempt. Kept 24 h with a fingerprint of the request. Same key and same content returns the first answer and does nothing again (R202). Same key and other content gives 409 KEY_REUSED. A second call that arrives while the first is running waits for it and gets the same answer; if the first is still running after the wait (30 s), 409 STATE_CONFLICT with the field `request` and the reason `busy` (#193): ask again with the same key. */
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["RefundCreateRequest"];
            };
        };
        responses: {
            /** @description The refund is recorded. A replay with the same key and content answers 201 with the same body. */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Refund"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            409: components["responses"]["StateConflictOrKeyReused"];
            422: components["responses"]["RuleRefused"];
            500: components["responses"]["InternalError"];
        };
    };
    getDelaysReport: {
        parameters: {
            query: {
                /** @description First day of the period (Africa/Tunis), included. */
                from: string;
                /** @description Last day of the period (Africa/Tunis), included. */
                to: string;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The report. A period with no promise gives zeros and an empty list of zones. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DelaysReport"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    getDriversReport: {
        parameters: {
            query: {
                /** @description First day of the period (Africa/Tunis), included. */
                from: string;
                /** @description Last day of the period (Africa/Tunis), included. */
                to: string;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The report. A period with no mission gives zeros and an empty list. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DriversReport"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    getOrdersReport: {
        parameters: {
            query: {
                /** @description First day of the period (Africa/Tunis), included. */
                from: string;
                /** @description Last day of the period (Africa/Tunis), included. */
                to: string;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The report. A period with no order gives zeros and empty lists. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["OrdersReport"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    getResultsReport: {
        parameters: {
            query: {
                /** @description First day of the period (Africa/Tunis), included. */
                from: string;
                /** @description Last day of the period (Africa/Tunis), included. */
                to: string;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The report. A period with nothing gives zeros and empty lists. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ResultsReport"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    listRoleChanges: {
        parameters: {
            query?: {
                /** @description The `next_cursor` of the previous page. */
                cursor?: components["parameters"]["Cursor"];
                /** @description Page size. Default 20, maximum 100. Both are provisional values of the settings; the schema keeps the provisional maximum. */
                limit?: components["parameters"]["Limit"];
                /** @description Repeatable. Keeps the changes in any of these states. */
                status?: components["schemas"]["RoleChangeStatus"][];
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description One page. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["RoleChangePage"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    approveRoleChange: {
        parameters: {
            query?: never;
            header: {
                /** @description A UUID chosen by the client for one attempt. Kept 24 h with a fingerprint of the request. Same key and same content returns the first answer and does nothing again (R202). Same key and other content gives 409 KEY_REUSED. A second call that arrives while the first is running waits for it and gets the same answer; if the first is still running after the wait (30 s), 409 STATE_CONFLICT with the field `request` and the reason `busy` (#193): ask again with the same key. */
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
            };
            path: {
                id: components["parameters"]["RoleChangeId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The change is `approved`. A replay with the same key answers 200 with the same body. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["RoleChange"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDeniedOrSameActor"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflictOrKeyReused"];
            500: components["responses"]["InternalError"];
        };
    };
    listRounds: {
        parameters: {
            query?: {
                /** @description A day in Africa/Tunis. Today when absent. */
                day?: components["parameters"]["RoundDay"];
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The rounds of the day. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["RoundList"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    createRound: {
        parameters: {
            query?: never;
            header: {
                /** @description A UUID chosen by the client for one attempt. Kept 24 h with a fingerprint of the request. Same key and same content returns the first answer and does nothing again (R202). Same key and other content gives 409 KEY_REUSED. A second call that arrives while the first is running waits for it and gets the same answer; if the first is still running after the wait (30 s), 409 STATE_CONFLICT with the field `request` and the reason `busy` (#193): ask again with the same key. */
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["RoundWrite"];
            };
        };
        responses: {
            /** @description The round. A replay with the same key and content answers 201 with the same body. */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Round"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflictOrKeyReused"];
            422: components["responses"]["RuleRefused"];
            500: components["responses"]["InternalError"];
        };
    };
    getRound: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description The round. */
                id: components["parameters"]["RoundId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The round. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Round"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            500: components["responses"]["InternalError"];
        };
    };
    updateRound: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description The round. */
                id: components["parameters"]["RoundId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["RoundUpdate"];
            };
        };
        responses: {
            /** @description The round after the change. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Round"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflict"];
            422: components["responses"]["RuleRefused"];
            500: components["responses"]["InternalError"];
        };
    };
    cancelRound: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description The round. */
                id: components["parameters"]["RoundId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Canceled. */
            204: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflict"];
            500: components["responses"]["InternalError"];
        };
    };
    assignRound: {
        parameters: {
            query?: never;
            header: {
                /** @description A UUID chosen by the client for one attempt. Kept 24 h with a fingerprint of the request. Same key and same content returns the first answer and does nothing again (R202). Same key and other content gives 409 KEY_REUSED. A second call that arrives while the first is running waits for it and gets the same answer; if the first is still running after the wait (30 s), 409 STATE_CONFLICT with the field `request` and the reason `busy` (#193): ask again with the same key. */
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
            };
            path: {
                /** @description The round. */
                id: components["parameters"]["RoundId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["RoundAssignmentCreate"];
            };
        };
        responses: {
            /** @description The round, with its driver. A replay answers 200 with the same body. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Round"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflictOrKeyReused"];
            422: components["responses"]["RuleRefused"];
            500: components["responses"]["InternalError"];
        };
    };
    listRoundDrivers: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description The round. */
                id: components["parameters"]["RoundId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The drivers. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["RoundDriverList"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            500: components["responses"]["InternalError"];
        };
    };
    listServices: {
        parameters: {
            query?: {
                /** @description ADM8 (R206, BO-04). Staff only (Agent, Opérations, Admin), as `customer_id` of `createQuote`: the customer account a phone order is for, so the offers are those of the grid that prices it. Any other caller who sends it gets 400 VALIDATION_FAILED, reason `staffOnly`. An unknown, closed, staff or driver account answers 404. */
                customer_id?: components["schemas"]["ResourceId"];
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The catalog. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ServiceCatalog"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            404: components["responses"]["NotFound"];
            500: components["responses"]["InternalError"];
        };
    };
    createSession: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["SignInRequest"];
            };
        };
        responses: {
            /** @description Signed in. */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Me"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            429: components["responses"]["TooManyAttempts"];
            500: components["responses"]["InternalError"];
        };
    };
    deleteSession: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Signed out. The session is removed from Redis. */
            204: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    createGoogleSession: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["GoogleSignInRequest"];
            };
        };
        responses: {
            /** @description Signed in. */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Me"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            422: components["responses"]["RuleRefused"];
            429: components["responses"]["TooManyAttempts"];
            500: components["responses"]["InternalError"];
            503: components["responses"]["ProviderUnavailable"];
        };
    };
    listSettingChanges: {
        parameters: {
            query?: {
                /** @description Keeps the changes of the credit ceiling of one contract. */
                contract_id?: components["schemas"]["ResourceId"];
                /** @description The `next_cursor` of the previous page. */
                cursor?: components["parameters"]["Cursor"];
                /** @description Page size. Default 20, maximum 100. Both are provisional values of the settings; the schema keeps the provisional maximum. */
                limit?: components["parameters"]["Limit"];
                /** @description Keeps the changes of one setting. */
                setting?: components["schemas"]["SettingChangeName"];
                /** @description Repeatable. Keeps the changes in any of these states. */
                status?: components["schemas"]["SettingChangeStatus"][];
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description One page. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["SettingChangePage"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    createSettingChange: {
        parameters: {
            query?: never;
            header: {
                /** @description A UUID chosen by the client for one attempt. Kept 24 h with a fingerprint of the request. Same key and same content returns the first answer and does nothing again (R202). Same key and other content gives 409 KEY_REUSED. A second call that arrives while the first is running waits for it and gets the same answer; if the first is still running after the wait (30 s), 409 STATE_CONFLICT with the field `request` and the reason `busy` (#193): ask again with the same key. */
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["SettingChangeCreate"];
            };
        };
        responses: {
            /** @description The change is `pending`. A replay with the same key and content answers 201 with the same body. */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["SettingChange"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflictOrKeyReused"];
            422: components["responses"]["RuleRefused"];
            500: components["responses"]["InternalError"];
        };
    };
    approveSettingChange: {
        parameters: {
            query?: never;
            header: {
                /** @description A UUID chosen by the client for one attempt. Kept 24 h with a fingerprint of the request. Same key and same content returns the first answer and does nothing again (R202). Same key and other content gives 409 KEY_REUSED. A second call that arrives while the first is running waits for it and gets the same answer; if the first is still running after the wait (30 s), 409 STATE_CONFLICT with the field `request` and the reason `busy` (#193): ask again with the same key. */
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
            };
            path: {
                id: components["parameters"]["SettingChangeId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The change is `approved` and in force. A replay with the same key answers 200 with the same body. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["SettingChange"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDeniedOrSameActor"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflictOrKeyReused"];
            500: components["responses"]["InternalError"];
        };
    };
    listSettings: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Every setting. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["SettingList"];
                };
            };
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    acceptStaffInvitation: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["StaffInvitationAccept"];
            };
        };
        responses: {
            /** @description Done. */
            204: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            400: components["responses"]["ValidationFailed"];
            404: components["responses"]["NotFound"];
            422: components["responses"]["RuleRefused"];
            429: components["responses"]["TooManyAttempts"];
            500: components["responses"]["InternalError"];
        };
    };
    openStaffInvitation: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["StaffInvitationOpen"];
            };
        };
        responses: {
            /** @description The invitation. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["StaffInvitationSetup"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            404: components["responses"]["NotFound"];
            429: components["responses"]["TooManyAttempts"];
            500: components["responses"]["InternalError"];
        };
    };
    createStaffSession: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["StaffSignInRequest"];
            };
        };
        responses: {
            /** @description Signed in. */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Me"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            429: components["responses"]["TooManyAttempts"];
            500: components["responses"]["InternalError"];
        };
    };
    getStaging: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The switch, true on staging only. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        staging_enrol: boolean;
                    };
                };
            };
            500: components["responses"]["InternalError"];
        };
    };
    listSurcharges: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The three surcharges. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["SurchargeList"];
                };
            };
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    updateSurcharge: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description A surcharge. */
                code: components["parameters"]["SurchargeCode"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["SurchargeSwitch"];
            };
        };
        responses: {
            /** @description The surcharge as it is now. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Surcharge"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            422: components["responses"]["RuleRefused"];
            500: components["responses"]["InternalError"];
        };
    };
    createTicketAttachment: {
        parameters: {
            query?: never;
            header: {
                /** @description A UUID chosen by the client for one attempt. Kept 24 h with a fingerprint of the request. Same key and same content returns the first answer and does nothing again (R202). Same key and other content gives 409 KEY_REUSED. A second call that arrives while the first is running waits for it and gets the same answer; if the first is still running after the wait (30 s), 409 STATE_CONFLICT with the field `request` and the reason `busy` (#193): ask again with the same key. */
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "multipart/form-data": components["schemas"]["TicketAttachmentInput"];
            };
        };
        responses: {
            /** @description The file is scanned and stored, waiting to be sent. */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["TicketAttachment"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            409: components["responses"]["StateConflictOrKeyReused"];
            422: components["responses"]["RuleRefused"];
            429: components["responses"]["TooManyAttempts"];
            500: components["responses"]["InternalError"];
            503: components["responses"]["ProviderUnavailable"];
        };
    };
    listTicketTemplates: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The templates. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["TicketTemplate"][];
                };
            };
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    createTicketTemplate: {
        parameters: {
            query?: never;
            header: {
                /** @description A UUID chosen by the client for one attempt. Kept 24 h with a fingerprint of the request. Same key and same content returns the first answer and does nothing again (R202). Same key and other content gives 409 KEY_REUSED. A second call that arrives while the first is running waits for it and gets the same answer; if the first is still running after the wait (30 s), 409 STATE_CONFLICT with the field `request` and the reason `busy` (#193): ask again with the same key. */
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["TicketTemplateCreate"];
            };
        };
        responses: {
            /** @description The template. A replay with the same key and content answers 201 with the same body. */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["TicketTemplate"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            409: components["responses"]["StateConflictOrKeyReused"];
            422: components["responses"]["RuleRefused"];
            500: components["responses"]["InternalError"];
        };
    };
    updateTicketTemplate: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description A reply template of the claims. */
                id: components["parameters"]["TicketTemplateId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["TicketTemplateUpdate"];
            };
        };
        responses: {
            /** @description Saved. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["TicketTemplate"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            422: components["responses"]["RuleRefused"];
            500: components["responses"]["InternalError"];
        };
    };
    listTickets: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The claims. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["TicketSummary"][];
                };
            };
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    createTicket: {
        parameters: {
            query?: never;
            header: {
                /** @description A UUID chosen by the client for one attempt. Kept 24 h with a fingerprint of the request. Same key and same content returns the first answer and does nothing again (R202). Same key and other content gives 409 KEY_REUSED. A second call that arrives while the first is running waits for it and gets the same answer; if the first is still running after the wait (30 s), 409 STATE_CONFLICT with the field `request` and the reason `busy` (#193): ask again with the same key. */
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["TicketInput"];
            };
        };
        responses: {
            /** @description The claim is open. */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["TicketCreated"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            409: components["responses"]["StateConflictOrKeyReused"];
            422: components["responses"]["RuleRefused"];
            429: components["responses"]["TooManyAttempts"];
            500: components["responses"]["InternalError"];
        };
    };
    getTicket: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description The claim's reference `T-NNNN` (the cahier's `{id}`). */
                id: components["parameters"]["TicketRef"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The claim. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["TicketDetail"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            500: components["responses"]["InternalError"];
        };
    };
    updateTicket: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description The claim's reference `T-NNNN` (the cahier's `{id}`). */
                id: components["parameters"]["TicketRef"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["TicketUpdate"];
            };
        };
        responses: {
            /** @description The claim as it is now. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["StaffTicket"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflict"];
            422: components["responses"]["RuleRefused"];
            500: components["responses"]["InternalError"];
        };
    };
    getTicketAttachment: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                attachment_id: components["schemas"]["ResourceId"];
                /** @description The claim's reference `T-NNNN` (the cahier's `{id}`). */
                id: components["parameters"]["TicketRef"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The file. */
            200: {
                headers: {
                    "Cache-Control"?: "private, no-store";
                    "Content-Disposition"?: string;
                    "X-Content-Type-Options"?: "nosniff";
                    [name: string]: unknown;
                };
                content: {
                    "application/pdf": string;
                    "image/jpeg": string;
                    "image/png": string;
                    "image/webp": string;
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            422: components["responses"]["RuleRefused"];
            500: components["responses"]["InternalError"];
            503: components["responses"]["ProviderUnavailable"];
        };
    };
    createTicketMessage: {
        parameters: {
            query?: never;
            header: {
                /** @description A UUID chosen by the client for one attempt. Kept 24 h with a fingerprint of the request. Same key and same content returns the first answer and does nothing again (R202). Same key and other content gives 409 KEY_REUSED. A second call that arrives while the first is running waits for it and gets the same answer; if the first is still running after the wait (30 s), 409 STATE_CONFLICT with the field `request` and the reason `busy` (#193): ask again with the same key. */
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
            };
            path: {
                /** @description The claim's reference `T-NNNN` (the cahier's `{id}`). */
                id: components["parameters"]["TicketRef"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["TicketMessageInput"];
            };
        };
        responses: {
            /** @description The message is added. */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["TicketMessage"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflictOrKeyReused"];
            422: components["responses"]["RuleRefused"];
            500: components["responses"]["InternalError"];
        };
    };
    getTicketProofs: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description The claim's reference `T-NNNN` (the cahier's `{id}`). */
                id: components["parameters"]["TicketRef"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The proofs. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["OrderProofs"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            500: components["responses"]["InternalError"];
        };
    };
    getTicketProofImage: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description The claim's reference `T-NNNN` (the cahier's `{id}`). */
                id: components["parameters"]["TicketRef"];
                image_id: components["schemas"]["ResourceId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The image. `Cache-Control: private, no-store`: a personal image is never kept by a cache. */
            200: {
                headers: {
                    /** @description Always `private, no-store`. */
                    "Cache-Control"?: "private, no-store";
                    [name: string]: unknown;
                };
                content: {
                    "image/jpeg": string;
                    "image/png": string;
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            500: components["responses"]["InternalError"];
        };
    };
    reopenTicket: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description The claim's reference `T-NNNN` (the cahier's `{id}`). */
                id: components["parameters"]["TicketRef"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The claim as it is now. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["TicketSummary"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflict"];
            500: components["responses"]["InternalError"];
        };
    };
    getStaffTicket: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description The claim's reference `T-NNNN` (the cahier's `{id}`). */
                id: components["parameters"]["TicketRef"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The claim. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["StaffTicket"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            500: components["responses"]["InternalError"];
        };
    };
    listTicketAssignees: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The staff, by name. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["TicketAssignee"][];
                };
            };
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    listTicketQueue: {
        parameters: {
            query?: {
                /** @description Keeps one category (`contact` for the contact requests). An unknown one answers an empty page. */
                category?: string;
                /** @description The `next_cursor` of the previous page. */
                cursor?: components["parameters"]["Cursor"];
                /** @description Page size. Default 20, maximum 100. Both are provisional values of the settings; the schema keeps the provisional maximum. */
                limit?: components["parameters"]["Limit"];
                /** @description Keeps one priority. */
                priority?: components["schemas"]["TicketPriority"];
                /** @description Which part of the queue; `open` when absent. */
                view?: components["schemas"]["TicketQueueView"];
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description One page and the counts of the tabs. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["TicketQueuePage"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    getTracking: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                number: components["parameters"]["TrackingNumberPath"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The public tracking. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["PublicTracking"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            404: components["responses"]["NotFound"];
            429: components["responses"]["TooManyAttempts"];
            500: components["responses"]["InternalError"];
        };
    };
    listStaffUsers: {
        parameters: {
            query?: {
                /** @description The `next_cursor` of the previous page. */
                cursor?: components["parameters"]["Cursor"];
                /** @description Page size. Default 20, maximum 100. Both are provisional values of the settings; the schema keeps the provisional maximum. */
                limit?: components["parameters"]["Limit"];
                /** @description Repeatable. Keeps the accounts with any of these roles. */
                role?: components["schemas"]["StaffRole"][];
                /** @description Repeatable. Keeps the accounts in any of these states. */
                status?: components["schemas"]["StaffUserStatus"][];
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description One page. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["StaffUserPage"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    createStaffUser: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["StaffUserCreate"];
            };
        };
        responses: {
            /** @description Created, `invited` or `awaiting_approval`. */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["StaffUser"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            409: components["responses"]["StateConflict"];
            422: components["responses"]["RuleRefused"];
            429: components["responses"]["TooManyAttempts"];
            500: components["responses"]["InternalError"];
        };
    };
    updateStaffUser: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["parameters"]["StaffUserId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["StaffUserUpdate"];
            };
        };
        responses: {
            /** @description The account after the call. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["StaffUser"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflict"];
            429: components["responses"]["TooManyAttempts"];
            500: components["responses"]["InternalError"];
        };
    };
    resendStaffInvitation: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: components["parameters"]["StaffUserId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Sent. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["StaffUser"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflict"];
            429: components["responses"]["TooManyAttempts"];
            500: components["responses"]["InternalError"];
        };
    };
    listVehicles: {
        parameters: {
            query?: {
                /** @description The `next_cursor` of the previous page. */
                cursor?: components["parameters"]["Cursor"];
                /** @description True keeps the vehicles in service, false those taken out of service. Without it, all of them. */
                in_service?: boolean;
                /** @description Page size. Default 20, maximum 100. Both are provisional values of the settings; the schema keeps the provisional maximum. */
                limit?: components["parameters"]["Limit"];
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description One page. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["VehicleList"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    createVehicle: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["VehicleCreate"];
            };
        };
        responses: {
            /** @description Added, in service. */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Vehicle"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            409: components["responses"]["StateConflict"];
            422: components["responses"]["RuleRefused"];
            500: components["responses"]["InternalError"];
        };
    };
    getVehicle: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description The id of a vehicle. */
                id: components["parameters"]["VehicleId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The vehicle. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Vehicle"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            500: components["responses"]["InternalError"];
        };
    };
    updateVehicle: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description The id of a vehicle. */
                id: components["parameters"]["VehicleId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["VehicleChange"];
            };
        };
        responses: {
            /** @description The vehicle as it is now. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Vehicle"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflict"];
            422: components["responses"]["RuleRefused"];
            500: components["responses"]["InternalError"];
        };
    };
    getWeeklyControl: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description The Monday that starts the week, `YYYY-MM-DD` in Africa/Tunis, from 2000 on. The running week gives its lists so far. */
                week: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The control of the week. A week with nothing gives empty lists. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["WeeklyControl"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    checkWeeklyControl: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description The Monday that starts the week, `YYYY-MM-DD` in Africa/Tunis, from 2000 on. */
                week: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The mark of the week. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["WeeklyControlCheck"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            422: components["responses"]["RuleRefused"];
            500: components["responses"]["InternalError"];
        };
    };
    createZoneCheck: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ZoneCheckRequest"];
            };
        };
        responses: {
            /** @description The zone and the services offered there. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ZoneCheck"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            429: components["responses"]["TooManyAttempts"];
            500: components["responses"]["InternalError"];
        };
    };
    listZoneOutlines: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The served zones. Empty when none is active. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ZoneOutlines"];
                };
            };
            429: components["responses"]["TooManyAttempts"];
            500: components["responses"]["InternalError"];
        };
    };
    listZones: {
        parameters: {
            query?: {
                /** @description The `next_cursor` of the previous page. */
                cursor?: components["parameters"]["Cursor"];
                /** @description Page size. Default 20, maximum 100. Both are provisional values of the settings; the schema keeps the provisional maximum. */
                limit?: components["parameters"]["Limit"];
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description One page. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ZoneList"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
    createZone: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ZoneCreate"];
            };
        };
        responses: {
            /** @description Created. */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ZoneSaved"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            409: components["responses"]["StateConflict"];
            422: components["responses"]["RuleRefused"];
            500: components["responses"]["InternalError"];
        };
    };
    updateZone: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description A delivery zone. */
                id: components["parameters"]["ZoneId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ZoneUpdate"];
            };
        };
        responses: {
            /** @description Saved. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ZoneSaved"];
                };
            };
            400: components["responses"]["ValidationFailed"];
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["StateConflict"];
            422: components["responses"]["RuleRefused"];
            500: components["responses"]["InternalError"];
        };
    };
    getZonesMap: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Every zone. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ZoneMap"];
                };
            };
            401: components["responses"]["AuthRequired"];
            403: components["responses"]["AccessDenied"];
            500: components["responses"]["InternalError"];
        };
    };
}
