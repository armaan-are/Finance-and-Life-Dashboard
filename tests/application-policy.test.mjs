import test from 'node:test';
import assert from 'node:assert/strict';
import { submissionReceipt, resumeUpload, transcriptUpload, finalAction, reusableQuestion, platformFor } from '../scripts/application-policy.mjs';
import { fillPlan } from '../scripts/internship-browser-agent.mjs';
import { chooseNavigationAction } from '../scripts/ai-navigation.mjs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
test('only employer receipts count as submitted', () => {
  for (const text of ['Submit application', 'Error: email is required', 'Something went wrong']) assert.equal(submissionReceipt(text), '');
  assert.ok(submissionReceipt('Thank you for applying!'));
  assert.ok(submissionReceipt('Your application has been received.'));
});
test('resume PDF is never attached as a cover letter or transcript', () => {
  assert.ok(resumeUpload('Upload your resume'));
  assert.equal(resumeUpload('Cover letter'), false);
  assert.equal(resumeUpload('Transcript file'), false);
  assert.ok(transcriptUpload('Unofficial transcript'));
  assert.equal(transcriptUpload('Resume or CV'), false);
});
test('legal and job-specific answers are not reused across employers', () => {
  assert.equal(reusableQuestion('Will you relocate for this role?'), false);
  assert.equal(reusableQuestion('I certify this application is accurate'), false);
  assert.equal(reusableQuestion('Please specify'), false);
  assert.equal(reusableQuestion('What is your school name?'), true);
});
test('negative citizenship is never turned into yes', () => {
  const page = { controls: [{ index: 0, type: 'text', tag: 'input', label: 'citizenship', required: true, value: '' }] };
  const result = fillPlan(page, { citizenship: 'Not a United States citizen' });
  assert.equal(result.plan.length, 0); assert.equal(result.blockers.length, 1);
});
test('answer matching does not equate opposite questions', () => {
  const page = { controls: [{ index: 0, type: 'text', tag: 'input', label: 'Do you have experience with Java but not Python?', required: true, value: '' }] };
  assert.equal(fillPlan(page, {}, [{question: 'Do you have experience with Java?', answer: 'Yes'}]).plan.length, 0);
});
test('autopilot can decline optional demographic self-identification', () => {
  const page = { controls: [
    { index: 0, name: 'race', type: 'radio', tag: 'input', group: 'Race or ethnicity', optionLabel: 'Asian', required: true, checked: false },
    { index: 1, name: 'race', type: 'radio', tag: 'input', group: 'Race or ethnicity', optionLabel: 'I do not wish to disclose', required: true, checked: false }
  ] };
  const result = fillPlan(page, { declineVoluntaryDemographics: true });
  assert.equal(result.blockers.length, 0);
  assert.equal(result.plan[0].index, 1);
});
test('optional preferred-name and phone-extension fields are never invented', () => {
  const page = { controls: [
    { index: 0, name: 'preferred', type: 'checkbox', tag: 'input', group: 'I have a preferred name', optionLabel: 'Yes', required: false, checked: false },
    { index: 1, type: 'text', tag: 'input', label: 'Phone Extension', required: false, value: '' },
    { index: 2, type: 'text', tag: 'input', label: 'Country Phone Code', required: true, value: '' }
  ] };
  const result = fillPlan(page, { name: 'Test Applicant', preferredName: '', phone: '555-0100' });
  assert.equal(result.plan.some(item => item.index === 0 || item.index === 1), false);
  assert.equal(result.plan.find(item => item.index === 2)?.value, '+1');
});
test('a choice group heading is never filled with a text-field name value', () => {
  const page = { controls: [
    { index: 0, name: 'legal-name-choice', type: 'radio', tag: 'input', group: 'Legal Name', optionLabel: 'Yes', required: false, checked: false },
    { index: 1, name: 'legal-name-choice', type: 'radio', tag: 'input', group: 'Legal Name', optionLabel: 'No', required: false, checked: false }
  ] };
  const result = fillPlan(page, { name: 'Test Applicant' });
  assert.equal(result.plan.length, 0);
  assert.equal(result.blockers.length, 0);
});
test('Workday selectinput widgets are left to the custom choice controller', () => {
  const page = { controls: [
    { index: 0, type: 'text', tag: 'input', widgetType: 'selectinput', label: 'How Did You Hear About Us?*', required: true, value: '' }
  ] };
  const result = fillPlan(page, {});
  assert.equal(result.plan.length, 0);
  assert.equal(result.blockers.length, 0);
});
test('platform detection and final button recognition', () => {
  assert.equal(platformFor('https://company.wd1.myworkdayjobs.com/en-US/jobs'), 'workday');
  assert.equal(platformFor('https://careers.example.icims.com'), 'icims');
  assert.ok(finalAction('Submit my application')); assert.equal(finalAction('Next'), false);
});
test('AI navigation can only return an allowlisted exact candidate', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lifepane-navigation-test-'));
  const cli = join(directory, 'fixture-codex');
  writeFileSync(cli, `#!/usr/bin/env node
const fs=require('node:fs');
const output=process.argv[process.argv.indexOf('-o')+1];
fs.writeFileSync(output,JSON.stringify({candidateId:'action-1',reason:'Advances the form',confidence:'high'}));
`, { mode: 0o700 });
  try {
    const result = await chooseNavigationAction({ cli, directory: join(directory, 'run'), pageUrl: 'https://example.invalid/apply',
      pageText: 'Continue your application', candidates: [{id:'action-0',text:'Cancel'},{id:'action-1',text:'Proceed to profile'}] });
    assert.equal(result.id, 'action-1');
    assert.equal(result.text, 'Proceed to profile');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
