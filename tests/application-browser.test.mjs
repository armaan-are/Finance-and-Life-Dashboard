import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('browser integration: PDF upload, iframe, approval, receipts, unknown outcomes and missing fields', { timeout: 120000, skip: !process.env.LIFEPANE_BROWSER_TESTS }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lifepane-browser-test-'));
  const pdf = join(dir, 'resume.pdf'); writeFileSync(pdf, '%PDF-1.4\nfixture\n%%EOF');
  let checkpoints = [], scenario, origin;
  const server = createServer(async (req, res) => {
    if (req.url.startsWith('/api/work/agent/next')) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ run: { id: 1, status: 'ready', startedAt: '', portalUrl: origin + '/form',
        resumePdfPath: pdf, transcriptPath: scenario.transcript ? pdf : '', profile: { name: 'Test Applicant', email: 'test@example.invalid', addressCountry: 'United States' }, answerMemory: [], submitApproved: scenario.approved } })); return;
    }
    if (req.url.endsWith('/checkpoint')) {
      let body = ''; for await (const chunk of req) body += chunk;
      checkpoints.push(JSON.parse(body)); res.setHeader('content-type', 'application/json'); res.end('{}'); return;
    }
    if (req.url.endsWith('/account')) { res.setHeader('content-type', 'application/json'); res.end('{"accounts":[]}'); return; }
    res.setHeader('content-type', 'text/html');
    if (req.url === '/form' && scenario.iframe) { res.end('<iframe title="Application" src="/embedded" width="700" height="500"></iframe>'); return; }
    if (req.url === '/form' && scenario.shadow) { res.end(`<smart-form></smart-form><script>
      customElements.define('smart-input',class extends HTMLElement{connectedCallback(){this.attachShadow({mode:'open'}).innerHTML='<input type="email">';}});
      customElements.define('smart-upload',class extends HTMLElement{connectedCallback(){this.attachShadow({mode:'open'}).innerHTML='<input type="file">';}});
      customElements.define('smart-button',class extends HTMLElement{connectedCallback(){this.attachShadow({mode:'open'}).innerHTML='<button type="button"><slot></slot></button>';}});
      const host=document.querySelector('smart-form'); const root=host.attachShadow({mode:'open'});
      root.innerHTML='<smart-input label="Email" required></smart-input><smart-upload label="Resume"></smart-upload><smart-button><span>Submit application</span></smart-button>';
      root.querySelector('smart-button').addEventListener('click',()=>document.body.innerHTML='Your application has been received.');
    </script>`); return; }
    res.end(`<form onsubmit="event.preventDefault(); ${scenario.receipt ? "document.body.innerHTML='Your application has been received.'" : "document.body.innerHTML='Unexpected error. Please contact support.'"}">
      <label>Email <input name="email" type="email" required></label>
      ${scenario.password ? '<label>Password<input type="password" required></label><label>Confirm Password<input type="password" required></label>' : ''}
      <label>Resume <input type="file" required></label>${scenario.resumeAlready ? '<button type="button">Replace Resume</button>' : ''}
      ${scenario.transcript ? '<label>Unofficial transcript <input type="file" required></label>' : ''}
      ${scenario.captcha ? '<textarea name="h-captcha-response"></textarea>' : ''}
      ${scenario.missing ? '<label>Unknown required fact<input required name="unknown"></label>' : ''}
      ${scenario.custom ? '<label id="country-label">Country</label><button type="button" role="combobox" aria-labelledby="country-label" aria-required="true" onclick="document.getElementById(\'country-option\').hidden=false"></button><div id="country-option" role="option" hidden onclick="document.querySelector(\'[role=combobox]\').setAttribute(\'aria-valuetext\',\'United States\');this.hidden=true">United States</div>' : ''}
      <button>Submit application</button></form>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  const portProbe = createServer();
  await new Promise(resolve => portProbe.listen(0, '127.0.0.1', resolve));
  const debugPort = portProbe.address().port;
  await new Promise(resolve => portProbe.close(resolve));
  const context = await chromium.launchPersistentContext(join(dir, 'chrome'), { headless: true,
    executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', args: [`--remote-debugging-port=${debugPort}`] });
  try {
    for (scenario of [
      { approved: false, expected: 'awaiting_submission' },
      { approved: false, resumeAlready: true, expected: 'awaiting_submission' },
      { approved: false, custom: true, expected: 'awaiting_submission' },
      { approved: true, receipt: true, shadow: true, expected: 'submitted' },
      { approved: false, transcript: true, expected: 'awaiting_submission' },
      { approved: true, receipt: true, iframe: true, expected: 'submitted' },
      { approved: true, receipt: false, expected: 'submission_unknown' },
      { approved: true, missing: true, expected: 'blocked' },
      { approved: true, password: true, captcha: true, expected: 'blocked' }
    ]) {
      checkpoints = [];
      const child = spawn(process.execPath, ['scripts/application-runner.mjs', '--run'], { env: { ...process.env,
        LIFEPANE_URL: origin, LIFEPANE_RUN_ID: '1', LIFEPANE_CHROME_PROFILE: join(dir, 'chrome'), CHROME_CDP_URL: `http://127.0.0.1:${debugPort}`,
        LIFEPANE_TEST_PASSWORD: 'Fixture!Password7', LIFEPANE_DISABLE_PREVIEWS: '1' }, stdio: ['ignore','pipe','pipe'] });
      let output = ''; child.stderr.on('data', chunk => output += chunk); child.stdout.on('data', chunk => output += chunk);
      const code = await new Promise(resolve => child.on('close', resolve));
      assert.equal(code, 0, output);
      assert.equal(checkpoints.at(-1)?.status, scenario.expected, JSON.stringify({ checkpoints, output }));
      if (scenario.expected === 'submitted') assert.ok(checkpoints.some(c => c.status === 'submitting'));
      if (scenario.missing) assert.equal(checkpoints.some(c => c.status === 'submitting'), false);
      for (const page of context.pages()) await page.close();
    }
  } finally { await context.close(); await new Promise(resolve => server.close(resolve)); rmSync(dir, { recursive: true, force: true }); }
});
