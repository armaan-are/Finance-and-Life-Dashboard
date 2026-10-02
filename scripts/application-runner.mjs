#!/usr/bin/env node
import { chromium } from 'playwright-core';
import { inspectionScript, fillPlan } from './internship-browser-agent.mjs';
import { platformFor, finalAction, certification, submissionReceipt, resumeUpload, transcriptUpload } from './application-policy.mjs';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { fillCustomChoices } from './ats-controls.mjs';
import { canDraft } from './draft-answers.mjs';
import { credentialFor } from './ats-credentials.mjs';

const portal = process.env.LIFEPANE_URL || 'http://127.0.0.1:3000';
const runId = Number(process.env.LIFEPANE_RUN_ID || 0);
const inspectOnly = !process.argv.includes('--run');
let context, browser, run;
async function api(path, body) {
  const response = await fetch(`${portal}/api/work/${path}`, {
    method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', 'x-lifepane-worker': process.env.LIFEPANE_WORKER_TOKEN || '' },
    ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(/(?:draft-answers|navigation-plan)$/.test(path) ? 150000 : 30000)
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}
function log(type, detail) { console.log(JSON.stringify({ type, detail })); }
async function publishPreview(page) {
  if (process.env.LIFEPANE_DISABLE_PREVIEWS === '1') return;
  try {
    const image = await page.screenshot({ type: 'jpeg', quality: 66, fullPage: false, animations: 'disabled' });
    const response = await fetch(`${portal}/api/work/runs/${run.id}/preview`, {
      method: 'POST',
      headers: { 'content-type': 'image/jpeg', 'x-lifepane-worker': process.env.LIFEPANE_WORKER_TOKEN || '' },
      body: image,
      signal: AbortSignal.timeout(15000)
    });
    if (!response.ok) throw new Error(`Preview HTTP ${response.status}`);
  } catch (error) {
    log('preview_skipped', String(error.message || error));
  }
}
async function checkpoint(status, page, reason, extra = {}) {
  await publishPreview(page);
  return api(`runs/${run.id}/checkpoint`, {
    status, currentStep: reason.slice(0, 180), reviewReason: reason,
    browserUrl: page.url(), ...extra
  });
}
async function block(page, reason, extra = {}) {
  const result = await checkpoint('blocked', page, reason, extra);
  // Autopilot can encounter hundreds of human-only gates. Park the checkpoint
  // without retaining hundreds of live tabs; a manual resume safely refills it.
  if (run?.autopilotBatchId && process.env.LIFEPANE_KEEP_BLOCKED_TABS !== '1') await page.close().catch(() => {});
  return result;
}
async function snapshots(page) {
  const result = [];
  for (const frame of page.frames()) {
    try { result.push({ frame, snapshot: await frame.evaluate(inspectionScript()) }); } catch {}
  }
  return result;
}
async function hydratedSnapshots(page, { minimumText = 0, minimumControls = 0, timeoutMs = 10000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let views = [];
  do {
    views = await snapshots(page);
    const textLength = views.reduce((total, view) => total + view.snapshot.pageText.length, 0);
    const controlCount = views.reduce((total, view) => total + view.snapshot.controls.length, 0);
    const hasControls = views.some(view => view.snapshot.controls.length || view.snapshot.buttons.length);
    if ((!minimumText || textLength >= minimumText) && (!minimumControls || controlCount >= minimumControls) && hasControls) return views;
    await page.waitForTimeout(500);
  } while (Date.now() < deadline);
  return views;
}
async function controlFor(frame, index) {
  // Same enumeration as inspection, including hidden upload inputs.
  const handle = await frame.evaluateHandle((i) => {
    const found = [];
    const visit = root => {
      found.push(...root.querySelectorAll('input, textarea, select'));
      for (const element of root.querySelectorAll('*')) if (element.shadowRoot) visit(element.shadowRoot);
    };
    visit(document);
    return found.filter(el => {
    const r = el.getBoundingClientRect(), s = getComputedStyle(el);
    return el.type === 'file' || (r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none');
    })[i];
  }, index);
  return handle.asElement();
}
async function actionFor(frame, index) {
  // Use the exact element index returned by inspection. Accessible-name lookup
  // can miss or ambiguously match Workday controls after its client render.
  const handle = await frame.evaluateHandle((i) => {
    const found = [];
    const visit = root => {
      found.push(...root.querySelectorAll('button, input[type=submit], input[type=button], [role=button], a[href]'));
      for (const element of root.querySelectorAll('*')) if (element.shadowRoot) visit(element.shadowRoot);
    };
    visit(document);
    return found.filter(el => {
      const r = el.getBoundingClientRect(), s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
    })[i];
  }, index);
  return handle.asElement();
}
async function clickAction(action) {
  const exact = await actionFor(action.frame, action.index);
  if (exact) {
    try { await exact.click(); return; } catch { /* Workday may rerender the inspected wrapper. */ }
  }
  const ariaSelector = `[role="button"][aria-label=${JSON.stringify(action.text)}]`;
  const ariaTarget = action.frame.locator(ariaSelector).first();
  if (await ariaTarget.count()) { await ariaTarget.click(); return; }
  await action.frame.getByRole('button', { name: action.text, exact: true })
    .or(action.frame.getByRole('link', { name: action.text, exact: true })).first().click();
}
async function selectNative(el, value) {
  try { await el.selectOption({ label: value }); return; } catch {}
  if (/prefer not to answer/i.test(value)) {
    const options = await el.locator('option').evaluateAll(items => items.map(item => ({ value: item.value, label: item.textContent?.trim() || '' })));
    const match = options.find(item => /decline|prefer not|do not (?:want|wish)|choose not|not (?:to )?disclose|not self.identify/i.test(item.label));
    if (match) { await el.selectOption(match.value); return; }
  }
  throw new Error('No exact option matched the confirmed answer.');
}
async function main() {
  ({ run } = await api(`agent/next${runId ? `?runId=${runId}` : ''}`));
  if (!run) return log('idle', 'No ready application.');
  if (inspectOnly) { log('inspect', { runId: run.id, status: run.status, platform: platformFor(run.portalUrl) }); return; }
  const profile = process.env.LIFEPANE_CHROME_PROFILE;
  if (!profile) throw new Error('A dedicated browser profile is required.');
  const endpoint = process.env.CHROME_CDP_URL || 'http://127.0.0.1:9223';
  try { browser = await chromium.connectOverCDP(endpoint); } catch {
    const child = spawn(process.env.LIFEPANE_CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      [`--user-data-dir=${profile}`, `--remote-debugging-port=${new URL(endpoint).port}`, '--no-first-run', '--no-default-browser-check',
        ...(process.env.LIFEPANE_HEADLESS === '1' ? ['--headless=new'] : [])], { detached: true, stdio: 'ignore' });
    child.unref();
    for (let attempt = 0; attempt < 30 && !browser; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 500));
      try { browser = await chromium.connectOverCDP(endpoint); } catch {}
    }
  }
  if (!browser) throw new Error('Could not connect to the application browser.');
  context = browser.contexts()[0];
  context.setDefaultTimeout(12000);
  const jobIdentity = value => String(value || '').match(/\/job\/[^/?]+\/([^/?]+)/i)?.[1] || '';
  const savedIdentity = jobIdentity(run.browserUrl);
  const portalIdentity = jobIdentity(run.portalUrl);
  const targetUrl = savedIdentity && portalIdentity && savedIdentity !== portalIdentity ? run.portalUrl : (run.browserUrl || run.portalUrl);
  let page = run.startedAt && context.pages().find(candidate => candidate.url() === targetUrl);
  // Never reuse a merely same-host tab: two applications on one Workday tenant
  // are different external transactions even when only one tab remains.
  if (!page) { page = await context.newPage(); await page.goto(targetUrl, { waitUntil: 'domcontentloaded' }); }
  log('platform', platformFor(page.url()));
  if (run.status === 'discovering') {
    // React job boards often finish at DOMContentLoaded with only a shell. Wait
    // for meaningful text so a valid listing is not discarded before hydration.
    const views = await hydratedSnapshots(page, { minimumText: 1000, timeoutMs: 12000 });
    const description = views.map(v => v.snapshot.pageText).join('\n').slice(0, 120000);
    await publishPreview(page);
    await api(`runs/${run.id}/discovery`, { jobDescription: description, browserUrl: page.url() });
    // Server launches a fresh worker when tailoring completes. Do not hold a browser lock while waiting.
    return;
  }
  if (!run.resumePdfPath || !existsSync(run.resumePdfPath)) {
    await block(page, 'Resume PDF is missing. Use Compile PDF & resume.'); return;
  }
  const recalled = [];
  const attemptedDrafts = new Set();
  const attemptedNavigationPlans = new Set();
  const visited = new Map();
  const repeatedBlockers = new Map();
  let resumeUploadedThisSession = false;
  let transcriptUploadedThisSession = false;
  navigationLoop: for (let step = 0; step < 40; step++) {
    const views = step === 0 ? await hydratedSnapshots(page, { timeoutMs: 12000 }) : await snapshots(page);
    const text = views.map(v => v.snapshot.pageText).join('\n');
    const verificationPresent = /verify (?:you are|you're) human|complete (?:the )?captcha|verification code|one.time (?:code|password)/i.test(text)
      || views.some(v => v.snapshot.controls.some(c => /captcha/i.test(`${c.name} ${c.label}`)))
      || await page.locator('iframe[title*="captcha" i], iframe[src*="captcha" i], textarea[name*="captcha" i]').count() > 0;
    const signature = `${page.url()}:${views.map(v => v.snapshot.controls.map(c => c.label + Boolean(c.value)).join('|')).join(';')}`;
    visited.set(signature, (visited.get(signature) || 0) + 1);
    if (visited.get(signature) > 10) { await block(page, 'This page is not advancing. Review the browser validation messages.'); return; }
    const blockers = [], actions = [];
    let changedCount = 0;
    const resumeAlreadyUploaded = resumeUploadedThisSession || views.some(v => v.snapshot.buttons.some(button => /replace|remove|delete resume/i.test(button.text)));
    for (const { frame, snapshot } of views) {
      const passwords = snapshot.controls.filter(control => control.type === 'password' && !control.value);
      if (passwords.length && run.profile.email) {
        try {
          const password = credentialFor(new URL(page.url()).host, run.profile.email);
          for (const control of passwords) await (await controlFor(frame, control.index))?.fill(password);
          await api(`runs/${run.id}/account`, { host: new URL(page.url()).host, email: run.profile.email });
          log('credential', 'Filled a password stored in macOS Keychain.');
        } catch { blockers.push({ question: 'Account password', reason: 'Create or unlock the ATS credential.' }); }
      }
      blockers.push(...await fillCustomChoices(frame, run.profile, run.answerMemory));
      let uploadedThisStep = false;
      const resumeControls = snapshot.controls.filter(c => !resumeAlreadyUploaded && c.type === 'file' && !c.value && resumeUpload(c.label));
      const resumeControl = resumeControls.find(control => /^(resume(?: upload)?|resume-upload|resume\/cv)/i.test(control.label)) || resumeControls[0];
      if (resumeControl) {
        const el = await controlFor(frame, resumeControl.index);
        await el.setInputFiles(run.resumePdfPath);
        log('resume_upload', 'Uploaded this application’s compiled PDF.');
        resumeUploadedThisSession = true;
        uploadedThisStep = true;
      }
      for (const control of snapshot.controls.filter(c => !transcriptUploadedThisSession && c.type === 'file' && !c.value && transcriptUpload(c.label))) {
        if (!run.transcriptPath || !existsSync(run.transcriptPath)) {
          if (control.required) blockers.push({ question: control.label || 'Transcript', reason: 'Upload a confirmed transcript PDF in Agent setup.' });
          continue;
        }
        const el = await controlFor(frame, control.index);
        await el.setInputFiles(run.transcriptPath);
        log('transcript_upload', 'Uploaded the confirmed transcript PDF.');
        transcriptUploadedThisSession = true;
        uploadedThisStep = true;
        break;
      }
      if (uploadedThisStep) {
        await page.waitForTimeout(750);
        await page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
        // Upload widgets on component-based ATS pages can rebuild the entire
        // form. Wait for the rebuilt controls instead of treating the upload
        // shell as a stable page and spinning until the navigation guard fires.
        await hydratedSnapshots(page, { minimumControls: 2, timeoutMs: 30000 });
        continue navigationLoop;
      }
      const refreshed = await frame.evaluate(inspectionScript());
      if (resumeAlreadyUploaded) for (const control of refreshed.controls) if (control.type === 'file' && resumeUpload(control.label)) control.value = '[uploaded]';
      const { plan, blockers: missing } = fillPlan(refreshed, run.profile, run.answerMemory);
      if (step < 6) log('form_state', {
        controls: refreshed.controls.map(control => ({ label: control.label, type: control.type, required: control.required, filled: Boolean(control.value || control.checked) })),
        planned: plan.map(item => ({ label: item.label, type: item.type, source: item.source })),
        blockers: missing.map(item => item.question)
      });
      blockers.push(...missing);
      for (const item of plan) {
        const el = await controlFor(frame, item.index);
        if (!el) continue;
        try {
          if (['checkbox', 'radio'].includes(item.type)) await el.check();
          else if (item.tag === 'select') await selectNative(el, item.value);
          else await el.fill(String(item.value));
          changedCount += 1;
          if (item.source === 'memory') recalled.push({ question: item.label, answer: item.value, source: 'memory' });
        } catch { blockers.push({ question: item.label, reason: 'The form did not accept the confirmed answer.' }); }
      }
      const current = await frame.evaluate(inspectionScript());
      for (const control of current.controls) {
        if (resumeAlreadyUploaded && control.type === 'file' && resumeUpload(control.label)) continue;
        if (control.valid === false && control.value && control.type !== 'password')
          blockers.push({ question: control.label || 'Invalid field', reason: 'The employer form rejected this value.' });
        if (control.required && !control.value && !control.checked && !['radio','checkbox','hidden','submit','button'].includes(control.type))
          blockers.push({ question: control.label || 'Required field', reason: 'Required field remains empty.' });
      }
      const validationErrors = await frame.evaluate(() => {
        const visible = element => {
          const rect = element.getBoundingClientRect(), style = getComputedStyle(element);
          return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
        };
        const found = [];
        for (const element of document.querySelectorAll('[aria-invalid="true"]')) {
          if (!visible(element)) continue;
          const field = element.closest('[data-automation-id^="formField"], fieldset, [role="group"]');
          const text = (field?.innerText || '').replace(/\s+/g, ' ').trim();
          const match = text.match(/Error:\s*The field\s+(.+?)\s+is required and must have a value\.?$/i);
          if (match) found.push({ question: match[1].trim(), reason: 'The employer marked this required field as unanswered.' });
        }
        return found;
      });
      blockers.push(...validationErrors);
      for (const button of current.buttons.filter(b => !b.disabled)) actions.push({ frame, ...button });
    }
    if (verificationPresent) blockers.push({ question: 'CAPTCHA or verification code', reason: 'Complete this in the dedicated browser, then resume.' });
    if (blockers.length) {
      const blockerSignature = [...new Set(blockers.map(item => item.question))].sort().join('|');
      repeatedBlockers.set(blockerSignature, (repeatedBlockers.get(blockerSignature) || 0) + 1);
      const questions = [...new Set(blockers.map(b => b.question))].filter(q => canDraft(q) && !attemptedDrafts.has(q));
      if (questions.length) {
        questions.forEach(q => attemptedDrafts.add(q));
        try {
          const result = await api(`runs/${run.id}/draft-answers`, { questions });
          if (result.answers?.length) { run.answerMemory = [...(run.answerMemory || []), ...result.answers]; continue; }
        } catch (error) { log('draft_paused', error.message); }
      }
      if (changedCount && repeatedBlockers.get(blockerSignature) < 2) { await page.waitForTimeout(750); continue navigationLoop; }
      const unique = [...new Map(blockers.map(b => [b.question, b])).values()];
      await block(page, unique.map(b => `${b.question}: ${b.reason}`).join('\n'), {
        replaceOpenQuestions: true,
        answers: [...recalled, ...unique.filter(b => !/password|file upload|resume|captcha/i.test(b.question)).map(b => ({ question: b.question, answer: '', source: 'missing', confidence: 'unknown', needsReview: true }))]
      }); return;
    }
    // Modal actions must win over matching controls behind the overlay. Workday
    // leaves its job-page Apply button visible while presenting an application
    // method dialog above it.
    const orderedActions = [...actions].sort((a, b) =>
      Number(Boolean(b.modal)) - Number(Boolean(a.modal))
      || Number(Boolean(b.directRoleButton)) - Number(Boolean(a.directRoleButton)));
    const certificationAction = orderedActions.find(a => certification(a.text));
    if (certificationAction) {
      if (!run.profile.certificationAuthorized) { await block(page, 'This page requires a signature or certification. Complete it in the browser, then resume.'); return; }
      await checkpoint('running', page, `Confirming authorized accuracy certification: ${certificationAction.text}`, { answers: recalled.splice(0) });
      await clickAction(certificationAction);
      await page.waitForTimeout(500);
      continue navigationLoop;
    }
    const final = orderedActions.find(a => finalAction(a.text));
    if (final) {
      if (!run.submitApproved) { await checkpoint('awaiting_submission', page, 'Ready for final submission approval.', { answers: recalled }); return; }
      // Persist intent BEFORE the external effect. A crash cannot silently trigger a second submission.
      await checkpoint('submitting', page, 'Submitting application; awaiting employer receipt.');
      await clickAction(final);
      let receipt = '';
      for (let attempt = 0; attempt < 20 && !receipt; attempt++) {
        await page.waitForTimeout(500);
        receipt = submissionReceipt((await snapshots(page)).map(v => v.snapshot.pageText).join('\n'));
      }
      await checkpoint(receipt ? 'submitted' : 'submission_unknown', page,
        receipt ? `Employer confirmed: ${receipt}` : 'Submit was clicked but no receipt was found. Check the employer portal before retrying.',
        { events: [{ type: receipt ? 'submission_receipt' : 'submission_unconfirmed', detail: receipt || 'No confirmation found' }], answers: recalled });
      return;
    }
    let next = orderedActions.find(a => /^(apply(?: now| for this job)?|start application|continue|next|save (?:and|&) continue|create account|register|submit profile|autofill with resume|apply manually|i.m interested)$/i.test(a.text));
    if (!next && step < 8 && changedCount === 0) {
      await page.waitForTimeout(1500);
      continue;
    }
    if (!next && !attemptedNavigationPlans.has(signature)) {
      attemptedNavigationPlans.add(signature);
      try {
        const candidates = orderedActions.map((action, index) => ({ id: `action-${index}`, text: action.text, kind: action.tag === 'a' ? 'link' : 'button' }));
        const planned = await api(`runs/${run.id}/navigation-plan`, { pageUrl: page.url(), pageText: text, candidates });
        if (planned.action) next = orderedActions[Number(String(planned.action.id).replace('action-', ''))];
      } catch (error) { log('ai_navigation_paused', error.message); }
    }
    if (!next) { await block(page, 'No safe next action was recognized. Complete the custom control in the browser, then resume.'); return; }
    await checkpoint('running', page, `Continuing: ${next.text}${attemptedNavigationPlans.has(signature) ? ' (AI-selected)' : ''}`, { answers: recalled.splice(0) });
    const previousPages = new Set(context.pages());
    await clickAction(next);
    await page.waitForTimeout(750);
    page = context.pages().find(candidate => !previousPages.has(candidate)) || page;
  }
  await block(page, 'Navigation limit reached; review the employer page.');
}
main().catch(async error => {
  console.error(error.message);
  process.exitCode = 1;
}).finally(async () => {
  // For a connectOverCDP browser, Playwright maps close() to closing its CDP
  // transport. Chrome and the dedicated profile remain alive for checkpoints.
  if (browser) await browser.close();
});
