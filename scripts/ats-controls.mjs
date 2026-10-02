import { fillPlan } from './internship-browser-agent.mjs';

const stateCodes = new Map([
  ['alabama','AL'],['alaska','AK'],['arizona','AZ'],['arkansas','AR'],['california','CA'],['colorado','CO'],
  ['connecticut','CT'],['delaware','DE'],['florida','FL'],['georgia','GA'],['hawaii','HI'],['idaho','ID'],
  ['illinois','IL'],['indiana','IN'],['iowa','IA'],['kansas','KS'],['kentucky','KY'],['louisiana','LA'],
  ['maine','ME'],['maryland','MD'],['massachusetts','MA'],['michigan','MI'],['minnesota','MN'],
  ['mississippi','MS'],['missouri','MO'],['montana','MT'],['nebraska','NE'],['nevada','NV'],
  ['new hampshire','NH'],['new jersey','NJ'],['new mexico','NM'],['new york','NY'],['north carolina','NC'],
  ['north dakota','ND'],['ohio','OH'],['oklahoma','OK'],['oregon','OR'],['pennsylvania','PA'],
  ['rhode island','RI'],['south carolina','SC'],['south dakota','SD'],['tennessee','TN'],['texas','TX'],
  ['utah','UT'],['vermont','VT'],['virginia','VA'],['washington','WA'],['west virginia','WV'],
  ['wisconsin','WI'],['wyoming','WY'],['district of columbia','DC']
]);
const regexEscape = value => String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Workday and React-based ATS forms often expose comboboxes instead of native selects.
// Match accessible question labels and current options; never store transient element indices.
export async function fillCustomChoices(frame, profile, answers) {
  const blockers = [];
  const controls = frame.locator('[role="combobox"]:not(select), input[data-uxi-widget-type="selectinput"]');
  for (let index = 0; index < await controls.count(); index++) {
    const control = controls.nth(index);
    if (!await control.isVisible()) continue;
    const meta = await control.evaluate(el => {
      const labelled = (el.getAttribute('aria-labelledby') || '').split(/\s+/).map(id => document.getElementById(id)?.textContent || '').join(' ');
      const explicit = el.id ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`)?.textContent : '';
      return { label: (labelled || explicit || el.getAttribute('aria-label') || el.getAttribute('placeholder') || '').trim(),
        required: el.getAttribute('aria-required') === 'true' || el.required,
        workdaySelectInput: el.getAttribute('data-uxi-widget-type') === 'selectinput',
        value: el.getAttribute('data-uxi-widget-type') === 'selectinput'
          && !/\b0 items selected\b/i.test(el.closest('[data-automation-id="multiSelectContainer"]')?.innerText || '')
          ? '[selected]' : el.value || el.getAttribute('aria-valuetext') || '', type: 'text', tag: 'input', index: 0 };
    });
    if (meta.value) continue;
    const { plan } = fillPlan({ controls: [meta] }, profile, answers);
    if (/^address$/i.test(meta.label) && profile.addressStreet1) {
      plan.splice(0, plan.length, { value: [profile.addressStreet1, profile.addressCity, profile.addressState, profile.addressZip, profile.addressCountry].filter(Boolean).join(', ') });
    }
    if (!plan.length) { if (meta.required) blockers.push({ question: meta.label || 'Custom choice', reason: 'No confirmed answer for this choice.' }); continue; }
    const value = String(plan[0].value);
    try {
      await control.click();
      if (await control.evaluate(el => el.tagName === 'INPUT')) await control.fill(value);
      let option = frame.getByRole('option', { name: value, exact: true }).first();
      if (/\bcity\b|location/i.test(meta.label) && profile.addressCity) {
        await frame.waitForTimeout(600);
        const state = String(profile.addressState || '').trim();
        const code = stateCodes.get(state.toLowerCase()) || state;
        const statePattern = [state, code].filter(Boolean).map(regexEscape).join('|');
        const locationPattern = new RegExp(`^\\s*${regexEscape(profile.addressCity)}\\s*,\\s*(?:${statePattern})\\b`, 'i');
        // SmartRecruiters renders option text in the light DOM of a custom
        // element while the role=option node lives inside its shadow root.
        // Select the exact confirmed city/state pair from the host text.
        const location = frame.locator('spl-dropdown-item').filter({ hasText: locationPattern }).filter({ visible: true }).first();
        if (await location.count()) option = location;
      }
      if (!await option.count()) option = frame.getByText(value, { exact: true }).filter({ visible: true }).last();
      if (!await option.count() && /school|college|university/i.test(meta.label)) {
        option = frame.getByRole('option', { name: 'Other', exact: true }).first();
        if (!await option.count()) option = frame.getByText('Other', { exact: true }).filter({ visible: true }).last();
      }
      if (!await option.count() && /how did you hear|referral source|source/i.test(meta.label)) {
        // Workday populates this prompt asynchronously and some tenants render
        // the choices as plain list items instead of role=option nodes.
        await frame.waitForTimeout(700);
        for (const candidate of ['Simplify', 'Job Postings', 'Job Board', 'Internet']) {
          option = frame.getByRole('option', { name: candidate, exact: true }).filter({ visible: true }).first();
          if (!await option.count()) option = frame.getByText(candidate, { exact: true }).filter({ visible: true }).last();
          if (await option.count()) break;
        }
        if (!await option.count()) option = frame.locator('[role="option"], [role="listbox"] li, [data-automation-id="promptOption"]')
          .filter({ hasText: /simplify|job board|internet/i }).filter({ visible: true }).first();
      }
      if (!await option.count() && /prefer not to answer/i.test(value)) {
        option = frame.getByRole('option').filter({ hasText: /decline|prefer not|do not (?:want|wish)|choose not|not (?:to )?disclose|not self.identify/i }).first();
      }
      if (!await option.count() && /^address$/i.test(meta.label)) {
        option = frame.getByRole('option').filter({ visible: true }).first();
        if (!await option.count()) option = frame.locator('.ui-select-choices-row:visible').first();
      }
      await option.click();
      if (meta.workdaySelectInput) {
        await frame.waitForTimeout(350);
        const selected = await control.evaluate(el => !/\b0 items selected\b/i.test(
          el.closest('[data-automation-id="multiSelectContainer"]')?.innerText || ''
        ));
        if (!selected) blockers.push({
          question: meta.label,
          reason: 'The employer requires a listed source, but none exactly matches the confirmed source.'
        });
      }
    } catch { blockers.push({ question: meta.label, reason: 'No exact option matched the confirmed answer.' }); }
  }
  return blockers;
}
