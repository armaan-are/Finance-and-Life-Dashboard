# Application agent: implementation and verification

Work → Application agent stores the confirmed applicant profile, canonical LaTeX resume, and application runs. Find internships → Apply with agent starts a selected listing. Existing unresolved or submitted runs prevent another run for the same listing.

The cockpit shows the current employer page, the exact browser step, application queue, and combined run/model activity. Selecting a run changes the visible browser stage. Settings are grouped separately so the default view stays focused on the work in progress.

## Current workflow

1. Confirm applicant facts and save the canonical resume. The profile email must agree with the resume email.
2. Choose whether applications you start should submit automatically. This permission is captured for each new run; changing the setting does not authorize old runs.
3. A dedicated Chrome profile opens the listing. The worker extracts the job description and returns control while Codex CLI tailors the resume using existing facts.
4. Tectonic compiles the version into a PDF asynchronously. Compilation errors are reported. Each run exposes both source and PDF. Compilation can be retried without re-tailoring.
5. One Playwright worker at a time fills forms, including frames and common native and ARIA controls. Only fields labelled Resume/CV receive the resume PDF.
6. General confirmed answers can be reused by exact normalized question. Legal, eligibility, salary, location, and employer-specific answers remain scoped to the run. Supported narrative questions can receive short generated answers with an exact supporting resume quotation; drafts are stored per application.
7. When ordinary navigation labels are unfamiliar, Codex receives a capped visible-page snapshot and may select one exact candidate action. The model cannot invent selectors or choose final submission, certification, signature, consent, deletion, or unrelated actions; deterministic Playwright code performs the selected click.
8. Missing facts, account verification, passwords, CAPTCHAs, unsupported controls, and unauthorized certification actions pause with a visible reason. Answer questions or complete the browser step, then resume. The browser stays open after the worker disconnects.
9. Before submission the worker validates fields and records intent. Automatic mode uses saved run authorization; manual mode displays Approve & submit application.
10. Recognizable employer receipt text is required. Success updates the run, application, history, and queue in one SQLite transaction. Missing receipt produces submission_unknown, which cannot be automatically retried.

## Internship autopilot

Autopilot is an explicit, persistent batch mode and is off until **Resume autopilot** is confirmed. A batch may target up to 1,000 confirmed employer submissions. Blocked or failed attempts do not consume that goal: the scheduler keeps taking untouched listings until the receipt goal is met or the saved queue is exhausted. Before starting, Lifepane requires a complete contact/address profile, work-authorization facts, a matching canonical-resume email, automatic-submission authorization, explicit authorization to certify the accuracy of confirmed facts, Codex CLI, and the PDF compiler. Pausing and resuming continues the same batch and progress counters.

Starting autopilot saves the visible profile, permissions, and resume settings first. This prevents a newly enabled auto-submit setting from being ignored because it had not yet been saved.

The scheduler runs one employer workflow at a time. Listings explicitly marked **Will apply** are selected first, then preferred locations, then source order. It continues past applications that pause for CAPTCHA, verification, a missing fact, or an unsupported control, preserving those runs for later review. Authorized accuracy attestations can be completed automatically from confirmed facts, and voluntary demographic questions use the site's decline/prefer-not-to-answer choice when available. Autopilot tabs are closed after a human-only checkpoint so a large batch does not leave hundreds of browser tabs open; resuming reopens and refills the application from confirmed data.

Codex CLI is used for fact-preserving resume tailoring, supported narrative answers, and unfamiliar navigation labels. The AIHawk-style browser fallback gives the model only capped visible text and an allowlist of exact candidate controls; deterministic code owns the page action and all safety exclusions. DOM inspection, known-field filling, PDF upload, final submission, receipt verification, persistence, and queue decisions remain deterministic. Transient browser or Codex failures receive at most two automatic retries. Usage and rate limits put the entire batch into a persisted cooldown instead of repeatedly starting doomed model calls. While a batch is running or cooling down, Lifepane uses macOS `caffeinate` to prevent system sleep; the lock ends when the batch is paused, completed, or the app exits. Pause stops new applications after the currently running workflow reaches a checkpoint.

A confirmed transcript PDF can be saved once in Agent setup and is uploaded only to controls labelled Transcript or Academic record. Resume PDFs remain restricted to Resume/CV fields. When an employer requires an account, Lifepane uses the confirmed applicant email and generates a unique password in macOS Keychain. The ATS account table records the host, email, Keychain service, and last-used time without placing passwords in SQLite or browser logs. The exact tailored resume version remains linked from the corresponding application row and run.

Selecting a goal of 1,000 does not guarantee 1,000 submissions. Lifepane now measures the goal only with recognizable employer receipts, but closed jobs, employer account verification, CAPTCHAs, signatures, site changes, missing facts, Codex account limits, and a queue smaller than the selected target can still exhaust the queue early. The cockpit reports confirmed, attempted, blocked, and remaining counts plus the exact shortfall.

## Recovery and security

On restart, unfinished workers become interrupted/blocked. Interrupted submissions become submission_unknown. Tabs are reused by exact recorded URL. Ready new work is serviced by a serial queue. Usage-limit errors are not retried in a loop.

Failed and blocked attempts can be dismissed without deleting their audit trail. Submitting, unknown-outcome, and submitted runs cannot be dismissed.

Cross-origin API requests are rejected. Worker mutation routes require a per-process token. Password values are not returned by form inspection. Applicant data, browser state, PDFs, and model artifacts remain in the private data directory.

## Coverage and verification limits

Detection recognizes Greenhouse, Lever, Ashby, Workday, iCIMS, SmartRecruiters, SuccessFactors, and Taleo. Detection does not imply every tenant has been verified. Shared support includes native inputs/selects, checkbox/radio groups, iframe forms, ARIA comboboxes, named uploads, common continuation actions, popups, and receipt phrases. Custom work-history editors, complex dates, closed shadow roots, account walls, verification, and signatures may require assistance.

`npm test` runs policy checks. `LIFEPANE_BROWSER_TESTS=1 npm test` enables isolated local Chrome/server integration tests. They cover approvals, uploads, iframes, missing fields, unknown receipts, restart recovery, protected endpoints, and autopilot start/pause persistence. The full pipeline test uses a fixture model response and the real PDF compiler, then checks discovery, compilation, upload, receipt, tracker/history updates, and duplicate prevention. It does not prove model quality or live employer acceptance.

## Dependencies

- Node.js, SQLite CLI, Google Chrome, and playwright-core (npm dependency).
- Tectonic (`brew install tectonic`). First compilation downloads missing TeX packages; later runs reuse the cache. `LIFEPANE_TECTONIC_PATH` overrides its path.
- Existing Codex CLI login, gpt-5.5 with low reasoning; `LIFEPANE_CODEX_PATH` overrides the executable. Model calls are limited to tailoring, supported narrative answers, and allowlisted navigation fallback.
- `LIFEPANE_URL`: defaults to http://127.0.0.1:3000.
- `CHROME_CDP_URL`: defaults to http://127.0.0.1:9223.
- `LIFEPANE_CHROME_PROFILE`: required for manual worker use; the server supplies a dedicated directory.
- `LIFEPANE_AGENT_PAUSED=1`: disables automatic queue dispatch for diagnostics.
- `LIFEPANE_AUTOPILOT_SKIP_REFRESH=1`: test-only switch that starts a batch from the saved queue without refreshing the upstream source.
- `LIFEPANE_DISABLE_WAKE_LOCK=1`: disables the macOS sleep-prevention child process for isolated tests or diagnostics.
- `npm run agent:inspect`: metadata inspection without opening a browser or calling a model.

## Repository research — September 15, 2026

- [AIHawk](https://github.com/feder-cr/AIHawk), current commit `dc06c1dac7e4a82cfc05247fd98d5264ce875190`: the project is now a generic local browser agent built around `invisible_playwright`, not the earlier LinkedIn-specific application bot. Its useful product patterns are one persistent real-browser session, visible browser frames, an inspect-act-verify loop, capped truthful activity output, and distinct waiting/stopped/error states. Its pre-rewrite documentation also describes separating semantic form decisions from deterministic connector actions. Lifepane adopts those patterns in its job-specific cockpit and constrained navigation fallback while retaining its local Codex CLI, SQLite audit trail, exact final-submit authorization, and employer-receipt requirement. No AIHawk source was copied and its Python/OpenRouter runtime was not added.
- AIHawk's current README declares MIT for material distributed after September 2, 2026 and notes that older distributed versions remain AGPL-3.0. This implementation uses the maintained architecture and the historical public design notes without copying the retired provider code.
- AIHawk 0.68.0 declares Windows and Linux browser-engine support; Lifepane runs on macOS arm64. The maintained package therefore cannot replace Lifepane's live browser transport on this machine, and the retired application-provider plugins are not present in the repository. Lifepane does not vendor the old project or silently launch a disconnected second browser.

- [Microsoft Playwright](https://github.com/microsoft/playwright), Apache-2.0: adopted playwright-core for browser actions and frames. [Frames](https://playwright.dev/docs/frames) and [form actions](https://playwright.dev/docs/input) informed integration.
- [Tectonic](https://github.com/tectonic-typesetting/tectonic): used the installed engine for the existing LaTeX template, in untrusted mode with private compilation directories.
- [browser-use](https://github.com/browser-use/browser-use): considered as a general browser-agent alternative; not added because it introduces another model/runtime stack.
- [Auto-Fill-Forms](https://github.com/w4seemdev/Auto-Fill-Forms): reviewed its ATS playbook, scoped answer memory, duplicate checking, and verification handoffs. It is a playbook rather than an application-code library; no source was copied.

New application logic is original. Dependency licenses remain with their packages. Repository coverage claims are not treated as proof of live compatibility.
