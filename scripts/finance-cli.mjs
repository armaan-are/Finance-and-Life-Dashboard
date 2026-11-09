#!/usr/bin/env node
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  stdout.write('Lifepane Finance CLI\n\nUsage: npm run finance:cli -- [--url http://127.0.0.1:3000] [--no-color]\n\nStart Lifepane first with npm run dev or the macOS app. The CLI uses its local finance API.\n');
  process.exit(0);
}
const urlIndex = args.indexOf('--url');
if (urlIndex >= 0 && !args[urlIndex + 1]) {
  console.error('--url needs a server address.');
  process.exit(1);
}
let baseUrl;
try {
  baseUrl = new URL(urlIndex >= 0 ? args[urlIndex + 1] : 'http://127.0.0.1:3000');
  if (!['http:', 'https:'].includes(baseUrl.protocol)) throw new Error('Invalid protocol');
} catch {
  console.error('Use an http:// or https:// address with --url.');
  process.exit(1);
}

const color = stdout.isTTY && !args.includes('--no-color') && !process.env.NO_COLOR;
const paint = (code, value) => color ? `\x1b[${code}m${value}\x1b[0m` : String(value);
const teal = value => paint('38;5;44', value);
const mint = value => paint('38;5;120', value);
const amber = value => paint('38;5;221', value);
const coral = value => paint('38;5;210', value);
const dim = value => paint('38;5;245', value);
const bold = value => paint('1', value);
const width = Math.max(56, Math.min(stdout.columns || 80, 100));
const rule = () => dim('─'.repeat(width));
const clear = () => { if (stdout.isTTY) stdout.write('\x1b[2J\x1b[H'); };
const money = value => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(value);
const amount = value => {
  const parsed = Number(String(value ?? '').replace(/[$,\s]/g, ''));
  return Number.isFinite(parsed) ? parsed : 0;
};
const sum = rows => rows.reduce((total, row) => total + amount(row.amount), 0);
const clip = (value, length) => {
  const text = String(value ?? '');
  return text.length > length ? `${text.slice(0, length - 1)}…` : text;
};
const pad = (value, length) => clip(value, length).padEnd(length);
const dateValue = value => {
  const iso = String(value || '').match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (iso) value = `${iso[2]}/${iso[3]}/${iso[1]}`;
  const match = String(value || '').match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!match) return null;
  const date = new Date(Number(match[3]), Number(match[1]) - 1, Number(match[2]));
  return date.getFullYear() === Number(match[3]) && date.getMonth() === Number(match[1]) - 1 && date.getDate() === Number(match[2]) ? date : null;
};
const todayText = () => {
  const now = new Date();
  return `${now.getMonth() + 1}/${now.getDate()}/${now.getFullYear()}`;
};
const inRange = (row, start, end) => {
  const date = dateValue(row.date);
  const from = dateValue(start);
  const to = dateValue(end);
  return date && (!from || date >= from) && (!to || date <= to);
};
const progress = (value, max, size = 20) => {
  const filled = max > 0 ? Math.min(size, Math.max(0, Math.round(value / max * size))) : 0;
  return `${teal('━'.repeat(filled))}${dim('─'.repeat(size - filled))}`;
};

async function api(path, options = {}) {
  const target = new URL(path, baseUrl);
  const response = await fetch(target, {
    ...options,
    headers: { 'content-type': 'application/json', ...options.headers },
    signal: AbortSignal.timeout(8000)
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || `Request failed (${response.status})`);
  return result;
}

const rl = createInterface({ input: stdin, output: stdout });
async function ask(label, fallback = '') {
  const suffix = fallback ? dim(` [${fallback}]`) : '';
  const reply = (await rl.question(`  ${teal('›')} ${label}${suffix}: `)).trim();
  return reply || fallback;
}
async function choose(label, options, back = true) {
  console.log(`\n  ${bold(label)}`);
  options.forEach((item, index) => console.log(`  ${teal(String(index + 1).padStart(2))}  ${item}`));
  if (back) console.log(`  ${dim(' 0  Back')}`);
  while (true) {
    const reply = await ask('Choose');
    if (back && (reply === '0' || !reply)) return -1;
    const value = Number(reply);
    if (Number.isInteger(value) && value >= 1 && value <= options.length) return value - 1;
    console.log(coral('  Enter a menu number.'));
  }
}
async function pause(message = 'Press Enter to continue') { await ask(message); }
async function confirm(message) { return /^(y|yes)$/i.test(await ask(`${message} (yes/no)`, 'no')); }
function heading(title, subtitle = '') {
  clear();
  console.log(`\n${teal('◆')} ${bold('LIFEPANE')} ${dim('/ FINANCE')}                                    ${dim(todayText())}`);
  console.log(rule());
  console.log(`\n  ${bold(title)}`);
  if (subtitle) console.log(`  ${dim(subtitle)}`);
  console.log('');
}
function metric(label, value, tone = mint) {
  console.log(`  ${pad(label, 22)} ${tone(bold(value))}`);
}
function entries(rows, limit = 10) {
  if (!rows.length) { console.log(dim('  No entries to show.')); return; }
  const titleWidth = Math.max(16, Math.min(32, width - 47));
  console.log(dim(`  ${pad('Date', 12)} ${pad('Category', 17)} ${pad('Description', titleWidth)} ${'Amount'.padStart(12)}`));
  for (const row of rows.slice(0, limit)) {
    const signed = row.kind === 'income' ? mint(`+${money(amount(row.amount))}`) : coral(`-${money(amount(row.amount))}`);
    console.log(`  ${pad(row.date || '—', 12)} ${pad(row.category || '—', 17)} ${pad(row.title || '—', titleWidth)} ${signed}`);
  }
  if (rows.length > limit) console.log(dim(`  + ${rows.length - limit} more entries`));
}
function latest(rows) {
  return [...rows].sort((a, b) => (dateValue(b.date)?.getTime() || 0) - (dateValue(a.date)?.getTime() || 0) || b.id - a.id);
}
function currentMonth(rows) {
  const now = new Date();
  return rows.filter(row => {
    const date = dateValue(row.date);
    return date && date.getMonth() === now.getMonth() && date.getFullYear() === now.getFullYear();
  });
}
async function overview() {
  const data = await api('/api/finance');
  const spending = currentMonth(data.spending);
  const income = currentMonth(data.income);
  const spent = sum(spending);
  const earned = sum(income);
  heading('Your money at a glance', new Date().toLocaleString('en-US', { month: 'long', year: 'numeric' }));
  metric('Income', money(earned));
  metric('Spending', money(spent), coral);
  metric('Net cash flow', `${earned - spent >= 0 ? '+' : ''}${money(earned - spent)}`, earned - spent >= 0 ? mint : coral);
  console.log(`\n  ${bold('Spending by category')}`);
  const grouped = Object.entries(spending.reduce((result, row) => {
    const key = row.category || 'Uncategorized';
    result[key] = (result[key] || 0) + amount(row.amount);
    return result;
  }, {})).sort((a, b) => b[1] - a[1]).slice(0, 6);
  if (!grouped.length) console.log(dim('  No spending recorded this month.'));
  for (const [category, value] of grouped) console.log(`  ${pad(category, 17)} ${progress(value, spent, 16)}  ${money(value)}`);
  console.log(`\n  ${bold('Recent activity')}`);
  entries(latest([...data.spending.map(row => ({ ...row, kind: 'spending' })), ...data.income.map(row => ({ ...row, kind: 'income' }))]), 5);
  await pause();
}

function validateMoney(text) {
  const clean = String(text).replace(/[$,\s]/g, '');
  if (!/^(?:\d+)(?:\.\d{1,2})?$/.test(clean)) return null;
  return Number(clean).toFixed(2);
}
async function moneyPrompt(label, fallback = '') {
  while (true) {
    const result = await ask(label, fallback);
    const value = validateMoney(result);
    if (value !== null) return value;
    console.log(coral('  Enter a nonnegative dollar amount, with at most two decimal places.'));
  }
}
async function datePrompt(label, fallback = todayText()) {
  while (true) {
    const text = await ask(`${label} (M/D/YYYY)`, fallback);
    const date = dateValue(text);
    if (date) return `${date.getMonth() + 1}/${date.getDate()}/${date.getFullYear()}`;
    console.log(coral('  Enter a valid date, such as 10/24/2026.'));
  }
}
async function required(label, fallback = '') {
  while (true) {
    const value = await ask(label, fallback);
    if (value.trim()) return value.trim();
    console.log(coral('  This field is required.'));
  }
}
async function ledgerForm(kind, existing = null) {
  heading(existing ? `Edit ${kind} entry` : `Add ${kind}`, 'Changes are saved to your local Lifepane data.');
  const title = await required('Description', existing?.title || '');
  const category = await required('Category', existing?.category && existing.category !== 'Set Category' ? existing.category : '');
  const value = await moneyPrompt('Amount', existing?.amount || '');
  const date = await datePrompt('Date', existing?.date || todayText());
  console.log(`\n  ${bold(title)} · ${category} · ${money(Number(value))} · ${date}`);
  if (!await confirm('Save this entry?')) return;
  if (existing) {
    await api(`/api/${kind}/${existing.id}`, { method: 'PATCH', body: JSON.stringify({ title, category, amount: value, date }) });
  } else {
    const before = await api(`/api/${kind}`);
    const created = await api(`/api/${kind}`, { method: 'POST' });
    const priorIds = new Set(before[kind].map(row => row.id));
    const blank = created[kind].find(row => !priorIds.has(row.id)) || created[kind].find(row => row.category === 'Set Category' && !row.title && !row.amount && !row.date);
    if (!blank) throw new Error('Could not identify the new ledger row. No entry was saved.');
    try {
      await api(`/api/${kind}/${blank.id}`, { method: 'PATCH', body: JSON.stringify({ title, category, amount: value, date }) });
    } catch (error) {
      if (!priorIds.has(blank.id)) await api(`/api/${kind}/${blank.id}`, { method: 'DELETE' }).catch(() => {});
      throw error;
    }
  }
  console.log(mint('  Saved.'));
  await pause();
}
async function ledger(kind) {
  while (true) {
    const data = await api(`/api/${kind}`);
    const rows = latest(data[kind].filter(row => row.title || amount(row.amount) || row.date));
    heading(kind === 'spending' ? 'Spending ledger' : 'Income ledger', `${rows.length} ${rows.length === 1 ? 'entry' : 'entries'} · ${money(sum(rows))} recorded`);
    entries(rows, 12);
    const action = await choose('What would you like to do?', ['Add entry', 'View or edit an entry', 'Search entries']);
    if (action < 0) return;
    if (action === 0) { await ledgerForm(kind); continue; }
    let candidates = rows;
    if (action === 2) {
      const term = (await ask('Search description or category')).toLowerCase();
      candidates = rows.filter(row => `${row.title} ${row.category}`.toLowerCase().includes(term));
    }
    heading(action === 2 ? 'Search results' : 'Select an entry');
    const page = candidates.slice(0, 30);
    const selected = await choose('Entries', page.map(row => `${pad(row.date || '—', 12)} ${pad(row.title || '—', 26)} ${money(amount(row.amount))}`));
    if (selected < 0) continue;
    const row = page[selected];
    heading(row.title || 'Entry');
    metric('Category', row.category || '—', teal);
    metric('Date', row.date || '—', teal);
    metric('Amount', money(amount(row.amount)), kind === 'income' ? mint : coral);
    const next = await choose('Entry actions', ['Edit', 'Delete']);
    if (next === 0) await ledgerForm(kind, row);
    if (next === 1 && await confirm(`Delete “${row.title || 'this entry'}”?`)) {
      await api(`/api/${kind}/${row.id}`, { method: 'DELETE' });
      console.log(mint('  Deleted.'));
      await pause();
    }
  }
}

function budgetRows(budget, spending) {
  const range = spending.filter(row => inRange(row, budget.startDate, budget.endDate));
  const explicit = new Set(budget.categories.map(row => row.category).filter(category => category !== 'Set Category' && category !== 'All Spending'));
  return budget.categories.filter(row => row.category && row.category !== 'Set Category').map(row => {
    const used = sum(range.filter(item => row.category === 'All Spending' ? !explicit.has(item.category) && item.category !== 'Tuition' : item.category === row.category));
    return { category: row.category, limit: amount(row.amount), used };
  });
}
async function budgets() {
  const data = await api('/api/finance');
  heading('Budgets', `${data.budgets.length} periods`);
  if (!data.budgets.length) { console.log(dim('  No budgets yet. Create one in Lifepane’s Finance page.')); await pause(); return; }
  const selected = await choose('Choose a period', data.budgets.map(budget => `${budget.startDate || 'Start'}  →  ${budget.endDate || 'End'}   ${budget.categories.length} categories`));
  if (selected < 0) return;
  const budget = data.budgets[selected];
  heading('Budget progress', `${budget.startDate || 'Start'}  →  ${budget.endDate || 'End'}`);
  const earned = sum(data.income.filter(row => inRange(row, budget.startDate, budget.endDate)));
  const target = amount(budget.requiredIncome);
  metric('Income earned', money(earned));
  metric('Income target', money(target), teal);
  console.log(`  ${progress(earned, target)}  ${target ? `${Math.min(100, Math.round(earned / target * 100))}%` : 'No target'}`);
  console.log(`\n  ${bold('Category limits')}`);
  const rows = budgetRows(budget, data.spending);
  if (!rows.length) console.log(dim('  No category limits in this budget.'));
  for (const row of rows) {
    const remaining = row.limit - row.used;
    console.log(`  ${pad(row.category, 17)} ${progress(row.used, row.limit, 14)}  ${money(row.used)} / ${money(row.limit)}`);
    console.log(`  ${' '.repeat(17)} ${remaining < 0 ? coral(`${money(-remaining)} over`) : dim(`${money(remaining)} left`)}`);
  }
  await pause();
}

async function cashFlow() {
  const { budgetBuilder: plan } = await api('/api/budget-builder');
  heading('Cash-flow plan', `${plan.buckets.length} buckets`);
  metric('Starting cash', money(amount(plan.startingCash)));
  if (!plan.buckets.length) console.log(dim('  No plan buckets yet. Arrange them in Lifepane’s budget builder.'));
  for (const bucket of plan.buckets) {
    console.log(`\n  ${teal('◆')} ${bold(bucket.name || 'Untitled bucket')}  ${dim(`${bucket.startDate || 'Start'} → ${bucket.endDate || 'End'}`)}`);
    let income = 0;
    let expenses = 0;
    for (const block of bucket.blocks) {
      const value = amount(block.amount);
      if (block.type === 'income') income += value; else expenses += value;
      console.log(`    ${block.type === 'income' ? mint('+') : coral('−')} ${pad(block.name || block.category || 'Item', 28)} ${money(value)} ${dim(block.repeatRule && block.repeatRule !== 'once' ? `· ${block.repeatRule}` : '')}`);
    }
    console.log(`    ${dim('Base items')}  ${income - expenses >= 0 ? mint(money(income - expenses)) : coral(money(income - expenses))}`);
  }
  console.log(`\n  ${dim('Recurring items show their base amount here; use the budget builder for expanded projections.')}`);
  await pause();
}

async function accountsAndDebt() {
  const data = await api('/api/finance');
  heading('Accounts & debt', data.plaidAccountsRefreshedOn ? `Saved bank snapshot · ${data.plaidAccountsRefreshedOn}` : 'Saved local snapshot');
  console.log(`  ${bold('Connected accounts')}`);
  if (!data.plaidAccounts.length) console.log(dim('  No cached connected accounts.'));
  for (const account of data.plaidAccounts) {
    const balance = account.balances?.current ?? account.balances?.available ?? account.current ?? account.available;
    const currency = account.balances?.isoCurrencyCode || 'USD';
    const display = balance == null ? dim('Balance unavailable') : currency === 'USD' ? money(Number(balance)) : `${Number(balance).toFixed(2)} ${currency}`;
    console.log(`  ${pad(account.name || 'Account', 28)} ${display}  ${dim(account.institutionName || account.subtype || '')}`);
  }
  console.log(`\n  ${bold('Student loans')}`);
  if (!data.loans.length) console.log(dim('  No loans recorded.'));
  for (const loan of data.loans) {
    console.log(`  ${pad(loan.name || 'Loan', 28)} ${money(amount(loan.principal))}  ${dim(`${loan.interestRate || '—'}% · ${loan.subsidyType || '—'}`)}`);
  }
  await pause();
}

async function main() {
  try { await api('/api/health'); }
  catch { throw new Error(`Cannot reach Lifepane at ${baseUrl.origin}. Start it with npm run dev or open the macOS app.`); }
  while (true) {
    heading('Choose a view', 'Live local finance data · enter a number to navigate');
    const selection = await choose('Finance', [
      'Overview                 Monthly totals and recent activity',
      'Spending                 Browse and edit expenses',
      'Income                   Browse and edit earnings',
      'Budgets                  Track category limits',
      'Cash-flow plan           Inspect upcoming buckets',
      'Accounts & debt          Saved balances and loans',
      'Refresh                  Reload the dashboard',
      'Quit'
    ], false);
    if (selection === 0) await overview();
    if (selection === 1) await ledger('spending');
    if (selection === 2) await ledger('income');
    if (selection === 3) await budgets();
    if (selection === 4) await cashFlow();
    if (selection === 5) await accountsAndDebt();
    if (selection === 6) continue;
    if (selection === 7) return;
  }
}

main().catch(error => {
  console.error(`\n${coral('Error:')} ${error.message}`);
  process.exitCode = 1;
}).finally(() => rl.close());
