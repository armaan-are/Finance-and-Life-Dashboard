#!/usr/bin/env node

import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { pathToFileURL } from "node:url";

// A deliberately small, DOM-first browser runner. It connects to a Chrome instance
// started with --remote-debugging-port and advances only through reversible steps.
// Password generation and final submission stay in Chrome/Codex review flow.

const portalUrl = process.env.LIFEPANE_URL || "http://127.0.0.1:3000";
const cdpUrl = process.env.CHROME_CDP_URL || "http://127.0.0.1:9222";
const requestedRunId = Number(process.env.LIFEPANE_RUN_ID || 0);
const chromeProfile = process.env.LIFEPANE_CHROME_PROFILE || "/tmp/lifepane-application-chrome";
const shouldRun = process.argv.includes("--run");

async function json(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { "content-type": "application/json", ...(options.headers || {}) }
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || `${response.status} ${response.statusText}`);
  return payload;
}

class Cdp {
  constructor(url) {
    this.socket = new WebSocket(url);
    this.nextId = 1;
    this.pending = new Map();
    this.socket.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (!message.id) return;
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message));
      else waiter.resolve(message.result || {});
    });
  }

  async open() {
    if (this.socket.readyState === WebSocket.OPEN) return;
    await new Promise((resolve, reject) => {
      this.socket.addEventListener("open", resolve, { once: true });
      this.socket.addEventListener("error", reject, { once: true });
    });
  }

  call(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const result = await this.call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.text || "Browser evaluation failed");
    return result.result?.value;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function ensureChrome() {
  try {
    const response = await fetch(`${cdpUrl}/json/version`);
    if (response.ok) return;
  } catch {
    // Start the dedicated persistent application profile below.
  }
  mkdirSync(chromeProfile, { recursive: true });
  const chromePath = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  const child = spawn(chromePath, [
    "--remote-debugging-port=9222",
    `--user-data-dir=${chromeProfile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "about:blank"
  ], { detached: true, stdio: "ignore" });
  child.unref();
  for (let attempt = 0; attempt < 30; attempt += 1) {
    await sleep(500);
    try {
      const response = await fetch(`${cdpUrl}/json/version`);
      if (response.ok) return;
    } catch {
      // Keep waiting for Chrome.
    }
  }
  throw new Error("Could not start the dedicated Chrome application profile.");
}

export function inspectionScript() {
  return `(() => {
    const clean = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
    const allElements = (selector) => {
      const found = [];
      const visit = (root) => {
        found.push(...root.querySelectorAll(selector));
        for (const element of root.querySelectorAll('*')) if (element.shadowRoot) visit(element.shadowRoot);
      };
      visit(document);
      return found;
    };
    const shadowHost = (el) => el.getRootNode() instanceof ShadowRoot ? el.getRootNode().host : null;
    const visible = (el) => {
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style.visibility !== 'hidden' && style.display !== 'none' && rect.width > 0 && rect.height > 0;
    };
    const labelFor = (el) => {
      const host = shadowHost(el);
      const explicit = el.id ? document.querySelector('label[for="' + CSS.escape(el.id) + '"]') : null;
      return clean([explicit?.innerText, el.closest('label')?.innerText, el.getAttribute('aria-label'),
        host?.getAttribute('label'), host?.getAttribute('splarialabel'), host?.getAttribute('arialabel'),
        host?.getAttribute('aria-label'), host?.getAttribute('data-test'), host?.textContent,
        el.getAttribute('placeholder'), el.name, el.id].find((value) => clean(value)) || '');
    };
    // A radio or checkbox label is usually just the option text ("Yes"), so the
    // actual question has to be recovered from the surrounding group.
    const groupQuestionFor = (el) => {
      const legend = el.closest('fieldset')?.querySelector('legend');
      if (clean(legend?.innerText)) return clean(legend.innerText);
      const group = el.closest('[role=radiogroup], [role=group]');
      if (group) {
        const labelledBy = group.getAttribute('aria-labelledby');
        const aria = group.getAttribute('aria-label')
          || (labelledBy ? document.getElementById(labelledBy)?.innerText : '');
        if (clean(aria)) return clean(aria);
      }
      let node = el.closest('label') || el;
      for (let depth = 0; depth < 5; depth += 1) {
        node = node.parentElement;
        if (!node || node === document.body) break;
        let text = clean(node.innerText);
        for (const input of node.querySelectorAll('input, select, textarea')) {
          const optionText = clean(input.closest('label')?.innerText);
          if (optionText) text = text.split(optionText).join(' ');
        }
        text = clean(text);
        if (text.length >= 5 && text.length <= 300) return text;
      }
      return '';
    };
    const controls = allElements('input, textarea, select').filter((el) => visible(el) || el.type === 'file').map((el, index) => ({
      index, tag: el.tagName.toLowerCase(), type: (el.type || '').toLowerCase(), role: el.getAttribute('role') || '',
      widgetType: el.getAttribute('data-uxi-widget-type') || '', label: labelFor(el),
      name: el.name || '',
      group: ['radio', 'checkbox'].includes((el.type || '').toLowerCase()) ? groupQuestionFor(el) : '',
      optionLabel: clean(
        (el.id ? document.querySelector('label[for="' + CSS.escape(el.id) + '"]')?.innerText : '')
        || el.closest('label')?.innerText || el.getAttribute('aria-label') || el.value || ''
      ),
      required: Boolean(el.required || el.getAttribute('aria-required') === 'true' || shadowHost(el)?.hasAttribute('required')),
      valid: el.validity?.valid !== false,
      value: el.type === 'password' ? (el.value ? '[filled]' : '')
        : el.getAttribute('data-uxi-widget-type') === 'selectinput'
          ? (/\b0 items selected\b/i.test(el.closest('[data-automation-id="multiSelectContainer"]')?.innerText || '') ? '' : '[selected]')
        : el.tagName === 'SELECT' && /^(select|choose|please select)/i.test(el.selectedOptions[0]?.textContent?.trim() || '') ? '' : el.value || '',
      checked: Boolean(el.checked), options: el.tagName === 'SELECT' ? [...el.options].map(o => o.textContent.trim()).slice(0, 80) : []
    }));
    const buttons = allElements('button, input[type=submit], input[type=button], [role=button], a[href]')
      .filter(visible).map((el, index) => {
        const host = shadowHost(el);
        return { index, tag: el.tagName.toLowerCase(), text: clean(el.innerText || el.value || el.getAttribute('aria-label') || host?.getAttribute('aria-label') || host?.textContent),
          directRoleButton: el.getAttribute('role') === 'button',
          modal: Boolean(el.closest('[role=dialog], [aria-modal=true], [data-automation-id^="wd-popup"]')),
          disabled: Boolean(el.disabled || host?.hasAttribute('disabled')) };
      });
    return { url: location.href, title: document.title, controls, buttons,
      pageText: (document.body?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 120000) };
  })()`;
}

// Mirrors the server's answer_memory key so a question confirmed once on one
// employer's form is recognised on another employer's wording of it.
function questionKey(question) {
  return String(question || "")
    .toLowerCase()
    .replace(/\(required\)|\*|required/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .slice(0, 300);
}

function answerRecall(answerMemory = []) {
  const index = new Map();
  for (const item of answerMemory) {
    const key = questionKey(item.question);
    if (key && item.answer) index.set(key, String(item.answer));
  }
  return (question) => {
    const key = questionKey(question);
    if (!key) return "";
    if (index.has(key)) return index.get(key);
    return "";
  };
}

export function fillPlan(page, profile, answerMemory = []) {
  const recall = answerRecall(answerMemory);
  const nameParts = String(profile.name || "").trim().split(/\s+/);
  const known = [
    [/preferred.?name/i, profile.preferredName || ""],
    [/first.?name/i, nameParts[0] || ""],
    [/last.?name|surname/i, nameParts.slice(1).join(" ")],
    [/full.?name|legal.?name|^name$/i, profile.name || ""],
    [/login|user.?name/i, profile.email || ""],
    [/e.?mail/i, profile.email || ""],
    [/country phone code|phone country code/i, "+1"],
    [/phone|mobile/i, profile.phone || ""],
    [/linkedin/i, profile.linkedin || ""],
    [/github/i, profile.github || ""],
    [/portfolio|personal website|website url/i, profile.portfolio || ""],
    [/address.?type/i, "Home"],
    [/street.?2|address.?line.?2/i, profile.addressStreet2 || ""],
    [/street.?1|address.?line.?1|^address$/i, profile.addressStreet1 || profile.address || ""],
    [/\bcity\b/i, profile.addressCity || ""],
    [/zip|postal/i, profile.addressZip || ""],
    [/state|province/i, profile.addressState || ""],
    [/\bcountry\b/i, profile.addressCountry || "United States"],
    [/school|university|college (?:you )?attend/i, profile.school || ""],
    [/\bmajor\b|field of study/i, profile.major || ""],
    [/\bgpa\b/i, profile.gpa || ""],
    [/how did you hear|referral source/i, "Job Board-Internet"],
    [/please specify/i, "Other"],
    [/please select a source/i, "Simplify"],
    [/graduat/i, profile.graduationDate || ""],
    [/citizen|citizenship/i, /^(united states citizen|us citizen|u\.s\. citizen|yes)$/i.test(profile.citizenship || '') ? "Yes" : ""],
    [/legally authorized|work authoriz|authorized to work/i, /^(authorized to work in the united states without restriction|yes)$/i.test(profile.workAuthorization || '') ? "Yes" : ""],
    [/sponsor|visa sponsorship/i, profile.sponsorship || ""],
    [/gender|sex|race|ethnic|veteran|disab/i, profile.declineVoluntaryDemographics ? "Prefer not to answer" : ""],
    [/certif|attest|i agree|acknowledge/i, profile.certificationAuthorized ? "Yes" : ""]
  ];
  const sensitive = /gender|sex|race|ethnic|veteran|disab|salary|compensation|relocat|start date|available|signature|certif|agree|terms/i;
  const choiceKnown = [
    [/preferred.?name/i, profile.preferredName ? "Yes" : ""],
    [/citizen|citizenship/i, /^(united states citizen|us citizen|u\.s\. citizen|yes)$/i.test(profile.citizenship || '') ? "Yes" : ""],
    [/legally authorized|work authoriz|authorized to work/i, /^(authorized to work in the united states without restriction|yes)$/i.test(profile.workAuthorization || '') ? "Yes" : ""],
    [/sponsor|visa sponsorship/i, profile.sponsorship || ""],
    [/gender|sex|race|ethnic|veteran|disab/i, profile.declineVoluntaryDemographics ? "Prefer not to answer" : ""],
    [/certif|attest|i agree|acknowledge/i, profile.certificationAuthorized ? "Yes" : ""]
  ];
  const plan = [];
  const blockers = [];
  const seenBlockers = new Set();
  const addBlocker = (question, reason) => {
    const key = questionKey(question) || question;
    if (seenBlockers.has(key)) return;
    seenBlockers.add(key);
    blockers.push({ question, reason });
  };

  const choiceGroups = new Map();
  for (const control of page.controls) {
    if (!["radio", "checkbox"].includes(control.type)) continue;
    const question = control.group || control.label;
    const key = `${control.name}::${questionKey(question)}`;
    if (!choiceGroups.has(key)) choiceGroups.set(key, { question, options: [] });
    choiceGroups.get(key).options.push(control);
  }

  for (const control of page.controls) {
    if (["radio", "checkbox"].includes(control.type)) continue;
    if (control.value || ["hidden", "submit", "button"].includes(control.type)) continue;
    // Custom ATS controllers own these inputs; filling the backing text node
    // directly can erase an already selected option on the next render.
    if (control.role === 'combobox' || control.widgetType === 'selectinput') continue;
    // An absent extension is not the applicant's full phone number.
    if (/phone extension/i.test(control.label) && !control.required) continue;
    if (control.type === "password") {
      addBlocker(control.label || "Password", "Use Chrome suggested password");
      continue;
    }
    if (control.type === "file") {
      if (control.required) addBlocker(control.label || "File upload", "Required file has not been uploaded");
      continue;
    }
    const match = known.find(([pattern, value]) => value && pattern.test(control.label));
    if (match) {
      plan.push({ index: control.index, value: match[1], label: control.label, tag: control.tag, type: control.type, source: "profile" });
      continue;
    }
    const remembered = recall(control.label);
    if (remembered) {
      plan.push({ index: control.index, value: remembered, label: control.label, tag: control.tag, type: control.type, source: "memory" });
      continue;
    }
    if (sensitive.test(control.label)) {
      if (control.required) addBlocker(control.label, "Personal or legal answer requires confirmation");
    } else if (control.required) {
      addBlocker(control.label || `${control.tag} field`, "No confirmed answer in profile");
    }
  }

  for (const group of choiceGroups.values()) {
    if (group.options.some((option) => option.checked)) continue;
    const question = group.question || group.options[0]?.label || "Choice";
    const match = choiceKnown.find(([pattern, value]) => value && pattern.test(question));
    const desired = match ? String(match[1]) : recall(question);
    if (desired) {
      const wanted = desired.toLowerCase();
      const optionText = (item) => (item.optionLabel || item.label).toLowerCase();
      const option = group.options.find((item) => optionText(item) === wanted)
        || group.options.find((item) => new RegExp(`\\b${wanted.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(optionText(item)))
        || (/prefer not to answer/i.test(desired) ? group.options.find((item) => /decline|prefer not|do not (?:want|wish)|choose not|not (?:to )?disclose|not self.identify/i.test(optionText(item))) : null)
        || (group.options.length === 1 && /^(yes|true|agree|accept)$/i.test(desired) ? group.options[0] : null);
      if (option) {
        plan.push({
          index: option.index, value: desired, label: question, tag: option.tag, type: option.type,
          source: match ? "profile" : "memory"
        });
        continue;
      }
      addBlocker(question, `No option matches the confirmed answer “${desired}”`);
      continue;
    }
    if (!group.options.some((option) => option.required)) continue;
    addBlocker(question, sensitive.test(question)
      ? "Personal or legal answer requires confirmation"
      : "No confirmed answer in profile");
  }
  return { plan, blockers };
}

function applyPlanScript(plan) {
  return `(() => {
    const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
    const controls = [...document.querySelectorAll('input, textarea, select')].filter((el) => visible(el) || el.type === 'file');
    const changed = [];
    for (const item of ${JSON.stringify(plan)}) {
      const el = controls[item.index];
      if (!el) continue;
      if (el.type === 'radio' || el.type === 'checkbox') {
        el.checked = true;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        changed.push(item.label);
        continue;
      }
      if (el.tagName === 'SELECT') {
        const wanted = String(item.value).toLowerCase();
        const option = [...el.options].find(o => o.textContent.trim().toLowerCase() === wanted)
          || [...el.options].find(o => o.textContent.trim().toLowerCase().includes(wanted));
        if (option) item.value = option.value;
      }
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, item.value); else el.value = item.value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      changed.push(item.label);
    }
    return changed;
  })()`;
}

function clickActionScript(index) {
  return `(() => {
    const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
    const actions = [...document.querySelectorAll('button, input[type=submit], input[type=button], a[role=button], a[href]')].filter(visible);
    const el = actions[${Number(index)}];
    if (!el) return false;
    el.click();
    return true;
  })()`;
}

async function tryChromeSuggestedPassword(cdp, page) {
  const password = page.controls.find((control) => control.type === "password" && !control.value);
  if (!password) return false;
  await cdp.evaluate(`(() => {
    const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
    const controls = [...document.querySelectorAll('input, textarea, select')].filter((el) => visible(el) || el.type === 'file');
    controls[${password.index}]?.focus();
  })()`);
  await sleep(400);
  for (const key of ["ArrowDown", "Enter"]) {
    await cdp.call("Input.dispatchKeyEvent", { type: "keyDown", key, code: key });
    await cdp.call("Input.dispatchKeyEvent", { type: "keyUp", key, code: key });
  }
  await sleep(700);
  return cdp.evaluate(`(() => {
    const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
    const controls = [...document.querySelectorAll('input, textarea, select')].filter((el) => visible(el) || el.type === 'file');
    return Boolean(controls[${password.index}]?.value);
  })()`);
}

async function uploadResumePdf(cdp, page, pdfPath) {
  if (!pdfPath) return 0;
  const fileControls = page.controls.filter((control) => control.type === "file" && !control.value);
  let uploaded = 0;
  for (const control of fileControls) {
    const result = await cdp.call("Runtime.evaluate", {
      expression: `(() => {
        const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
        return [...document.querySelectorAll('input, textarea, select')].filter((el) => visible(el) || el.type === 'file')[${control.index}];
      })()`,
      returnByValue: false
    });
    const objectId = result.result?.objectId;
    if (!objectId) continue;
    await cdp.call("DOM.setFileInputFiles", { files: [pdfPath], objectId });
    uploaded += 1;
  }
  return uploaded;
}

async function checkpoint(runId, body) {
  return json(`${portalUrl}/api/work/runs/${runId}/checkpoint`, { method: "POST", body: JSON.stringify(body) });
}

function sameHost(a, b) {
  try {
    return new URL(a).host === new URL(b).host;
  } catch {
    return false;
  }
}

// Resuming a run must continue the half-filled application already on screen.
// Opening the listing URL again would silently discard that progress. Only a run
// that already checkpointed from a browser has progress worth reattaching to;
// tabs left behind by earlier runs on the same employer must not be hijacked.
async function attachTarget(run) {
  const resumeUrl = String(run.browserUrl || "");
  if (run.startedAt && resumeUrl) {
    const targets = await fetch(`${cdpUrl}/json/list`).then((response) => response.json()).catch(() => []);
    const pages = (Array.isArray(targets) ? targets : []).filter((item) => item.type === "page" && item.webSocketDebuggerUrl);
    const sameHostPages = pages.filter((item) => sameHost(item.url, resumeUrl));
    const existing = pages.find((item) => item.url === resumeUrl)
      || (sameHostPages.length === 1 ? sameHostPages[0] : null);
    if (existing) return { target: existing, reattached: true };
  }
  const target = await fetch(`${cdpUrl}/json/new?${encodeURIComponent(run.portalUrl)}`, { method: "PUT" })
    .then((response) => response.json());
  return { target, reattached: false };
}

async function main() {
  await ensureChrome();
  let { run } = await json(`${portalUrl}/api/work/agent/next${requestedRunId ? `?runId=${requestedRunId}` : ""}`);
  if (!run) {
    console.log(JSON.stringify({ ok: true, message: "No approved application run is waiting." }, null, 2));
    return;
  }
  const { target, reattached } = await attachTarget(run);
  const cdp = new Cdp(target.webSocketDebuggerUrl);
  await cdp.open();
  await cdp.call("Page.enable");
  await cdp.call("Runtime.enable");
  await cdp.call("DOM.enable");
  if (reattached) {
    await cdp.call("Page.bringToFront").catch(() => {});
    console.log(JSON.stringify({ type: "reattached", detail: `Continuing the application already open at ${target.url}` }));
    await sleep(600);
  } else {
    await sleep(2500);
  }
  let page = await cdp.evaluate(inspectionScript());
  if (run.status === "discovering") {
    console.log(JSON.stringify({ type: "job_description", detail: `Captured ${page.pageText.length} characters from the employer page.` }));
    await json(`${portalUrl}/api/work/runs/${run.id}/discovery`, {
      method: "POST",
      body: JSON.stringify({ jobDescription: page.pageText })
    });
    for (let attempt = 0; attempt < 180; attempt += 1) {
      await sleep(1000);
      const next = await json(`${portalUrl}/api/work/agent/next?runId=${run.id}`);
      if (next.run?.status === "ready") {
        run = next.run;
        break;
      }
      // Tailoring failed or was cancelled. Lifepane already recorded why, so exit
      // quietly instead of burying that reason under a runner stack trace.
      if (!next.run) {
        console.log(JSON.stringify({ type: "tailoring_stopped", detail: "Resume tailoring did not finish; see the reason on the run." }));
        cdp.socket.close();
        return;
      }
    }
    if (run.status !== "ready") {
      console.log(JSON.stringify({ type: "tailoring_timeout", detail: "Timed out waiting for Codex resume tailoring." }));
      cdp.socket.close();
      return;
    }
    console.log(JSON.stringify({ type: "resume_ready", detail: `Tailored resume v${run.resumeVersionId} is attached.` }));
  }
  if (!shouldRun) {
    const preview = fillPlan(page, run.profile, run.answerMemory);
    console.log(JSON.stringify({ runId: run.id, page: { url: page.url, title: page.title }, ...preview, dryRun: true }, null, 2));
    cdp.socket.close();
    return;
  }
  const finalPattern = /^(submit( application)?|send application|complete application|certify|electronically sign)$/i;
  const advancePattern = /^(apply( now)?|start application|continue|next|save and continue|create account|register)$/i;
  // Every field answered from memory is reported back so the portal can show which
  // stored answers an application relied on, and how often each one is reused.
  const recalled = new Map();
  const recalledAnswers = () => [...recalled.entries()].map(([question, answer]) => ({
    question, answer, source: "memory", confidence: "confirmed", needsReview: false
  }));
  for (let step = 0; step < 20; step += 1) {
    page = await cdp.evaluate(inspectionScript());
    const uploaded = await uploadResumePdf(cdp, page, run.resumePdfPath);
    if (uploaded) {
      console.log(JSON.stringify({ type: "resume_upload", detail: `Attached tailored resume PDF to ${uploaded} field(s).` }));
      page = await cdp.evaluate(inspectionScript());
    }
    if (page.controls.some((control) => control.type === "password" && !control.value)) {
      const filledByChrome = await tryChromeSuggestedPassword(cdp, page);
      console.log(JSON.stringify({ type: "password_manager", detail: filledByChrome ? "Accepted a Chrome password suggestion without reading it." : "Chrome did not expose a selectable password suggestion." }));
      page = await cdp.evaluate(inspectionScript());
    }
    const { plan, blockers } = fillPlan(page, run.profile, run.answerMemory);
    const changed = await cdp.evaluate(applyPlanScript(plan));
    for (const item of plan) {
      if (item.source === "memory") recalled.set(item.label, item.value);
    }
    const memoryFills = plan.filter((item) => item.source === "memory").length;
    if (changed.length) {
      console.log(JSON.stringify({ type: "dom_fill", detail: `Filled ${changed.length} confirmed field(s): ${changed.join(", ")}` }));
    }
    if (memoryFills) {
      console.log(JSON.stringify({ type: "answer_recall", detail: `Answered ${memoryFills} question(s) from stored answers.` }));
    }
    const finalAction = page.buttons.find((button) => !button.disabled && finalPattern.test(button.text));
    if (finalAction) {
      if (run.submitApproved) {
        console.log(JSON.stringify({ type: "submitting", detail: `Selecting ${finalAction.text} with your approval.` }));
        await cdp.evaluate(clickActionScript(finalAction.index));
        await sleep(4000);
        const settled = await cdp.evaluate(inspectionScript()).catch(() => page);
        await checkpoint(run.id, {
          status: "submitted",
          currentStep: "Application submitted",
          browserUrl: settled.url || page.url,
          reviewReason: `Submitted with your approval using “${finalAction.text}”.`,
          events: [{ type: "submitted", detail: `Clicked ${finalAction.text} after explicit approval.` }],
          answers: recalledAnswers()
        });
        console.log(JSON.stringify({ type: "submitted", detail: `Submitted via ${finalAction.text}` }));
        cdp.socket.close();
        return;
      }
      await checkpoint(run.id, {
        status: "awaiting_submission",
        currentStep: "Final review ready",
        browserUrl: page.url,
        reviewReason: `Ready for confirmation before “${finalAction.text}”.`,
        events: [{ type: "final_gate", detail: "Stopped before the final external submission action." }],
        answers: recalledAnswers()
      });
      console.log(JSON.stringify({ type: "final_gate", detail: `Stopped before ${finalAction.text}` }));
      cdp.socket.close();
      return;
    }
    if (blockers.length) {
      await checkpoint(run.id, {
        status: "blocked",
        currentStep: "Waiting for missing input",
        browserUrl: page.url,
        reviewReason: blockers.map((item) => `${item.question}: ${item.reason}`).join("\n"),
        events: [{ type: "dom_fill", detail: `Filled ${changed.length} confirmed field(s) without screenshots.` }],
        answers: [
          ...recalledAnswers(),
          ...blockers.map((item) => ({ question: item.question, answer: "", source: "missing", confidence: "unknown", needsReview: true }))
        ]
      });
      console.log(JSON.stringify({ type: "blocked", blockers }));
      cdp.socket.close();
      return;
    }
    const advance = page.buttons.find((button) => !button.disabled && advancePattern.test(button.text.trim()));
    if (!advance) {
      await checkpoint(run.id, {
        status: "blocked",
        currentStep: "Page needs navigation review",
        browserUrl: page.url,
        reviewReason: "No safe Next, Continue, or Apply action was identified.",
        events: [{ type: "navigation_pause", detail: `Filled ${changed.length} field(s); no safe next action found.` }],
        answers: recalledAnswers()
      });
      console.log(JSON.stringify({ type: "navigation_pause", url: page.url }));
      cdp.socket.close();
      return;
    }
    console.log(JSON.stringify({ type: "navigation", detail: `Selecting ${advance.text}` }));
    await cdp.evaluate(clickActionScript(advance.index));
    await sleep(2200);
  }
  await checkpoint(run.id, {
    status: "blocked",
    currentStep: "Navigation limit reached",
    browserUrl: page.url,
    reviewReason: "The application exceeded the 20-step automatic navigation limit."
  });
  cdp.socket.close();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((error) => {
  // This stream is shown verbatim in the portal's terminal panel, so keep it readable.
  console.error(String(error.message || error));
  process.exitCode = 1;
});
