import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { createServer } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('complete pipeline: discover, tailor, compile, upload, submit, receipt, tracker and duplicate guard', { timeout: 120000, skip: !process.env.LIFEPANE_BROWSER_TESTS }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lifepane-pipeline-test-'));
  const cli = join(dir, 'fixture-codex');
  writeFileSync(cli, `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv.includes('--version')) { console.log('fixture-codex'); process.exit(0); }
const directory = process.argv[process.argv.indexOf('-C') + 1];
const output = process.argv[process.argv.indexOf('-o') + 1];
fs.writeFileSync(output, JSON.stringify({latex: fs.readFileSync(directory + '/canonical-resume.tex','utf8'), summary:'Fixture response without a model call',keywords:['testing']}));
`, { mode: 0o700 });
  const employer = createServer((req, res) => {
    res.setHeader('content-type','text/html');
    if (req.url === '/job') res.end('<h1>Software Engineering Intern</h1><p>' + 'Build reliable applications with JavaScript, automated testing, clear documentation, and a collaborative team. '.repeat(4) + '</p><a href="/apply">Apply now</a>');
    else res.end('<form onsubmit="event.preventDefault();document.body.innerHTML=\'Thank you for applying! Your application has been received.\'"><label>Email<input type="email" required></label><label>Resume<input type="file" required></label><button>Submit application</button></form>');
  });
  await new Promise(resolve => employer.listen(0,'127.0.0.1',resolve));
  const jobUrl = `http://127.0.0.1:${employer.address().port}/job`;
  const portProbe = createServer(); await new Promise(resolve => portProbe.listen(0,'127.0.0.1',resolve));
  const debugPort = portProbe.address().port; await new Promise(resolve => portProbe.close(resolve));
  const context = await chromium.launchPersistentContext(join(dir,'chrome'), { headless: true,
    executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',args:[`--remote-debugging-port=${debugPort}`] });
  const child = spawn(process.execPath,['server.js'],{env:{...process.env,PORT:'19478',LIFE_PORTAL_DATA_DIR:dir,LIFE_PORTAL_ENV_PATH:join(dir,'no.env'),
    LIFEPANE_CODEX_PATH:cli,CHROME_CDP_URL:`http://127.0.0.1:${debugPort}`},stdio:['ignore','pipe','pipe']});
  let logs=''; child.stdout.on('data', c=>logs+=c); child.stderr.on('data',c=>logs+=c);
  const sql = statement => execFileSync('sqlite3',[join(dir,'life-portal.sqlite'),statement],{encoding:'utf8'}).trim();
  const api = async (path,body,method='POST') => {
    const response = await fetch('http://127.0.0.1:19478/api/work/'+path,{method,headers:{'content-type':'application/json'},body:JSON.stringify(body)});
    const result = await response.json(); assert.ok(response.ok,JSON.stringify(result)); return result;
  };
  try {
    await new Promise((resolve,reject)=>{child.stdout.on('data',c=>{if(String(c).includes('Lifepane running'))resolve();});child.on('error',reject);});
    await api('agent/profile',{email:'fixture@example.invalid',finalSubmitRequiresApproval:false},'PATCH');
    await api('resume-templates',{name:'Fixture',latex:'\\documentclass{article}\n\\begin{document}\nTest Applicant. Software development and testing experience.\n\\end{document}'});
    const key='a'.repeat(32);
    sql(`INSERT INTO work_internships (source_key,company,role,application_url) VALUES ('${key}','Fixture','Intern','${jobUrl}');`);
    const result=await api(`internships/${key}/prepare`,{autoDiscover:true});
    let status='';
    for(let i=0;i<100;i++) {
      status=sql(`SELECT status FROM work_application_runs WHERE id=${result.runId};`);
      if(['submitted','blocked','submission_unknown'].includes(status))break;
      await new Promise(resolve=>setTimeout(resolve,500));
    }
    assert.equal(status,'submitted', sql('SELECT cli_output || review_reason FROM work_application_runs;')+logs);
    assert.equal(sql('SELECT status FROM work_applications;'),'Applied');
    assert.equal(sql('SELECT decision FROM work_internships;'),'applied');
    assert.equal(sql("SELECT COUNT(*) FROM work_status_history WHERE status='Applied';"),'1');
    assert.ok(existsSync(sql('SELECT pdf_path FROM work_resume_versions WHERE tailoring_status=\'tailored\';')));
    assert.ok(existsSync(join(dir,'work-artifacts',`application-run-${result.runId}-browser.jpg`)));
    const duplicate=await fetch(`http://127.0.0.1:19478/api/work/internships/${key}/prepare`,{method:'POST',headers:{'content-type':'application/json'},body:'{"autoDiscover":true}'});
    assert.equal(duplicate.ok,false);
    assert.equal(sql('SELECT COUNT(*) FROM work_application_runs;'),'1');
  } finally {
    const done=new Promise(resolve=>child.once('exit',resolve));child.kill('SIGTERM');await done;
    await context.close(); await new Promise(resolve=>employer.close(resolve)); rmSync(dir,{recursive:true,force:true});
  }
});
