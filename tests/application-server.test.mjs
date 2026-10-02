import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
test('server protects submissions, migrates profiles and recovers interrupted runs', { timeout: 30000, skip: !process.env.LIFEPANE_BROWSER_TESTS }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lifepane-server-test-'));
  const cli = join(dir, 'fixture-codex');
  writeFileSync(cli, '#!/bin/sh\necho fixture-codex\n', { mode: 0o700 });
  const port = 19477, origin = `http://127.0.0.1:${port}`;
  let child;
  async function start() {
    child = spawn(process.execPath, ['server.js'], { env: { ...process.env, PORT: String(port), LIFE_PORTAL_DATA_DIR: dir,
      LIFE_PORTAL_ENV_PATH: join(dir,'no.env'), LIFEPANE_AGENT_PAUSED: '1', LIFEPANE_AUTOPILOT_SKIP_REFRESH: '1', LIFEPANE_DISABLE_WAKE_LOCK: '1',
      LIFEPANE_CODEX_PATH: cli, LIFEPANE_TEST_WORKER_TOKEN: 'fixture-worker' }, stdio: ['ignore','pipe','pipe'] });
    await new Promise((resolve, reject) => { child.stdout.on('data', chunk => { if (String(chunk).includes('Lifepane running')) resolve(); }); child.on('error', reject); child.on('exit', code => reject(new Error(`Server exited ${code}`))); });
  }
  async function stop() { const done = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGTERM'); await done; }
  const sql = statement => execFileSync('sqlite3', [join(dir,'life-portal.sqlite'), statement], { encoding:'utf8' }).trim();
  const post = (path, body, headers={}) => fetch(origin + path, { method:'POST', headers:{'content-type':'application/json',...headers},body:JSON.stringify(body) });
  try {
    await start();
    assert.equal((await fetch(origin+'/api/health')).status,200);
    assert.equal((await post('/api/work/runs/1/checkpoint',{status:'submitted'})).status,403);
    assert.equal((await post('/api/work/runs/1/navigation-plan',{candidates:[]})).status,403);
    assert.equal((await post('/api/work/runs/1/account',{host:'jobs.example.invalid',email:'fixture@example.invalid'})).status,403);
    assert.equal((await post('/api/work/runs/1/submit',{}, {origin:'https://employer.invalid'})).status,403);
    const profile = await fetch(origin+'/api/work/agent/profile',{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify({finalSubmitRequiresApproval:false})});
    assert.equal((await profile.json()).profile.finalSubmitRequiresApproval,false);
    sql("INSERT INTO work_applications (id,company,role) VALUES (1,'Fixture','Engineer'); INSERT INTO work_application_runs (id,application_id,status,cli_status) VALUES (1,1,'submitted','complete'),(2,1,'submitting','running'),(3,1,'tailoring','running');");
    assert.equal((await post('/api/work/runs/1/submit',{})).status,409);
    assert.equal((await post('/api/work/runs/1/approve',{})).status,409);
    assert.equal((await post('/api/work/runs/1/answers',{answers:[{question:'Anything',answer:'Yes'}]})).status,409);
    sql("INSERT INTO work_application_runs (id,application_id,status,cli_status) VALUES (4,1,'running','running');");
    assert.equal((await post('/api/work/runs/4/checkpoint',{status:'blocked',replaceOpenQuestions:true,answers:[{question:'Old question',needsReview:true}]},{'x-lifepane-worker':'fixture-worker'})).status,200);
    assert.equal((await post('/api/work/runs/4/checkpoint',{status:'blocked',replaceOpenQuestions:true,answers:[{question:'New question',needsReview:true}]},{'x-lifepane-worker':'fixture-worker'})).status,200);
    assert.equal(sql("SELECT question FROM work_application_answers WHERE run_id=4 AND needs_review=1 AND resolved_at='';"),'New question');
    const preview = Buffer.alloc(128); preview.set([0xff,0xd8,0xff]);
    assert.equal((await fetch(origin+'/api/work/runs/4/preview',{method:'POST',headers:{'content-type':'image/jpeg'},body:preview})).status,403);
    assert.equal((await fetch(origin+'/api/work/runs/4/preview',{method:'POST',headers:{'content-type':'image/jpeg','x-lifepane-worker':'fixture-worker'},body:preview})).status,200);
    const previewResponse = await fetch(origin+'/api/work/runs/4/preview');
    assert.equal(previewResponse.status,200); assert.equal(previewResponse.headers.get('content-type'),'image/jpeg');
    assert.equal((await post('/api/work/runs/4/cancel',{})).status,200);
    assert.equal(sql('SELECT status FROM work_application_runs WHERE id=4;'),'cancelled');
    await stop(); await start();
    assert.equal(sql('SELECT status FROM work_application_runs WHERE id=1;'),'submitted');
    assert.equal(sql('SELECT status FROM work_application_runs WHERE id=2;'),'submission_unknown');
    assert.equal(sql('SELECT status FROM work_application_runs WHERE id=3;'),'blocked');
    await fetch(origin+'/api/work/agent/profile',{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify({
      email:'fixture@example.invalid',phone:'555-0100',addressStreet1:'1 Test Way',addressCity:'Testville',addressState:'New York',addressZip:'10001',addressCountry:'United States',
      school:'Fixture University',major:'Computer Science',graduationDate:'May 2028',workAuthorization:'Authorized',sponsorship:'No',finalSubmitRequiresApproval:false,certificationAuthorized:true
    })});
    await post('/api/work/resume-templates',{name:'Fixture',latex:'\\documentclass{article}\\n\\usepackage{hyperref}\\n\\begin{document}\\href{mailto:fixture@example.invalid}{fixture@example.invalid}\\end{document}'});
    const key='b'.repeat(32);
    const secondKey='c'.repeat(32);
    sql(`INSERT INTO work_internships(source_key,company,role,application_url,source_order) VALUES
      ('${key}','Autopilot Fixture','Intern','https://example.invalid/job',1),
      ('${secondKey}','Second Fixture','Intern','https://example.invalid/job-2',2);`);
    const startedResponse=await post('/api/work/agent/autopilot/start',{targetCount:2});
    assert.equal(startedResponse.status,202);
    const started=await startedResponse.json();
    assert.equal(started.autopilot.status,'active');
    assert.equal(started.autopilot.stats.started,1);
    assert.equal(sql(`SELECT autopilot_batch_id IS NOT NULL FROM work_application_runs WHERE source_key='${key}';`),'1');
    sql("UPDATE work_application_runs SET status='blocked',job_description='' WHERE id=5;");
    const retryDiscovery=await post('/api/work/runs/5/resume-browser',{});
    assert.equal(retryDiscovery.status,202);
    assert.equal(sql('SELECT status FROM work_application_runs WHERE id=5;'),'discovering');
    await post('/api/work/runs/5/cancel',{});
    await new Promise(resolve => setTimeout(resolve, 150));
    const accountResponse=await post('/api/work/runs/5/account',{host:'jobs.example.invalid',email:'fixture@example.invalid'},{'x-lifepane-worker':'fixture-worker'});
    assert.equal(accountResponse.status,200);
    assert.equal(sql("SELECT email FROM work_ats_accounts WHERE host='jobs.example.invalid';"),'fixture@example.invalid');
    const transcript=Buffer.concat([Buffer.from('%PDF-1.4\n'),Buffer.alloc(1200,32),Buffer.from('\n%%EOF')]);
    const transcriptResponse=await fetch(origin+'/api/work/agent/transcript',{method:'POST',headers:{'content-type':'application/pdf'},body:transcript});
    assert.equal(transcriptResponse.status,200);
    assert.equal((await fetch(origin+'/api/work/agent/transcript')).status,200);
    sql("UPDATE work_application_runs SET status='blocked',job_description='' WHERE id=5;");
    const paused=await (await post('/api/work/agent/autopilot/pause',{})).json();
    assert.equal(paused.autopilot.status,'paused');
    const resumed=await (await post('/api/work/agent/autopilot/start',{targetCount:2})).json();
    assert.equal(resumed.autopilot.status,'active');
    assert.equal(resumed.autopilot.id,started.autopilot.id);
    assert.equal(resumed.autopilot.stats.submitted,0);
    assert.equal(resumed.autopilot.stats.started,2);
    assert.equal(sql(`SELECT COUNT(*) FROM work_application_runs WHERE source_key='${secondKey}' AND autopilot_batch_id IS NOT NULL;`),'1');
    await post('/api/work/agent/autopilot/pause',{});
  } finally { if (child && child.exitCode === null) await stop(); rmSync(dir,{recursive:true,force:true}); }
});
