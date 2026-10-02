# Lifepane application agent

> Historical design notes. See [the current implementation and verification report](application-agent-status.md) for the shipped workflow, automatic submission, PDF compilation, and current limitations. Some original behavior described below has been replaced.

The Work page is the control plane for internship applications. It separates deterministic browser work from the small number of steps that need semantic judgment.

## Workflow

1. Open **Work → Application agent** and save confirmed applicant facts plus the complete LaTeX resume source. Lifepane keeps exactly one editable canonical template.
2. Open **Find internships**, choose a listing, and select **Apply with agent**.
3. Lifepane opens the employer page in its dedicated persistent Chrome profile, extracts the job description from the page DOM, copies the canonical template, and launches the locally installed Codex CLI with `gpt-5.5`, low reasoning, structured JSON output, and an ephemeral session. It uses your existing Codex login—there is no OpenAI API key in Lifepane and no job-description paste step. Tailoring never mutates the canonical template.
4. Download and review the exact `.tex` artifact. A new edit creates a new version; the Work table always links to the version assigned to that application.
5. The DOM-first runner continues automatically, fills confirmed fields, and selects safe Apply, Next, and Continue actions. It can answer confirmed U.S. citizenship, U.S. work authorization, no-sponsorship, and location-preference questions. It attempts to accept Chrome's suggested password without reading or storing it. It pauses for unknown facts, unavailable password suggestions, CAPTCHAs, signatures/certifications, resume uploads without a compiled PDF, and the final Submit button.
6. A paused run lists every question it stopped on directly in its card. Answer them there and the run continues from where it stopped. See *Answer memory* below.
7. A run that reaches the last step shows **Approve & submit application**. Only that button lets the agent press the employer's final Submit. Once the submission goes through, Lifepane marks the work application **Applied** with today's date, records the status history entry, and archives the internship as applied.

A run never sits idle waiting to be pushed: whenever it becomes ready — after tailoring finishes, after answers are confirmed, or after you approve the submission — Lifepane starts the browser runner itself.

The Application agent displays the active Codex JSONL event stream in its built-in terminal panel. The panel polls local Lifepane state; it does not spend model tokens.

## Answer memory

Application forms ask the same handful of questions with different wording. Every answer you confirm on a paused run is saved under a normalized form of the question, so the next application answers it without pausing. The runs panel header shows how many answers are stored, and each run reports which ones it reused.

Matching ignores punctuation, casing, and `required` markers, and falls back to containment for longer questions, so "Are you legally authorized to work in the US? *" matches an answer stored from "Are you legally authorized to work in the US".

Radio and checkbox groups are matched on the group's real question — recovered from the `fieldset` legend, the `aria-label` of a `radiogroup`, or the surrounding text — rather than the individual option label, which is usually just "Yes".

Stored answers are listed at `GET /api/work/agent/answer-memory` and removed with `DELETE /api/work/agent/answer-memory/:id`.

## Resuming without losing progress

When a run resumes, the runner reattaches to the tab that already holds the half-filled application instead of reopening the listing, so previously entered fields survive. It only reattaches to a tab belonging to a run that has already checkpointed from the browser, and only on an exact URL match or when exactly one tab is open on that host — a leftover tab from an earlier application to the same employer is never hijacked.

## Low-usage browser bridge

Lifepane starts and reuses a separate Chrome application profile automatically so the runner does not interfere with normal browsing. For manual debugging, the equivalent command is:

```sh
open -na "Google Chrome" --args \
  --remote-debugging-port=9222 \
  --user-data-dir="$TMPDIR/lifepane-application-chrome"
```

Inspect the next approved run without changing the form:

```sh
npm run agent:inspect
```

Fill confirmed standard fields and write a checkpoint back to Lifepane:

```sh
npm run agent:run
```

The runner uses the DOM and accessibility labels rather than screenshots. It never reads or stores generated passwords, guesses unknown personal facts, or submits an application.

## Configuration

- `LIFEPANE_URL` defaults to `http://127.0.0.1:3000`.
- `CHROME_CDP_URL` defaults to `http://127.0.0.1:9222`.
- `LIFEPANE_CODEX_PATH` optionally points to a Codex executable when it is not in the bundled ChatGPT app or a standard Homebrew path.
- Resume tailoring is fixed to `gpt-5.5` with low reasoning to keep usage modest.

For reliable PDF uploads, install a TeX engine and compile the downloaded immutable `.tex` snapshot before the browser run. Lifepane currently keeps the source snapshot as the audit record even when a PDF is produced externally.

## Safety boundary

The portal may prepare accounts, fill forms, answer stored confirmed facts, and navigate reversible steps. It must stop when a site asks for a missing personal or legal fact, a CAPTCHA, a signature or certification, demographic disclosures, or final submission. Those pauses are visible in Application runs.

Final submission is approved one run at a time. Approval applies only to the run you approved and is consumed as soon as the submission completes, so a later run on the same application stops at its own gate.
