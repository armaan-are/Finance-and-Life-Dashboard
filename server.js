import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, createReadStream, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { extname, isAbsolute, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { certification, finalAction, reusableQuestion } from './scripts/application-policy.mjs';
import { compilePdf, compilerPath } from './scripts/resume-pdf.mjs';
import { canDraft, draftAnswers } from './scripts/draft-answers.mjs';
import { chooseNavigationAction } from './scripts/ai-navigation.mjs';

const root = fileURLToPath(new URL(".", import.meta.url));
const configuredEnvPath = process.env.LIFE_PORTAL_ENV_PATH;
const envPath = configuredEnvPath
  ? (isAbsolute(configuredEnvPath) ? configuredEnvPath : resolve(root, configuredEnvPath))
  : join(root, ".env");
const publicDir = join(root, "public");
const vendorFiles = {
  "/vendor/d3/d3.min.js": join(root, "node_modules", "d3", "dist", "d3.min.js"),
  "/vendor/d3-sankey/d3-sankey.min.js": join(root, "node_modules", "d3-sankey", "dist", "d3-sankey.min.js")
};

function loadEnvFile() {
  if (!existsSync(envPath)) {
    return;
  }

  for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const equalsIndex = trimmed.indexOf("=");
    if (equalsIndex === -1) {
      continue;
    }

    const key = trimmed.slice(0, equalsIndex).trim();
    let value = trimmed.slice(equalsIndex + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (key && !Object.hasOwn(process.env, key)) {
      process.env[key] = value;
    }
  }
}

loadEnvFile();

const port = Number(process.env.PORT || 3000);
const configuredDataDir = process.env.LIFE_PORTAL_DATA_DIR || "data";
const dataDir = isAbsolute(configuredDataDir) ? configuredDataDir : resolve(root, configuredDataDir);
const dbPath = join(dataDir, "life-portal.sqlite");
const profilePhotoPath = join(dataDir, "profile-photo.jpg");
const workArtifactsDir = join(dataDir, "work-artifacts");
const workTranscriptPath = join(workArtifactsDir, "confirmed-transcript.pdf");
const codexRunsDir = join(workArtifactsDir, "codex-runs");
const codexModel = "gpt-5.5";
const activeCodexRuns = new Map();
const activeBrowserRuns = new Map();
const workerToken = process.env.LIFEPANE_TEST_WORKER_TOKEN || randomBytes(32).toString('hex');
let autopilotWakeProcess = null;

function workRunPreviewPath(runId) {
  return join(workArtifactsDir, `application-run-${Number(runId)}-browser.jpg`);
}

function startAutopilotWakeLock() {
  if (process.platform !== 'darwin' || process.env.LIFEPANE_DISABLE_WAKE_LOCK === '1' || autopilotWakeProcess?.exitCode === null) return;
  if (!existsSync('/usr/bin/caffeinate')) return;
  const child = spawn('/usr/bin/caffeinate', ['-dimsu'], { stdio: 'ignore' });
  child.on('error', () => {
    if (autopilotWakeProcess === child) autopilotWakeProcess = null;
  });
  child.on('exit', () => {
    if (autopilotWakeProcess === child) autopilotWakeProcess = null;
  });
  autopilotWakeProcess = child;
}

function stopAutopilotWakeLock() {
  if (autopilotWakeProcess?.exitCode === null) autopilotWakeProcess.kill('SIGTERM');
  autopilotWakeProcess = null;
}

const mimeTypes = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml"
};

const ledgers = {
  spending: "spending",
  income: "income"
};
const defaultCategories = {
  spending: [
    "Set Category",
    "Alcohol",
    "Subscriptions",
    "Clothing",
    "Educational",
    "Luxuries",
    "Necessities",
    "Dining",
    "Transportation",
    "Gambling",
    "Extracted Value",
    "Tuition",
    "Gifts",
    "Car"
  ],
  income: [
    "Set Category",
    "Work Income",
    "Interest",
    "CashApp",
    "Venmo",
    "Tax Return",
    "Gambling Income",
    "Zelle",
    "Other",
    "Credit Cashback",
    "Gift"
  ]
};
const workStatuses = ["Saved", "Applied", "Screen", "Interview", "Offer", "Rejected", "Withdrawn"];
const internshipSourceUrl = "https://raw.githubusercontent.com/SimplifyJobs/Summer2027-Internships/dev/README.md";
const internshipRefreshCooldownMs = 15 * 60 * 1000;
let internshipRefreshPromise = null;
let internshipLastRefreshAttempt = 0;
const plaidStartDate = "2026-06-01";
const plaidApiHosts = {
  sandbox: "https://sandbox.plaid.com",
  development: "https://development.plaid.com",
  production: "https://production.plaid.com"
};

function initDatabase() {
  mkdirSync(dataDir, { recursive: true });
  execFileSync("sqlite3", [
    dbPath,
    `PRAGMA journal_mode = WAL;
     CREATE TABLE IF NOT EXISTS portal_meta (
       key TEXT PRIMARY KEY,
       value TEXT NOT NULL
     );
     INSERT OR IGNORE INTO portal_meta (key, value)
     VALUES ('created_by', 'life-portal');
     CREATE TABLE IF NOT EXISTS spending (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       category TEXT NOT NULL,
       title TEXT NOT NULL DEFAULT '',
       amount TEXT NOT NULL DEFAULT '',
       created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
     );
     CREATE TABLE IF NOT EXISTS income (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       category TEXT NOT NULL,
       title TEXT NOT NULL DEFAULT '',
       amount TEXT NOT NULL DEFAULT '',
       date TEXT NOT NULL DEFAULT '',
       created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
     );
     CREATE TABLE IF NOT EXISTS budgets (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       start_date TEXT NOT NULL DEFAULT '',
       end_date TEXT NOT NULL DEFAULT '',
       required_income TEXT NOT NULL DEFAULT '',
       created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
     );
     CREATE TABLE IF NOT EXISTS budget_categories (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       budget_id INTEGER NOT NULL,
       category TEXT NOT NULL,
       amount TEXT NOT NULL DEFAULT '',
       FOREIGN KEY (budget_id) REFERENCES budgets(id) ON DELETE CASCADE
     );
     CREATE TABLE IF NOT EXISTS budget_builder_buckets (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       name TEXT NOT NULL DEFAULT '',
       start_date TEXT NOT NULL DEFAULT '',
       end_date TEXT NOT NULL DEFAULT '',
       created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
     );
     CREATE TABLE IF NOT EXISTS budget_builder_blocks (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       bucket_id INTEGER NOT NULL,
       type TEXT NOT NULL DEFAULT 'expense',
       name TEXT NOT NULL DEFAULT '',
       amount TEXT NOT NULL DEFAULT '',
       category TEXT NOT NULL DEFAULT '',
       due_date TEXT NOT NULL DEFAULT '',
       repeat_rule TEXT NOT NULL DEFAULT 'once',
       repeat_end_date TEXT NOT NULL DEFAULT '',
       notes TEXT NOT NULL DEFAULT '',
       created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
       FOREIGN KEY (bucket_id) REFERENCES budget_builder_buckets(id) ON DELETE CASCADE
     );
     CREATE TABLE IF NOT EXISTS custom_categories (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       ledger TEXT NOT NULL,
       name TEXT NOT NULL,
       created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
       UNIQUE(ledger, name)
     );
     CREATE TABLE IF NOT EXISTS loans (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       name TEXT NOT NULL DEFAULT '',
       issued_date TEXT NOT NULL DEFAULT '',
       subsidy_type TEXT NOT NULL DEFAULT 'unsubsidized',
       interest_rate TEXT NOT NULL DEFAULT '',
       principal TEXT NOT NULL DEFAULT '',
       created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
     );
     CREATE TABLE IF NOT EXISTS plaid_transactions (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       plaid_transaction_id TEXT NOT NULL UNIQUE,
       account_id TEXT NOT NULL DEFAULT '',
       name TEXT NOT NULL DEFAULT '',
       merchant_name TEXT NOT NULL DEFAULT '',
       amount TEXT NOT NULL DEFAULT '',
       date TEXT NOT NULL DEFAULT '',
       iso_currency_code TEXT NOT NULL DEFAULT '',
       pending INTEGER NOT NULL DEFAULT 0,
       suggested_ledger TEXT NOT NULL DEFAULT '',
       reviewed_at TEXT NOT NULL DEFAULT '',
       skipped_at TEXT NOT NULL DEFAULT '',
       ledger_type TEXT NOT NULL DEFAULT '',
       ledger_id INTEGER,
       description TEXT NOT NULL DEFAULT '',
       created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
     );
     CREATE TABLE IF NOT EXISTS plaid_items (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       item_id TEXT NOT NULL UNIQUE,
       access_token TEXT NOT NULL,
       cursor TEXT NOT NULL DEFAULT '',
       institution_id TEXT NOT NULL DEFAULT '',
       institution_name TEXT NOT NULL DEFAULT '',
       created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
     );
     CREATE TABLE IF NOT EXISTS work_applications (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       company TEXT NOT NULL DEFAULT '',
       role TEXT NOT NULL DEFAULT '',
       status TEXT NOT NULL DEFAULT 'Saved',
       applied_date TEXT NOT NULL DEFAULT '',
       deadline_date TEXT NOT NULL DEFAULT '',
       portal_url TEXT NOT NULL DEFAULT '',
       notes TEXT NOT NULL DEFAULT '',
       process_json TEXT NOT NULL DEFAULT '[]',
       created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
       updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
     );
     CREATE TABLE IF NOT EXISTS work_status_history (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       application_id INTEGER NOT NULL,
       status TEXT NOT NULL,
       changed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
       note TEXT NOT NULL DEFAULT '',
       FOREIGN KEY (application_id) REFERENCES work_applications(id) ON DELETE CASCADE
     );
     CREATE TABLE IF NOT EXISTS work_internships (
       source_key TEXT PRIMARY KEY,
       company TEXT NOT NULL DEFAULT '',
       role TEXT NOT NULL DEFAULT '',
       location TEXT NOT NULL DEFAULT '',
       application_url TEXT NOT NULL DEFAULT '',
       age TEXT NOT NULL DEFAULT '',
       source_order INTEGER NOT NULL DEFAULT 0,
       decision TEXT NOT NULL DEFAULT 'pending',
       application_id INTEGER,
       first_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
       last_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
       archived_at TEXT NOT NULL DEFAULT '',
       FOREIGN KEY (application_id) REFERENCES work_applications(id) ON DELETE SET NULL
     );
     CREATE TABLE IF NOT EXISTS work_resume_templates (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       name TEXT NOT NULL DEFAULT 'Primary resume',
       latex TEXT NOT NULL DEFAULT '',
       is_default INTEGER NOT NULL DEFAULT 1,
       created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
       updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
     );
     CREATE UNIQUE INDEX IF NOT EXISTS work_resume_templates_singleton
       ON work_resume_templates ((1));
     CREATE TABLE IF NOT EXISTS work_resume_versions (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       application_id INTEGER NOT NULL,
       template_id INTEGER,
       label TEXT NOT NULL DEFAULT '',
       latex TEXT NOT NULL DEFAULT '',
       tex_path TEXT NOT NULL DEFAULT '',
       pdf_path TEXT NOT NULL DEFAULT '',
       tailoring_status TEXT NOT NULL DEFAULT 'pending',
       tailoring_summary TEXT NOT NULL DEFAULT '',
       keywords_json TEXT NOT NULL DEFAULT '[]',
       created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
       FOREIGN KEY (application_id) REFERENCES work_applications(id) ON DELETE CASCADE,
       FOREIGN KEY (template_id) REFERENCES work_resume_templates(id) ON DELETE SET NULL
     );
     CREATE TABLE IF NOT EXISTS work_application_runs (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       application_id INTEGER NOT NULL,
       source_key TEXT NOT NULL DEFAULT '',
       status TEXT NOT NULL DEFAULT 'draft',
       current_step TEXT NOT NULL DEFAULT 'Prepared',
       job_description TEXT NOT NULL DEFAULT '',
       resume_version_id INTEGER,
       browser_url TEXT NOT NULL DEFAULT '',
       review_reason TEXT NOT NULL DEFAULT '',
       event_log_json TEXT NOT NULL DEFAULT '[]',
       cli_status TEXT NOT NULL DEFAULT '',
       cli_output TEXT NOT NULL DEFAULT '',
       cli_model TEXT NOT NULL DEFAULT 'gpt-5.5',
       cli_started_at TEXT NOT NULL DEFAULT '',
       cli_completed_at TEXT NOT NULL DEFAULT '',
       started_at TEXT NOT NULL DEFAULT '',
       completed_at TEXT NOT NULL DEFAULT '',
       created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
       updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
       FOREIGN KEY (application_id) REFERENCES work_applications(id) ON DELETE CASCADE,
       FOREIGN KEY (resume_version_id) REFERENCES work_resume_versions(id) ON DELETE SET NULL
     );
     CREATE TABLE IF NOT EXISTS work_autopilot_batches (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       status TEXT NOT NULL DEFAULT 'paused',
       target_count INTEGER NOT NULL DEFAULT 1000,
       last_error TEXT NOT NULL DEFAULT '',
       cooldown_until TEXT NOT NULL DEFAULT '',
       started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
       completed_at TEXT NOT NULL DEFAULT '',
       updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
     );
     CREATE TABLE IF NOT EXISTS work_ats_accounts (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       host TEXT NOT NULL UNIQUE,
       email TEXT NOT NULL DEFAULT '',
       keychain_service TEXT NOT NULL DEFAULT '',
       created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
       last_used_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
     );
     CREATE TABLE IF NOT EXISTS work_application_answers (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       run_id INTEGER NOT NULL,
       question TEXT NOT NULL DEFAULT '',
       answer TEXT NOT NULL DEFAULT '',
       source TEXT NOT NULL DEFAULT 'profile',
       confidence TEXT NOT NULL DEFAULT 'confirmed',
       needs_review INTEGER NOT NULL DEFAULT 0,
       created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
       FOREIGN KEY (run_id) REFERENCES work_application_runs(id) ON DELETE CASCADE
     );
     CREATE TABLE IF NOT EXISTS work_agent_answer_memory (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       question_key TEXT NOT NULL UNIQUE,
       question TEXT NOT NULL DEFAULT '',
       answer TEXT NOT NULL DEFAULT '',
       use_count INTEGER NOT NULL DEFAULT 0,
       created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
       updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
     );
     UPDATE spending
     SET category = 'Alcohol'
     WHERE category = 'Alchohol';`
  ]);
  try {
    execFileSync("sqlite3", [dbPath, "ALTER TABLE spending ADD COLUMN date TEXT NOT NULL DEFAULT '';"], {
      stdio: "ignore"
    });
  } catch {
    // Column already exists.
  }
  try {
    execFileSync("sqlite3", [dbPath, "UPDATE spending SET category = 'Set Category' WHERE category = 'Alcohol' AND title = '' AND amount = 0 AND date = '';"]);
  } catch {
    // Existing user data can stay as-is if a legacy shape blocks the cleanup.
  }
  try {
    execFileSync("sqlite3", [dbPath, "ALTER TABLE plaid_items ADD COLUMN cursor TEXT NOT NULL DEFAULT '';"], {
      stdio: "ignore"
    });
  } catch {
    // Column already exists.
  }
  try {
    execFileSync("sqlite3", [dbPath, "ALTER TABLE plaid_transactions ADD COLUMN skipped_at TEXT NOT NULL DEFAULT '';"], {
      stdio: "ignore"
    });
  } catch {
    // Column already exists.
  }
  try {
    execFileSync("sqlite3", [dbPath, "ALTER TABLE budget_builder_blocks ADD COLUMN due_date TEXT NOT NULL DEFAULT '';"], {
      stdio: "ignore"
    });
  } catch {
    // Column already exists.
  }
  try {
    execFileSync("sqlite3", [dbPath, "ALTER TABLE budget_builder_blocks ADD COLUMN repeat_rule TEXT NOT NULL DEFAULT 'once';"], {
      stdio: "ignore"
    });
  } catch {
    // Column already exists.
  }
  try {
    execFileSync("sqlite3", [dbPath, "ALTER TABLE budget_builder_blocks ADD COLUMN repeat_end_date TEXT NOT NULL DEFAULT '';"], {
      stdio: "ignore"
    });
  } catch {
    // Column already exists.
  }
  for (const statement of [
    "ALTER TABLE work_applications ADD COLUMN deadline_date TEXT NOT NULL DEFAULT '';",
    "ALTER TABLE work_applications ADD COLUMN portal_url TEXT NOT NULL DEFAULT '';",
    "ALTER TABLE work_applications ADD COLUMN notes TEXT NOT NULL DEFAULT '';",
    "ALTER TABLE work_applications ADD COLUMN updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP;",
    "ALTER TABLE work_applications ADD COLUMN resume_version_id INTEGER;",
    "ALTER TABLE work_applications ADD COLUMN automation_status TEXT NOT NULL DEFAULT '';",
    "ALTER TABLE work_applications ADD COLUMN process_json TEXT NOT NULL DEFAULT '[]';"
  ]) {
    try {
      execFileSync("sqlite3", [dbPath, statement], { stdio: "ignore" });
    } catch {
      // Column already exists.
    }
  }
  for (const statement of [
    "ALTER TABLE work_application_runs ADD COLUMN cli_status TEXT NOT NULL DEFAULT '';",
    "ALTER TABLE work_application_runs ADD COLUMN cli_output TEXT NOT NULL DEFAULT '';",
    "ALTER TABLE work_application_runs ADD COLUMN cli_model TEXT NOT NULL DEFAULT 'gpt-5.5';",
    "ALTER TABLE work_application_runs ADD COLUMN cli_started_at TEXT NOT NULL DEFAULT '';",
    "ALTER TABLE work_application_runs ADD COLUMN cli_completed_at TEXT NOT NULL DEFAULT '';",
    "ALTER TABLE work_application_runs ADD COLUMN submit_approved INTEGER NOT NULL DEFAULT 0;",
    "ALTER TABLE work_application_runs ADD COLUMN autopilot_batch_id INTEGER;",
    "ALTER TABLE work_application_runs ADD COLUMN autopilot_retry_count INTEGER NOT NULL DEFAULT 0;",
    "ALTER TABLE work_application_answers ADD COLUMN resolved_at TEXT NOT NULL DEFAULT '';"
  ]) {
    try {
      execFileSync("sqlite3", [dbPath, statement], { stdio: "ignore" });
    } catch {
      // Column already exists.
    }
  }
}

function runSql(sql, options = {}) {
  return execFileSync("sqlite3", ["-cmd", ".timeout 5000", ...(options.json ? ["-json"] : []), dbPath], {
    encoding: "utf8",
    input: sql
  });
}

function normalizeDateColumn(table, column) {
  const output = runSql(
    `SELECT id, ${column} AS value
     FROM ${table}
     WHERE ${column} != '';`,
    { json: true }
  ).trim();
  const rows = output ? JSON.parse(output) : [];

  for (const row of rows) {
    const normalized = normalizeDate(row.value);
    if (normalized !== row.value) {
      runSql(`UPDATE ${table} SET ${column} = ${sqlString(normalized)} WHERE id = ${Number(row.id)};`);
    }
  }
}

function normalizeExistingDates() {
  normalizeDateColumn("spending", "date");
  normalizeDateColumn("income", "date");
  normalizeDateColumn("budgets", "start_date");
  normalizeDateColumn("budgets", "end_date");
  normalizeDateColumn("budget_builder_buckets", "start_date");
  normalizeDateColumn("budget_builder_buckets", "end_date");
  normalizeDateColumn("budget_builder_blocks", "due_date");
  normalizeDateColumn("budget_builder_blocks", "repeat_end_date");
  normalizeDateColumn("loans", "issued_date");
  normalizeDateColumn("plaid_transactions", "date");
  normalizeDateColumn("work_applications", "applied_date");
  normalizeDateColumn("work_applications", "deadline_date");

  const graduationDate = getPortalMeta("graduation_date");
  if (graduationDate) {
    setPortalMeta("graduation_date", normalizeDate(graduationDate));
  }
}

function sqlString(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function decodeHtml(value) {
  const named = { amp: "&", apos: "'", gt: ">", lt: "<", quot: '"', nbsp: " " };
  return String(value || "")
    .replace(/<br\s*\/?\s*>/gi, " · ")
    .replace(/<[^>]*>/g, "")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity) => {
      if (entity[0] === "#") {
        const radix = entity[1]?.toLowerCase() === "x" ? 16 : 10;
        const digits = radix === 16 ? entity.slice(2) : entity.slice(1);
        const codePoint = Number.parseInt(digits, radix);
        return Number.isFinite(codePoint) ? String.fromCodePoint(codePoint) : match;
      }
      return named[entity.toLowerCase()] ?? match;
    })
    .replace(/\s+/g, " ")
    .trim();
}

function firstHref(value) {
  const match = String(value || "").match(/<a\s+[^>]*href=["']([^"']+)["']/i);
  return match ? decodeHtml(match[1]) : "";
}

function parseInternshipReadme(markdown) {
  const rows = [];
  let previousCompany = "";
  const tableRows = String(markdown || "").match(/<tr>[\s\S]*?<\/tr>/gi) || [];

  for (const tableRow of tableRows) {
    const cells = [...tableRow.matchAll(/<td>([\s\S]*?)<\/td>/gi)].map((match) => match[1]);
    if (cells.length !== 5) {
      continue;
    }
    let company = decodeHtml(cells[0]).replace(/^[🔥🛂🇺🇸🎓\s]+/u, "").trim();
    if (company === "↳") {
      company = previousCompany;
    } else if (company) {
      previousCompany = company;
    }
    const role = decodeHtml(cells[1]);
    const location = decodeHtml(cells[2]);
    const applicationUrl = firstHref(cells[3]);
    const age = decodeHtml(cells[4]);
    if (!company || !role || !applicationUrl || !/^https?:\/\//i.test(applicationUrl)) {
      continue;
    }
    const sourceKey = createHash("sha256")
      .update(`${company}\n${role}\n${location}\n${applicationUrl}`)
      .digest("hex")
      .slice(0, 32);
    rows.push({ sourceKey, company, role, location, applicationUrl, age, sourceOrder: rows.length });
  }
  return rows;
}

function listWorkInternships() {
  const output = runSql(
    `SELECT source_key AS sourceKey,
            company,
            role,
            location,
            application_url AS applicationUrl,
            age,
            source_order AS sourceOrder,
            decision,
            application_id AS applicationId,
            first_seen_at AS firstSeenAt,
            last_seen_at AS lastSeenAt
     FROM work_internships
     WHERE archived_at = '' AND decision IN ('pending', 'will_apply')
     ORDER BY source_order ASC, first_seen_at DESC;`,
    { json: true }
  ).trim();
  return output ? JSON.parse(output) : [];
}

function internshipCounts() {
  const output = runSql(
    `SELECT
       SUM(CASE WHEN archived_at = '' AND decision IN ('pending', 'will_apply') THEN 1 ELSE 0 END) AS queued,
       SUM(CASE WHEN archived_at = '' AND decision = 'pending' THEN 1 ELSE 0 END) AS pending,
       SUM(CASE WHEN decision = 'will_apply' THEN 1 ELSE 0 END) AS willApply,
       SUM(CASE WHEN decision = 'applied' THEN 1 ELSE 0 END) AS applied,
       SUM(CASE WHEN decision = 'didnt_apply' THEN 1 ELSE 0 END) AS archived
     FROM work_internships;`,
    { json: true }
  ).trim();
  const row = output ? JSON.parse(output)[0] : {};
  return Object.fromEntries(Object.entries(row || {}).map(([key, value]) => [key, Number(value || 0)]));
}

const defaultWorkAgentProfile = {
  email: "Arman.Rolano@UConn.edu",
  phone: "",
  address: "",
  preferredName: "",
  addressStreet1: "",
  addressStreet2: "",
  addressCity: "",
  addressState: "",
  addressZip: "",
  addressCountry: "United States",
  school: "",
  major: "",
  gpa: "",
  linkedin: "",
  github: "",
  portfolio: "",
  citizenship: "United States citizen",
  workAuthorization: "Authorized to work in the United States without restriction",
  sponsorship: "No",
  graduationDate: "",
  preferredLocations: ["Connecticut", "New York", "New Jersey"],
  locationRule: "Prefer Connecticut, New York, or New Jersey first. Other locations are also acceptable.",
  shortAnswerStyle: "Brief, direct, natural, and specific. Never invent a personal fact.",
  finalSubmitRequiresApproval: true,
  useChromePasswordManager: true,
  certificationAuthorized: false,
  declineVoluntaryDemographics: true
};

function parseStoredJson(value, fallback) {
  try {
    const parsed = JSON.parse(value || "");
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function readWorkAgentProfile() {
  const saved = parseStoredJson(getPortalMeta("work_agent_profile"), {});
  return {
    ...defaultWorkAgentProfile,
    ...saved,
    preferredLocations: Array.isArray(saved.preferredLocations)
      ? saved.preferredLocations.map((value) => String(value).trim()).filter(Boolean).slice(0, 20)
      : defaultWorkAgentProfile.preferredLocations,
    finalSubmitRequiresApproval: saved.finalSubmitRequiresApproval !== false
  };
}

function updateWorkAgentProfile(body = {}) {
  const current = readWorkAgentProfile();
  const textFields = [
    "email", "phone", "address", "preferredName", "addressStreet1", "addressStreet2", "addressCity", "addressState", "addressZip", "addressCountry",
    "school", "major", "gpa", "linkedin", "github", "portfolio", "citizenship", "workAuthorization",
    "sponsorship", "graduationDate", "locationRule", "shortAnswerStyle"
  ];
  const next = { ...current };
  for (const field of textFields) {
    if (Object.hasOwn(body, field)) {
      next[field] = String(body[field] || "").trim().slice(0, field === "shortAnswerStyle" || field === "locationRule" ? 1200 : 300);
    }
  }
  if (Array.isArray(body.preferredLocations)) {
    next.preferredLocations = body.preferredLocations.map((value) => String(value).trim()).filter(Boolean).slice(0, 20);
  }
  next.useChromePasswordManager = body.useChromePasswordManager !== false;
  if (Object.hasOwn(body, 'certificationAuthorized')) next.certificationAuthorized = body.certificationAuthorized === true;
  if (Object.hasOwn(body, 'declineVoluntaryDemographics')) next.declineVoluntaryDemographics = body.declineVoluntaryDemographics !== false;
  if (Object.hasOwn(body, 'finalSubmitRequiresApproval')) next.finalSubmitRequiresApproval = body.finalSubmitRequiresApproval !== false;
  setPortalMeta("work_agent_profile", JSON.stringify(next));
  return next;
}

function autopilotReadiness() {
  const profile = readWorkAgentProfile();
  const required = {
    email: profile.email,
    phone: profile.phone,
    streetAddress: profile.addressStreet1,
    city: profile.addressCity,
    state: profile.addressState,
    zipCode: profile.addressZip,
    country: profile.addressCountry,
    school: profile.school,
    major: profile.major,
    graduationDate: profile.graduationDate,
    workAuthorization: profile.workAuthorization,
    sponsorship: profile.sponsorship
  };
  const missing = Object.entries(required).filter(([, value]) => !String(value || '').trim()).map(([key]) => key);
  const template = listResumeTemplates().find((item) => item.isDefault) || listResumeTemplates()[0];
  if (!template?.latex) missing.push('canonicalResume');
  const resumeEmail = template?.latex?.match(/mailto:([^}\s]+)/i)?.[1] || '';
  if (resumeEmail && resumeEmail.toLowerCase() !== String(profile.email).toLowerCase()) missing.push('matchingResumeEmail');
  if (profile.finalSubmitRequiresApproval) missing.push('automaticSubmissionAuthorization');
  if (!profile.certificationAuthorized) missing.push('accuracyCertificationAuthorization');
  if (!codexCliInfo().available) missing.push('codexCli');
  if (!compilerPath()) missing.push('pdfCompiler');
  return { ready: missing.length === 0, missing: [...new Set(missing)] };
}

function listAtsAccounts() {
  const output = runSql(`SELECT id,host,email,keychain_service AS keychainService,created_at AS createdAt,last_used_at AS lastUsedAt
    FROM work_ats_accounts ORDER BY last_used_at DESC,host ASC LIMIT 500;`, { json: true }).trim();
  return output ? JSON.parse(output) : [];
}

function autopilotSnapshot() {
  const output = runSql(`SELECT id, status, target_count AS targetCount, last_error AS lastError,
      cooldown_until AS cooldownUntil, started_at AS startedAt, completed_at AS completedAt,
      updated_at AS updatedAt FROM work_autopilot_batches ORDER BY id DESC LIMIT 1;`, { json: true }).trim();
  const batch = output ? JSON.parse(output)[0] : null;
  const readiness = autopilotReadiness();
  if (!batch) return { status: 'off', targetCount: 1000, wakeLockActive: false, ...readiness, stats: { started: 0, submitted: 0, blocked: 0, active: 0, unknown: 0, remainingEligible: 0 } };
  const statsOutput = runSql(`SELECT COUNT(*) AS started,
      SUM(CASE WHEN status='submitted' THEN 1 ELSE 0 END) AS submitted,
      SUM(CASE WHEN status IN ('blocked','failed','review','awaiting_submission') THEN 1 ELSE 0 END) AS blocked,
      SUM(CASE WHEN status IN ('discovering','tailoring','ready','running','submitting') THEN 1 ELSE 0 END) AS active,
      SUM(CASE WHEN status='submission_unknown' THEN 1 ELSE 0 END) AS unknown
      FROM work_application_runs WHERE autopilot_batch_id=${Number(batch.id)};`, { json: true }).trim();
  const raw = statsOutput ? JSON.parse(statsOutput)[0] : {};
  const stats = Object.fromEntries(Object.entries(raw || {}).map(([key, value]) => [key, Number(value || 0)]));
  stats.remainingEligible = Number(runSql(`SELECT COUNT(*) FROM work_internships i
    WHERE i.archived_at='' AND i.decision IN ('pending','will_apply')
      AND NOT EXISTS (SELECT 1 FROM work_application_runs r WHERE r.source_key=i.source_key);`).trim());
  return { ...batch, wakeLockActive: autopilotWakeProcess?.exitCode === null, ...readiness, stats };
}

function pauseAutopilot(reason = 'Paused by user.') {
  runSql(`UPDATE work_autopilot_batches SET status='paused', last_error=${sqlString(String(reason).slice(0, 1000))},
    updated_at=CURRENT_TIMESTAMP WHERE status IN ('active','cooldown');`);
  stopAutopilotWakeLock();
  return autopilotSnapshot();
}

function deferAutopilotForRun(runId, reason) {
  if (!/usage limit|rate limit|too many requests|temporar(?:y|ily) unavailable|service unavailable/i.test(String(reason))) return;
  const row = JSON.parse(runSql(`SELECT autopilot_batch_id AS batchId FROM work_application_runs WHERE id=${Number(runId)};`, { json: true }) || '[]')[0];
  if (!row?.batchId) return;
  const mentioned = String(reason).match(/try again at ([^.\n]+)/i)?.[1];
  const parsed = mentioned ? Date.parse(mentioned) : NaN;
  const until = new Date(Number.isFinite(parsed) && parsed > Date.now() ? parsed + 60_000 : Date.now() + 30 * 60_000).toISOString();
  runSql(`UPDATE work_autopilot_batches SET status='cooldown', cooldown_until=${sqlString(until)},
    last_error=${sqlString(String(reason).slice(0, 1000))}, updated_at=CURRENT_TIMESTAMP WHERE id=${Number(row.batchId)} AND status IN ('active','cooldown');`);
}

function listResumeTemplates() {
  const output = runSql(
    `SELECT id, name, latex, is_default AS isDefault, created_at AS createdAt, updated_at AS updatedAt
     FROM work_resume_templates
     ORDER BY is_default DESC, updated_at DESC, id DESC;`,
    { json: true }
  ).trim();
  return output ? JSON.parse(output).map((row) => ({ ...row, isDefault: Boolean(row.isDefault) })) : [];
}

function saveResumeTemplate(body = {}) {
  const existingId = Number(runSql("SELECT id FROM work_resume_templates ORDER BY is_default DESC, id ASC LIMIT 1;").trim() || 0);
  const id = existingId || Number(body.id || 0);
  const name = String(body.name || "Canonical Resume").trim().slice(0, 120) || "Canonical Resume";
  const latex = String(body.latex || "");
  if (!latex.trim()) {
    throw new Error("Paste the LaTeX source for your resume first.");
  }
  if (latex.length > 500_000) {
    throw new Error("The LaTeX template is too large.");
  }
  if (id) {
    runSql(
      `UPDATE work_resume_templates
       SET name = ${sqlString(name)}, latex = ${sqlString(latex)}, is_default = 1, updated_at = CURRENT_TIMESTAMP
       WHERE id = ${id};`
    );
    return id;
  }
  runSql(
    `INSERT INTO work_resume_templates (name, latex, is_default)
     VALUES (${sqlString(name)}, ${sqlString(latex)}, 1);`
  );
  return Number(runSql("SELECT id FROM work_resume_templates ORDER BY id DESC LIMIT 1;").trim());
}

// Questions are matched across employers, so the key ignores wording noise that
// application forms add around the same underlying fact.
function answerMemoryKey(question) {
  return String(question || "")
    .toLowerCase()
    .replace(/\(required\)|\*|required/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .slice(0, 300);
}

function listAnswerMemory() {
  const output = runSql(
    `SELECT id, question_key AS questionKey, question, answer, use_count AS useCount,
            updated_at AS updatedAt
     FROM work_agent_answer_memory
     WHERE answer <> ''
     ORDER BY use_count DESC, updated_at DESC
     LIMIT 400;`,
    { json: true }
  ).trim();
  return output ? JSON.parse(output) : [];
}

function saveAnswerMemory(question, answer) {
  const key = answerMemoryKey(question);
  const value = String(answer || "").trim().slice(0, 5000);
  if (!key || !value) return false;
  runSql(
    `INSERT INTO work_agent_answer_memory (question_key, question, answer)
     VALUES (${sqlString(key)}, ${sqlString(String(question).slice(0, 2000))}, ${sqlString(value)})
     ON CONFLICT(question_key) DO UPDATE SET
       question = excluded.question,
       answer = excluded.answer,
       updated_at = CURRENT_TIMESTAMP;`
  );
  return true;
}

function recordAnswerMemoryUse(questions) {
  const keys = [...new Set((Array.isArray(questions) ? questions : []).map(answerMemoryKey).filter(Boolean))];
  if (!keys.length) return;
  runSql(
    `UPDATE work_agent_answer_memory SET use_count = use_count + 1, updated_at = CURRENT_TIMESTAMP
     WHERE question_key IN (${keys.map((key) => sqlString(key)).join(", ")});`
  );
}

function openRunQuestions(runId = 0) {
  const filter = Number(runId) > 0 ? `AND run_id = ${Number(runId)}` : "";
  const output = runSql(
    `SELECT MIN(id) AS id, run_id AS runId, question, MAX(source) AS source
     FROM work_application_answers
     WHERE needs_review = 1 AND resolved_at = '' AND question <> ''
       ${filter}
     GROUP BY run_id, question
     ORDER BY run_id DESC, id ASC
     LIMIT 200;`,
    { json: true }
  ).trim();
  return output ? JSON.parse(output) : [];
}

function listApplicationRuns() {
  const output = runSql(
    `SELECT r.id, r.application_id AS applicationId, r.source_key AS sourceKey, r.status,
            r.current_step AS currentStep, r.resume_version_id AS resumeVersionId,
            r.browser_url AS browserUrl, r.review_reason AS reviewReason, r.event_log_json AS eventLogJson,
            r.cli_status AS cliStatus, r.cli_output AS cliOutput, r.cli_model AS cliModel,
            r.cli_started_at AS cliStartedAt, r.cli_completed_at AS cliCompletedAt,
            r.submit_approved AS submitApproved, r.autopilot_batch_id AS autopilotBatchId,
            r.autopilot_retry_count AS autopilotRetryCount,
            r.created_at AS createdAt, r.updated_at AS updatedAt,
            a.company, a.role,
            v.label AS resumeLabel, v.pdf_path <> '' AS hasPdf, v.tailoring_status AS tailoringStatus,
            v.tailoring_summary AS tailoringSummary
     FROM work_application_runs r
     JOIN work_applications a ON a.id = r.application_id
     LEFT JOIN work_resume_versions v ON v.id = r.resume_version_id
     ORDER BY r.updated_at DESC, r.id DESC
     LIMIT 100;`,
    { json: true }
  ).trim();
  const runs = output ? JSON.parse(output) : [];
  const questions = openRunQuestions();
  return runs.map(({ eventLogJson, ...run }) => ({
    ...run,
    submitApproved: Boolean(run.submitApproved),
    autopilotBatchId: Number(run.autopilotBatchId || 0),
    hasPreview: existsSync(workRunPreviewPath(run.id)),
    events: parseStoredJson(eventLogJson, []).slice(-40),
    openQuestions: questions.filter((item) => item.runId === run.id).map((item) => item.question)
  }));
}

function codexCliPath() {
  const candidates = [
    process.env.LIFEPANE_CODEX_PATH,
    "/Applications/ChatGPT.app/Contents/Resources/codex",
    "/opt/homebrew/bin/codex",
    "/usr/local/bin/codex"
  ].filter(Boolean);
  return candidates.find((candidate) => existsSync(candidate)) || "";
}

function codexCliInfo() {
  const path = codexCliPath();
  if (!path) return { available: false, model: codexModel, message: "Codex CLI was not found." };
  try {
    const version = execFileSync(path, ["--version"], { encoding: "utf8", timeout: 5000 }).trim();
    return { available: true, model: codexModel, version, path };
  } catch (error) {
    return { available: false, model: codexModel, message: String(error.message || error).slice(0, 300) };
  }
}

function appendCliOutput(runId, chunk) {
  const output = runSql(
    `SELECT cli_output AS cliOutput FROM work_application_runs WHERE id = ${Number(runId)} LIMIT 1;`,
    { json: true }
  ).trim();
  const current = output ? JSON.parse(output)[0]?.cliOutput || "" : "";
  const next = `${current}${String(chunk || "")}`.slice(-200_000);
  runSql(`UPDATE work_application_runs SET cli_output = ${sqlString(next)}, updated_at = CURRENT_TIMESTAMP WHERE id = ${Number(runId)};`);
}

// A bare exit status tells the user nothing. Codex reports the real cause -- usage
// limits, auth, model errors -- as JSONL events, so surface that in the run card.
function codexFailureReason(runId, fallback) {
  const output = runSql(
    `SELECT cli_output AS cliOutput FROM work_application_runs WHERE id = ${Number(runId)} LIMIT 1;`,
    { json: true }
  ).trim();
  const lines = String(output ? JSON.parse(output)[0]?.cliOutput || "" : "").split("\n");
  for (const line of lines.reverse()) {
    if (!line.startsWith("{")) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    const message = event?.message || event?.error?.message;
    if (message) return String(message);
  }
  return fallback;
}

async function completeCodexTailoring(runId, resultPath) {
  const result = JSON.parse(readFileSync(resultPath, "utf8"));
  if (!result.latex || !result.latex.includes("\\document")) {
    throw new Error("Codex did not return valid-looking LaTeX.");
  }
  const output = runSql(
    `SELECT r.application_id AS applicationId, v.template_id AS templateId, v.label
     FROM work_application_runs r
     JOIN work_resume_versions v ON v.id = r.resume_version_id
     WHERE r.id = ${Number(runId)} LIMIT 1;`,
    { json: true }
  ).trim();
  const run = output ? JSON.parse(output)[0] : null;
  if (!run) throw new Error("Application run no longer exists.");
  const keywords = Array.isArray(result.keywords) ? result.keywords.map(String).slice(0, 24) : [];
  const summary = String(result.summary || "Tailored with Codex CLI.").slice(0, 2000);
  runSql(
    `INSERT INTO work_resume_versions
       (application_id, template_id, label, latex, tailoring_status, tailoring_summary, keywords_json)
     VALUES (${run.applicationId}, ${Number(run.templateId || 0) || "NULL"}, ${sqlString(run.label)},
       ${sqlString(result.latex)}, 'tailored', ${sqlString(summary)}, ${sqlString(JSON.stringify(keywords))});`
  );
  const versionId = Number(runSql("SELECT id FROM work_resume_versions ORDER BY id DESC LIMIT 1;").trim());
  const texPath = writeResumeArtifact(run.applicationId, versionId, result.latex);
  runSql(`UPDATE work_resume_versions SET tex_path = ${sqlString(texPath)} WHERE id = ${versionId};
    UPDATE work_application_runs SET resume_version_id = ${versionId} WHERE id = ${Number(runId)};`);
  const pdfPath = await compilePdf(texPath);
  runSql(
    `UPDATE work_resume_versions SET tex_path = ${sqlString(texPath)}, pdf_path = ${sqlString(pdfPath)} WHERE id = ${versionId};
     UPDATE work_application_runs SET resume_version_id = ${versionId}, status = 'ready',
       current_step = 'Resume tailored; browser agent continuing', cli_status = 'browser_running',
       review_reason = ${sqlString(pdfPath
         ? "Tailored PDF compiled. The browser agent may continue; final submission still requires confirmation."
         : "Tailoring completed, but the resume PDF could not be compiled.")}, updated_at = CURRENT_TIMESTAMP
     WHERE id = ${Number(runId)};
     UPDATE work_applications SET resume_version_id = ${versionId}, automation_status = 'ready', updated_at = CURRENT_TIMESTAMP
     WHERE id = ${run.applicationId};`
  );
  appendRunEventLog(runId, [{ type: "codex_tailoring_complete", detail: summary }]);
  ensureBrowserAgent(runId);
}

// A run that reaches 'ready' should never sit idle. The discovery flow already has a
// runner polling for it, so only start one when nothing is driving the run.
function ensureBrowserAgent(runId) {
  runId = Number(runId);
  if (activeBrowserRuns.has(runId)) return { started: false, reason: "already_running" };
  try {
    return startBrowserAgent(runId);
  } catch (error) {
    appendCliOutput(runId, `\nBrowser agent could not start: ${String(error.message || error)}\n`);
    return { started: false, reason: "error" };
  }
}

function startCodexTailoring(runId) {
  runId = Number(runId);
  if (activeCodexRuns.has(runId)) return { started: false, reason: "already_running" };
  const state = runSql(`SELECT status FROM work_application_runs WHERE id = ${runId};`).trim();
  if (['submitted','submitting','submission_unknown'].includes(state)) throw new Error('This application cannot be retried automatically.');
  const cli = codexCliInfo();
  if (!cli.available) throw new Error(cli.message || "Codex CLI is unavailable.");
  const output = runSql(
    `SELECT r.job_description AS jobDescription, a.company, a.role, v.latex
     FROM work_application_runs r
     JOIN work_applications a ON a.id = r.application_id
     JOIN work_resume_versions v ON v.id = r.resume_version_id
     WHERE r.id = ${runId} LIMIT 1;`,
    { json: true }
  ).trim();
  const run = output ? JSON.parse(output)[0] : null;
  if (!run) throw new Error("Application run not found.");
  if (!String(run.jobDescription || "").trim()) throw new Error("Paste a job description before starting Codex tailoring.");
  const taskDir = join(codexRunsDir, `run-${runId}`);
  mkdirSync(taskDir, { recursive: true });
  writeFileSync(join(taskDir, "canonical-resume.tex"), run.latex, { encoding: "utf8", mode: 0o600 });
  writeFileSync(join(taskDir, "job-description.txt"), run.jobDescription, { encoding: "utf8", mode: 0o600 });
  const schemaPath = join(taskDir, "result-schema.json");
  const resultPath = join(taskDir, "result.json");
  writeFileSync(schemaPath, JSON.stringify({
    type: "object",
    additionalProperties: false,
    properties: {
      latex: { type: "string" },
      summary: { type: "string" },
      keywords: { type: "array", items: { type: "string" }, maxItems: 24 }
    },
    required: ["latex", "summary", "keywords"]
  }), { encoding: "utf8", mode: 0o600 });
  const prompt = `Tailor canonical-resume.tex for the ${run.role} internship at ${run.company}, using job-description.txt. Preserve valid LaTeX and every factual claim. Never invent skills, metrics, dates, employers, projects, education, or experience. Reorder and concisely reword only existing facts to emphasize genuine matches. Return the complete LaTeX plus a brief summary and keywords in the required JSON schema.`;
  runSql(
    `UPDATE work_application_runs SET status = 'tailoring', current_step = 'Codex CLI tailoring resume',
       cli_status = 'running',
       cli_model = ${sqlString(codexModel)}, cli_started_at = CURRENT_TIMESTAMP, cli_completed_at = '',
       review_reason = 'Codex is tailoring the resume from confirmed facts.', updated_at = CURRENT_TIMESTAMP
     WHERE id = ${runId};`
  );
  // Appending keeps the discovery log that the browser agent already streamed.
  appendCliOutput(runId, `$ codex exec -m ${codexModel} --json [resume tailoring]\n`);
  const child = spawn(cli.path, [
    "exec", "-m", codexModel, "-c", 'model_reasoning_effort="low"', "--json", "--ephemeral",
    "--skip-git-repo-check", "-s", "read-only", "-C", taskDir,
    "--output-schema", schemaPath, "-o", resultPath, prompt
  ], { cwd: taskDir, env: { ...process.env, NO_COLOR: "1" }, stdio: ["ignore", "pipe", "pipe"], timeout: 240000 });
  activeCodexRuns.set(runId, child);
  child.stdout.on("data", (chunk) => appendCliOutput(runId, chunk));
  child.stderr.on("data", (chunk) => appendCliOutput(runId, chunk));
  child.on("error", (error) => appendCliOutput(runId, `\nCodex CLI error: ${error.message}\n`));
  child.on("close", async (code) => {
    try {
      if (code !== 0) throw new Error(`Codex CLI exited with status ${code}.`);
      await completeCodexTailoring(runId, resultPath);
    } catch (error) {
      const reason = codexFailureReason(runId, String(error.message || error));
      appendCliOutput(runId, `\nTailoring failed: ${reason}\n`);
      runSql(
        `UPDATE work_application_runs SET status = 'blocked', current_step = 'Codex tailoring needs attention',
           cli_status = 'failed', cli_completed_at = CURRENT_TIMESTAMP,
           review_reason = ${sqlString(reason.slice(0, 2000))}, updated_at = CURRENT_TIMESTAMP
         WHERE id = ${runId};`
      );
      deferAutopilotForRun(runId, reason);
    } finally { activeCodexRuns.delete(runId); }
  });
  return { started: true, model: codexModel };
}

function startBrowserAgent(runId) {
  runId = Number(runId);
  if (activeBrowserRuns.has(runId)) return { started: false, reason: "already_running" };
  if (activeBrowserRuns.size) return { started: false, reason: 'queued' };
  const scriptPath = join(root, "scripts", "application-runner.mjs");
  if (!existsSync(scriptPath)) throw new Error("The browser agent script is missing.");
  runSql(`UPDATE work_application_runs SET cli_status = 'running', updated_at = CURRENT_TIMESTAMP WHERE id = ${runId};`);
  appendCliOutput(runId, "$ browser-agent --discover --apply\n");
  const child = spawn(process.execPath, [scriptPath, "--run"], {
    cwd: root,
    env: {
      ...process.env,
      LIFEPANE_URL: `http://127.0.0.1:${port}`,
      LIFEPANE_RUN_ID: String(runId),
      LIFEPANE_WORKER_TOKEN: workerToken,
      LIFEPANE_CHROME_PROFILE: join(dataDir, "application-browser-v2"),
      NO_COLOR: "1"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  activeBrowserRuns.set(runId, child);
  child.stdout.on("data", (chunk) => appendCliOutput(runId, chunk));
  child.stderr.on("data", (chunk) => appendCliOutput(runId, chunk));
  child.on("close", (code) => {
    activeBrowserRuns.delete(runId);
    if (code && code !== 0) {
      const record = JSON.parse(runSql(`SELECT cli_output FROM work_application_runs WHERE id=${runId};`, { json: true }) || '[]')[0];
      const lines = String(record?.cli_output || '').split('\n').map(line => line.replace(/\x1b\[[0-9;]*m/g, '').trim()).filter(Boolean);
      const reason = [...lines].reverse().find(line => /^(?:locator|elementHandle)\.click:|(?:timeout|error|captcha|verification|required|missing|blocked)/i.test(line))
        || [...lines].reverse().find(line => !line.startsWith('$ ') && !/^[- ]*(?:waiting|retrying|done scrolling|attempting click)/i.test(line))
        || `Browser worker exited with status ${code}.`;
      appendCliOutput(runId, `\nBrowser agent exited with status ${code}.\n`);
      runSql(`UPDATE work_application_runs SET status = CASE WHEN status = 'submitting' THEN 'submission_unknown' ELSE 'blocked' END,
        cli_status = 'failed', current_step = 'Browser worker needs attention', review_reason = ${sqlString(reason.slice(0, 2000))}, updated_at = CURRENT_TIMESTAMP
        WHERE id = ${runId} AND status IN ('discovering','ready','running','submitting');`);
    }
  });
  return { started: true };
}

function nextReadyApplicationRun(requestedRunId = 0) {
  const requestedFilter = Number(requestedRunId) > 0 ? `AND r.id = ${Number(requestedRunId)}` : "";
  const output = runSql(
    `SELECT r.id, r.application_id AS applicationId, r.source_key AS sourceKey, r.status,
            r.job_description AS jobDescription, r.browser_url AS browserUrl,
            r.resume_version_id AS resumeVersionId, r.submit_approved AS submitApproved,
            r.autopilot_batch_id AS autopilotBatchId,
            r.started_at AS startedAt, a.company, a.role,
            a.portal_url AS portalUrl, v.tex_path AS resumeTexPath, v.pdf_path AS resumePdfPath,
            v.tailoring_summary AS tailoringSummary
     FROM work_application_runs r
     JOIN work_applications a ON a.id = r.application_id
     JOIN work_resume_versions v ON v.id = r.resume_version_id
     WHERE r.status IN ('discovering', 'ready', 'running', 'tailoring')
       ${requestedFilter}
     ORDER BY CASE r.status WHEN 'discovering' THEN 0 WHEN 'ready' THEN 1 ELSE 2 END, r.updated_at ASC, r.id ASC
     LIMIT 1;`,
    { json: true }
  ).trim();
  const run = output ? JSON.parse(output)[0] : null;
  if (!run) return null;
  const lifeProfile = readProfile();
  const canonical = listResumeTemplates()[0]?.latex || '';
  const email = canonical.match(/mailto:([^}\s]+)/i)?.[1];
  if (email && email.toLowerCase() !== readWorkAgentProfile().email.toLowerCase()) throw new Error('Confirm your applicant email: the profile and canonical resume disagree.');
  return {
    ...run,
    submitApproved: Boolean(run.submitApproved),
    autopilotBatchId: Number(run.autopilotBatchId || 0),
    profile: { ...readWorkAgentProfile(), name: lifeProfile.name || "" },
    answerMemory: [...listAnswerMemory().filter(item => reusableQuestion(item.question)),
      ...JSON.parse(runSql(`SELECT question, answer FROM work_application_answers WHERE run_id = ${run.id} AND needs_review = 0 AND source = 'user';`, { json: true }) || '[]')]
      .map(({ question, answer }) => ({ question, answer })),
    transcriptPath: existsSync(workTranscriptPath) ? workTranscriptPath : '',
    resumeTexUrl: `/api/work/resume-versions/${run.resumeVersionId}/tex`,
    constraints: {
      navigation: "Prefer DOM and accessibility inspection, keyboard navigation, and direct form control updates. Use screenshots only when semantic inspection is insufficient.",
      unknownFacts: "Use the confirmed U.S. citizenship, work authorization, no-sponsorship, and location preferences from the profile. Pause and record any other unknown personal, demographic, legal, salary, availability, or relocation fact.",
      accountPasswords: "Use Chrome password manager suggestions. Never copy or store the generated password in Lifepane.",
      finalSubmission: run.submitApproved
        ? "The user approved this specific submission. Complete the final Submit action once, then report the run as submitted."
        : "Complete confirmed eligibility questions, but stop at the final external Submit, signature, or certification action for explicit user approval."
    }
  };
}

function appendRunEventLog(runId, events) {
  const output = runSql(
    `SELECT event_log_json AS eventLogJson FROM work_application_runs WHERE id = ${Number(runId)} LIMIT 1;`,
    { json: true }
  ).trim();
  const row = output ? JSON.parse(output)[0] : null;
  if (!row) return false;
  const current = parseStoredJson(row.eventLogJson, []);
  const incoming = Array.isArray(events) ? events : [];
  const merged = [...(Array.isArray(current) ? current : []), ...incoming.map((event) => ({
    at: String(event.at || new Date().toISOString()).slice(0, 40),
    type: String(event.type || "note").slice(0, 80),
    detail: String(event.detail || "").slice(0, 2000)
  }))].slice(-500);
  runSql(`UPDATE work_application_runs SET event_log_json = ${sqlString(JSON.stringify(merged))} WHERE id = ${Number(runId)};`);
  return true;
}

// A submitted run is the one place automation writes into the human-facing tracker,
// so the application, its status history, and the internship queue all move together.
function markApplicationRunSubmitted(runId) {
  const output = runSql(
    `SELECT application_id AS applicationId, source_key AS sourceKey
     FROM work_application_runs WHERE id = ${Number(runId)} LIMIT 1;`,
    { json: true }
  ).trim();
  const run = output ? JSON.parse(output)[0] : null;
  if (!run) return false;
  const today = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    month: "numeric",
    day: "numeric",
    year: "numeric"
  }).format(new Date());
  runSql(
    `UPDATE work_applications
     SET status = 'Applied',
         applied_date = CASE WHEN applied_date = '' THEN ${sqlString(today)} ELSE applied_date END,
         automation_status = 'submitted', updated_at = CURRENT_TIMESTAMP
     WHERE id = ${Number(run.applicationId)};`
  );
  insertWorkStatusHistory(Number(run.applicationId), "Applied", "Submitted by the application agent");
  if (run.sourceKey) {
    runSql(
      `UPDATE work_internships
       SET decision = 'applied', application_id = ${Number(run.applicationId)}, archived_at = CURRENT_TIMESTAMP
       WHERE source_key = ${sqlString(run.sourceKey)};`
    );
  }
  return true;
}

function internshipBySourceKey(sourceKey) {
  const output = runSql(
    `SELECT source_key AS sourceKey, company, role, location, application_url AS applicationUrl,
            application_id AS applicationId
     FROM work_internships
     WHERE source_key = ${sqlString(sourceKey)} LIMIT 1;`,
    { json: true }
  ).trim();
  return output ? JSON.parse(output)[0] : null;
}

function ensureApplicationForInternship(internship) {
  let applicationId = Number(internship.applicationId || 0);
  if (applicationId) {
    return applicationId;
  }
  runSql(
    `INSERT INTO work_applications (company, role, status, portal_url, notes, automation_status)
     VALUES (${sqlString(internship.company)}, ${sqlString(internship.role)}, 'Saved',
       ${sqlString(internship.applicationUrl)},
       ${sqlString(`Prepared from internship queue · ${internship.location}`)}, 'preparing');`
  );
  applicationId = Number(runSql("SELECT id FROM work_applications ORDER BY id DESC LIMIT 1;").trim());
  insertWorkStatusHistory(applicationId, "Saved", "Prepared by application agent");
  runSql(
    `UPDATE work_internships
     SET application_id = ${applicationId}, decision = 'will_apply'
     WHERE source_key = ${sqlString(internship.sourceKey)};`
  );
  return applicationId;
}

function resumeArtifactName(applicationId, versionId, extension) {
  return `application-${Number(applicationId)}-resume-v${Number(versionId)}.${extension}`;
}

function writeResumeArtifact(applicationId, versionId, latex) {
  mkdirSync(workArtifactsDir, { recursive: true });
  const filename = resumeArtifactName(applicationId, versionId, "tex");
  const path = join(workArtifactsDir, filename);
  writeFileSync(path, latex, { encoding: "utf8", mode: 0o600 });
  return path;
}

function keywordHints(jobDescription) {
  const stop = new Set(["about", "after", "also", "and", "are", "but", "for", "from", "have", "into", "our", "that", "the", "their", "this", "with", "will", "you", "your", "years", "work", "team", "intern", "internship"]);
  const counts = new Map();
  for (const word of String(jobDescription || "").toLowerCase().match(/[a-z][a-z0-9+#.-]{2,}/g) || []) {
    if (!stop.has(word)) counts.set(word, (counts.get(word) || 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 16).map(([word]) => word);
}

async function prepareInternshipApplication(sourceKey, body = {}) {
  const internship = internshipBySourceKey(sourceKey);
  if (!internship) throw new Error("Internship not found.");
  const duplicate = runSql(`SELECT id FROM work_application_runs WHERE source_key = ${sqlString(sourceKey)}
    AND status NOT IN ('failed','cancelled') ORDER BY id DESC LIMIT 1;`).trim();
  if (duplicate) throw new Error(`Application run ${duplicate} already exists. Resume that run to avoid a duplicate application.`);
  const templates = listResumeTemplates();
  const template = templates.find((item) => item.id === Number(body.templateId)) || templates.find((item) => item.isDefault);
  if (!template) throw new Error("Add your LaTeX resume template in Agent setup first.");
  const applicant = readWorkAgentProfile();
  const resumeEmail = template.latex.match(/mailto:([^}\s]+)/i)?.[1];
  if (!applicant.email || (resumeEmail && applicant.email.toLowerCase() !== resumeEmail.toLowerCase())) {
    throw new Error('Confirm your email in Agent Setup: the profile and canonical resume must agree before starting an application.');
  }
  const applicationId = ensureApplicationForInternship(internship);
  const jobDescription = String(body.jobDescription || "").trim().slice(0, 120_000);
  const autoDiscover = body.autoDiscover === true;
  const tailoringStatus = jobDescription ? "tailoring" : autoDiscover ? "discovering" : "needs_review";
  const tailoringSummary = jobDescription
    ? `Baseline snapshot created. Codex CLI ${codexModel} is starting a fact-preserving tailored version.`
    : autoDiscover
      ? "Browser agent is opening the listing and extracting the job description."
      : "Baseline resume snapshot created. Add a job description to tailor it with Codex CLI.";
  const keywords = keywordHints(jobDescription);
  const latex = template.latex;
  const label = `${internship.company} — ${internship.role}`.slice(0, 220);
  runSql(
    `INSERT INTO work_resume_versions
       (application_id, template_id, label, latex, tailoring_status, tailoring_summary, keywords_json)
     VALUES (${applicationId}, ${template.id}, ${sqlString(label)}, ${sqlString(latex)},
       ${sqlString(tailoringStatus)}, ${sqlString(tailoringSummary)}, ${sqlString(JSON.stringify(keywords))});`
  );
  const versionId = Number(runSql("SELECT id FROM work_resume_versions ORDER BY id DESC LIMIT 1;").trim());
  const texPath = writeResumeArtifact(applicationId, versionId, latex);
  runSql(`UPDATE work_resume_versions SET tex_path = ${sqlString(texPath)} WHERE id = ${versionId};`);
  const reviewReason = jobDescription
    ? "Codex CLI is tailoring the resume."
    : autoDiscover
      ? "Opening the employer site and extracting the job description."
      : "Resume needs a job description before tailoring can start.";
  const initialStatus = jobDescription ? "tailoring" : autoDiscover ? "discovering" : "review";
  const initialStep = jobDescription ? "Starting Codex CLI" : autoDiscover ? "Opening employer website" : "Resume prepared";
  runSql(
    `INSERT INTO work_application_runs
       (application_id, source_key, status, current_step, job_description, resume_version_id, browser_url, review_reason, event_log_json, autopilot_batch_id)
     VALUES (${applicationId}, ${sqlString(sourceKey)}, ${sqlString(initialStatus)},
       ${sqlString(initialStep)}, ${sqlString(jobDescription)},
       ${versionId}, ${sqlString(internship.applicationUrl)}, ${sqlString(reviewReason)},
       ${sqlString(JSON.stringify([{ at: new Date().toISOString(), type: "resume_created", detail: tailoringSummary }]))},
       ${Number(body.autopilotBatchId || 0) || 'NULL'});`
  );
  const runId = Number(runSql("SELECT id FROM work_application_runs ORDER BY id DESC LIMIT 1;").trim());
  if (!readWorkAgentProfile().finalSubmitRequiresApproval) {
    runSql(`UPDATE work_application_runs SET submit_approved = 1 WHERE id = ${runId};`);
    appendRunEventLog(runId, [{ type: 'automatic_submission_authorized', detail: 'Automatic submission enabled when this application was started.' }]);
  }
  runSql(
    `UPDATE work_applications
     SET resume_version_id = ${versionId}, automation_status = ${sqlString(initialStatus)}, updated_at = CURRENT_TIMESTAMP
     WHERE id = ${applicationId};`
  );
  if (jobDescription) startCodexTailoring(runId);
  else if (autoDiscover && process.env.LIFEPANE_AGENT_PAUSED !== '1') startBrowserAgent(runId);
  return { runId, applicationId, versionId, tailoringStatus, cli: codexCliInfo() };
}

let autopilotTickBusy = false;
async function startAutopilot(body = {}) {
  const current = autopilotSnapshot();
  if (['active', 'cooldown'].includes(current.status)) throw new Error('Internship autopilot is already running.');
  const readiness = autopilotReadiness();
  if (!readiness.ready) throw new Error(`Complete autopilot setup first: ${readiness.missing.join(', ')}.`);
  const targetCount = Math.max(1, Math.min(1000, Number(body.targetCount) || 1000));
  if (process.env.LIFEPANE_AUTOPILOT_SKIP_REFRESH !== '1') {
    try { await refreshWorkInternships({ force: true }); } catch { /* The saved queue remains usable offline. */ }
  }
  if (current.status === 'paused' && current.id) {
    const resumedTarget = Math.max(targetCount, Number(current.stats?.submitted || 0));
    runSql(`UPDATE work_autopilot_batches SET status='active',target_count=${resumedTarget},last_error='',cooldown_until='',
      completed_at='',updated_at=CURRENT_TIMESTAMP WHERE id=${Number(current.id)};`);
    startAutopilotWakeLock();
    return autopilotSnapshot();
  }
  const eligible = Number(runSql(`SELECT COUNT(*) FROM work_internships i WHERE i.archived_at='' AND i.decision IN ('pending','will_apply')
    AND NOT EXISTS (SELECT 1 FROM work_application_runs r WHERE r.source_key=i.source_key);`).trim());
  if (!eligible) throw new Error('No untouched internships are available. Refresh the internship finder first.');
  runSql(`UPDATE work_autopilot_batches SET status='paused', last_error='Superseded by a newer batch', updated_at=CURRENT_TIMESTAMP WHERE status IN ('active','cooldown');
    INSERT INTO work_autopilot_batches(status,target_count,last_error,cooldown_until) VALUES ('active',${targetCount},'','');`);
  startAutopilotWakeLock();
  return autopilotSnapshot();
}

async function runAutopilotTick(force = false) {
  if (autopilotTickBusy || (!force && process.env.LIFEPANE_AGENT_PAUSED === '1')) return;
  const batchOutput = runSql(`SELECT id,status,target_count AS targetCount,cooldown_until AS cooldownUntil
    FROM work_autopilot_batches WHERE status IN ('active','cooldown') ORDER BY id DESC LIMIT 1;`, { json: true }).trim();
  const batch = batchOutput ? JSON.parse(batchOutput)[0] : null;
  if (!batch) {
    stopAutopilotWakeLock();
    return;
  }
  startAutopilotWakeLock();
  autopilotTickBusy = true;
  try {
    if (batch.status === 'cooldown') {
      if (Date.parse(batch.cooldownUntil || '') > Date.now()) return;
      runSql(`UPDATE work_autopilot_batches SET status='active',cooldown_until='',updated_at=CURRENT_TIMESTAMP WHERE id=${Number(batch.id)};`);
    }
    if (activeBrowserRuns.size || activeCodexRuns.size) return;
    const inFlight = Number(runSql(`SELECT COUNT(*) FROM work_application_runs WHERE status IN ('discovering','tailoring','ready','running','submitting');`).trim());
    if (inFlight) return;
    const transient = JSON.parse(runSql(`SELECT r.id,v.tailoring_status AS tailoringStatus FROM work_application_runs r
      LEFT JOIN work_resume_versions v ON v.id=r.resume_version_id
      WHERE r.autopilot_batch_id=${Number(batch.id)} AND r.status='blocked' AND r.cli_status='failed'
        AND r.autopilot_retry_count < 2
        AND (lower(r.review_reason) LIKE '%usage limit%' OR lower(r.review_reason) LIKE '%rate limit%'
          OR lower(r.review_reason) LIKE '%timeout%' OR lower(r.review_reason) LIKE '%timed out%'
          OR lower(r.review_reason) LIKE '%temporar%' OR lower(r.review_reason) LIKE '%econn%')
      ORDER BY r.id LIMIT 1;`, { json: true }) || '[]')[0];
    if (transient) {
      const nextStatus = transient.tailoringStatus === 'tailored' ? 'ready' : 'tailoring';
      runSql(`UPDATE work_application_runs SET status=${sqlString(nextStatus)},autopilot_retry_count=autopilot_retry_count+1,
        current_step='Autopilot retrying transient failure',updated_at=CURRENT_TIMESTAMP WHERE id=${Number(transient.id)};`);
      if (nextStatus === 'ready') ensureBrowserAgent(transient.id); else startCodexTailoring(transient.id);
      return;
    }
    const submitted = Number(runSql(`SELECT COUNT(*) FROM work_application_runs WHERE autopilot_batch_id=${Number(batch.id)} AND status='submitted';`).trim());
    if (submitted >= Number(batch.targetCount)) {
      runSql(`UPDATE work_autopilot_batches SET status='completed',completed_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=${Number(batch.id)};`);
      stopAutopilotWakeLock();
      return;
    }
    const preferredLocations = readWorkAgentProfile().preferredLocations || [];
    const preferredLocationOrder = preferredLocations.length
      ? `CASE WHEN ${preferredLocations.map(location => `lower(i.location) LIKE ${sqlString(`%${String(location).toLowerCase()}%`)}`).join(' OR ')} THEN 0 ELSE 1 END,`
      : '';
    const sourceKey = runSql(`SELECT i.source_key FROM work_internships i
      WHERE i.archived_at='' AND i.decision IN ('pending','will_apply')
        AND NOT EXISTS (SELECT 1 FROM work_application_runs r WHERE r.source_key=i.source_key)
      ORDER BY CASE i.decision WHEN 'will_apply' THEN 0 ELSE 1 END, ${preferredLocationOrder}
        i.source_order ASC,i.first_seen_at DESC LIMIT 1;`).trim();
    if (!sourceKey) {
      runSql(`UPDATE work_autopilot_batches SET status='completed',completed_at=CURRENT_TIMESTAMP,
        last_error=${sqlString(`Queue exhausted after ${submitted} confirmed submission${submitted === 1 ? '' : 's'}; the goal was ${Number(batch.targetCount)}.`)},updated_at=CURRENT_TIMESTAMP WHERE id=${Number(batch.id)};`);
      stopAutopilotWakeLock();
      return;
    }
    await prepareInternshipApplication(sourceKey, { autoDiscover: true, autopilotBatchId: batch.id });
  } catch (error) {
    runSql(`UPDATE work_autopilot_batches SET last_error=${sqlString(String(error.message || error).slice(0, 1000))},updated_at=CURRENT_TIMESTAMP WHERE id=${Number(batch.id)};`);
  } finally {
    autopilotTickBusy = false;
  }
}

async function refreshWorkInternships({ force = false } = {}) {
  const now = Date.now();
  if (!force && now - internshipLastRefreshAttempt < internshipRefreshCooldownMs) {
    return { cached: true };
  }
  if (internshipRefreshPromise) {
    return internshipRefreshPromise;
  }
  internshipLastRefreshAttempt = now;
  internshipRefreshPromise = (async () => {
    const etag = getPortalMeta("work_internships_etag");
    const headers = {
      accept: "text/plain",
      "user-agent": "Lifepane/0.1 internship-checker"
    };
    if (etag && !force) {
      headers["if-none-match"] = etag;
    }
    const upstream = await fetch(internshipSourceUrl, {
      headers,
      signal: AbortSignal.timeout(10_000)
    });
    if (upstream.status === 304) {
      const previousCheck = getPortalMeta("work_internships_checked_at");
      if (previousCheck) {
        runSql(
          `UPDATE work_internships
           SET archived_at = CURRENT_TIMESTAMP
           WHERE archived_at = ''
             AND decision IN ('pending', 'will_apply')
             AND datetime(last_seen_at) < datetime(${sqlString(previousCheck)});`
        );
      }
      setPortalMeta("work_internships_checked_at", new Date().toISOString());
      return { unchanged: true };
    }
    if (!upstream.ok) {
      throw new Error(`Internship source returned ${upstream.status}.`);
    }
    const markdown = await upstream.text();
    const rows = parseInternshipReadme(markdown);
    if (!rows.length) {
      throw new Error("Internship source did not contain readable listings.");
    }
    const statements = rows.map((row) => `
      INSERT INTO work_internships
        (source_key, company, role, location, application_url, age, source_order)
      VALUES (
        ${sqlString(row.sourceKey)}, ${sqlString(row.company)}, ${sqlString(row.role)},
        ${sqlString(row.location)}, ${sqlString(row.applicationUrl)}, ${sqlString(row.age)},
        ${Number(row.sourceOrder)}
      )
      ON CONFLICT(source_key) DO UPDATE SET
        company = excluded.company,
        role = excluded.role,
        location = excluded.location,
        application_url = excluded.application_url,
        age = excluded.age,
        source_order = excluded.source_order,
        archived_at = CASE
          WHEN work_internships.decision IN ('pending', 'will_apply') THEN ''
          ELSE work_internships.archived_at
        END,
        last_seen_at = CURRENT_TIMESTAMP;`).join("\n");
    runSql(
      `BEGIN IMMEDIATE;
       UPDATE work_internships
       SET archived_at = CURRENT_TIMESTAMP
       WHERE archived_at = '' AND decision IN ('pending', 'will_apply');
       ${statements}
       COMMIT;`
    );
    if (upstream.headers.get("etag")) {
      setPortalMeta("work_internships_etag", upstream.headers.get("etag"));
    }
    setPortalMeta("work_internships_checked_at", new Date().toISOString());
    return { imported: rows.length };
  })().finally(() => {
    internshipRefreshPromise = null;
  });
  return internshipRefreshPromise;
}

function normalizeDate(value, defaultYear = "2026") {
  const text = String(value || "").trim();
  const monthNames = {
    jan: 1,
    january: 1,
    feb: 2,
    february: 2,
    mar: 3,
    march: 3,
    apr: 4,
    april: 4,
    may: 5,
    jun: 6,
    june: 6,
    jul: 7,
    july: 7,
    aug: 8,
    august: 8,
    sep: 9,
    sept: 9,
    september: 9,
    oct: 10,
    october: 10,
    nov: 11,
    november: 11,
    dec: 12,
    december: 12
  };
  let match = text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (match) {
    return `${Number(match[2])}/${Number(match[3])}/${match[1]}`;
  }

  match = text.match(/^(\d{4})[-/](\d{1,2})$/);
  if (match) {
    return `${Number(match[2])}/1/${match[1]}`;
  }

  match = text.match(/^0?(\d{1,2})\/0?(\d{1,2})\/(\d{4})$/);
  if (match) {
    return `${Number(match[1])}/${Number(match[2])}/${match[3]}`;
  }

  match = text.match(/^0?(\d{1,2})\/0?(\d{1,2})$/);
  if (match) {
    return `${Number(match[1])}/${Number(match[2])}/${defaultYear}`;
  }

  match = text.match(/^([a-z]+)\s+0?(\d{1,2})(?:,?\s+(\d{4}))?$/i);
  if (match && monthNames[match[1].toLowerCase()]) {
    return `${monthNames[match[1].toLowerCase()]}/${Number(match[2])}/${match[3] || defaultYear}`;
  }

  return text;
}

function sendJson(response, statusCode, payload) {
  response.writeHead(statusCode, { "content-type": mimeTypes[".json"] });
  response.end(JSON.stringify(payload));
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    let body = "";

    request.on("data", (chunk) => {
      body += chunk;
      if (body.length > 1_000_000) {
        request.destroy();
      }
    });
    request.on("end", () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (error) {
        reject(error);
      }
    });
    request.on("error", reject);
  });
}

function readBinary(request, limit = 20 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let length = 0;
    request.on('data', (chunk) => {
      length += chunk.length;
      if (length > limit) { reject(new Error('The uploaded file is too large.')); request.destroy(); return; }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks)));
    request.on('error', reject);
  });
}

function listLedger(table) {
  const output = runSql(
    `SELECT id, category, title, amount, date
     FROM ${table}
     ORDER BY id DESC;`,
    { json: true }
  ).trim();

  return output ? JSON.parse(output) : [];
}

function listBudgets() {
  const budgetsOutput = runSql(
    `SELECT id, start_date AS startDate, end_date AS endDate, required_income AS requiredIncome
     FROM budgets
     ORDER BY id DESC;`,
    { json: true }
  ).trim();
  const categoriesOutput = runSql(
    `SELECT budget_id AS budgetId, category, amount
     FROM budget_categories
     ORDER BY id ASC;`,
    { json: true }
  ).trim();
  const budgets = budgetsOutput ? JSON.parse(budgetsOutput) : [];
  const categories = categoriesOutput ? JSON.parse(categoriesOutput) : [];

  return budgets.map((budget) => ({
    ...budget,
    categories: categories.filter((category) => category.budgetId === budget.id)
  }));
}

function listBudgetBuilder() {
  const bucketsOutput = runSql(
    `SELECT id, name, start_date AS startDate, end_date AS endDate
     FROM budget_builder_buckets
     ORDER BY
       CASE
         WHEN start_date LIKE '%/%/%' THEN date(
           substr(start_date, length(start_date) - 3, 4) || '-' ||
           printf('%02d', CAST(substr(start_date, 1, instr(start_date, '/') - 1) AS INTEGER)) || '-' ||
           printf(
             '%02d',
             CAST(
               substr(
                 substr(start_date, instr(start_date, '/') + 1),
                 1,
                 instr(substr(start_date, instr(start_date, '/') + 1), '/') - 1
               ) AS INTEGER
             )
           )
         )
         ELSE NULL
       END ASC,
       id ASC;`,
    { json: true }
  ).trim();
  const blocksOutput = runSql(
    `SELECT id,
            bucket_id AS bucketId,
            type,
            name,
            amount,
            category,
            due_date AS dueDate,
            repeat_rule AS repeatRule,
            repeat_end_date AS repeatEndDate,
            notes
     FROM budget_builder_blocks
     ORDER BY id ASC;`,
    { json: true }
  ).trim();
  const buckets = bucketsOutput ? JSON.parse(bucketsOutput) : [];
  const blocks = blocksOutput ? JSON.parse(blocksOutput) : [];

  return {
    startingCash: getPortalMeta("budget_builder_starting_cash"),
    buckets: buckets.map((bucket) => ({
      ...bucket,
      blocks: blocks.filter((block) => block.bucketId === bucket.id)
    }))
  };
}

function listCustomCategories() {
  const output = runSql(
    `SELECT ledger, name
     FROM custom_categories
     ORDER BY name COLLATE NOCASE ASC;`,
    { json: true }
  ).trim();
  const rows = output ? JSON.parse(output) : [];

  return Object.fromEntries(
    Object.keys(ledgers).map((ledger) => [
      ledger,
      rows.filter((row) => row.ledger === ledger).map((row) => row.name)
    ])
  );
}

function mergedCategories() {
  const customCategories = listCustomCategories();

  return Object.fromEntries(
    Object.entries(defaultCategories).map(([ledger, categories]) => [
      ledger,
      [...categories, ...(customCategories[ledger] || [])]
    ])
  );
}

function createCustomCategory(body) {
  const ledger = body.ledger === "income" ? "income" : "spending";
  const name = String(body.name || "").trim().replace(/\s+/g, " ");

  if (!name) {
    return { error: "Category name is required." };
  }

  const existingCategories = mergedCategories()[ledger].map((category) => category.toLowerCase());
  if (existingCategories.includes(name.toLowerCase())) {
    return { ledger, name, categories: mergedCategories(), duplicate: true };
  }

  runSql(
    `INSERT OR IGNORE INTO custom_categories (ledger, name)
     VALUES (${sqlString(ledger)}, ${sqlString(name)});`
  );

  return { ledger, name, categories: mergedCategories() };
}

function getPortalMeta(key) {
  const output = runSql(
    `SELECT value
     FROM portal_meta
     WHERE key = ${sqlString(key)}
     LIMIT 1;`,
    { json: true }
  ).trim();

  return output ? JSON.parse(output)[0].value : "";
}

function setPortalMeta(key, value) {
  runSql(
    `INSERT INTO portal_meta (key, value)
     VALUES (${sqlString(key)}, ${sqlString(value)})
     ON CONFLICT(key) DO UPDATE SET value = excluded.value;`
  );
}

const socialNetworks = ["linkedin", "tiktok", "twitter", "reddit", "instagram", "snapchat", "facebook"];

function safeProfileUrl(value) {
  const text = String(value || "").trim().slice(0, 500);
  if (!text) return "";
  try {
    const url = new URL(text);
    return ["http:", "https:"].includes(url.protocol) ? url.toString() : "";
  } catch {
    return "";
  }
}

function cleanProfileList(value) {
  return (Array.isArray(value) ? value : [])
    .map((item) => String(item || "").trim().replace(/\s+/g, " ").slice(0, 160))
    .filter(Boolean)
    .slice(0, 12);
}

function defaultProfile() {
  return {
    name: "",
    occupations: [],
    degrees: [],
    socials: Object.fromEntries(socialNetworks.map((network) => [network, { username: "", url: "" }])),
    preferences: { defaultPage: "finance", reducedMotion: false },
    hasPhoto: existsSync(profilePhotoPath),
    updatedAt: ""
  };
}

function readProfile() {
  const fallback = defaultProfile();
  try {
    const saved = JSON.parse(getPortalMeta("life_profile") || "{}");
    return {
      ...fallback,
      name: String(saved.name || "").trim().slice(0, 120),
      occupations: cleanProfileList(saved.occupations),
      degrees: cleanProfileList(saved.degrees),
      socials: Object.fromEntries(socialNetworks.map((network) => [network, {
        username: String(saved.socials?.[network]?.username || "").trim().slice(0, 100),
        url: safeProfileUrl(saved.socials?.[network]?.url)
      }])),
      preferences: {
        defaultPage: ["finance", "budget", "debt", "assets", "work", "class", "classes"].includes(saved.preferences?.defaultPage)
          ? saved.preferences.defaultPage
          : "finance",
        reducedMotion: Boolean(saved.preferences?.reducedMotion)
      },
      hasPhoto: existsSync(profilePhotoPath),
      updatedAt: String(saved.updatedAt || "")
    };
  } catch {
    return fallback;
  }
}

function updateProfile(body) {
  const current = readProfile();
  const next = {
    name: String(body.name ?? current.name).trim().replace(/\s+/g, " ").slice(0, 120),
    occupations: Object.hasOwn(body, "occupations") ? cleanProfileList(body.occupations) : current.occupations,
    degrees: Object.hasOwn(body, "degrees") ? cleanProfileList(body.degrees) : current.degrees,
    socials: Object.fromEntries(socialNetworks.map((network) => [network, {
      username: String(body.socials?.[network]?.username ?? current.socials[network].username).trim().slice(0, 100),
      url: safeProfileUrl(body.socials?.[network]?.url ?? current.socials[network].url)
    }])),
    preferences: {
      defaultPage: ["finance", "budget", "debt", "assets", "work", "class", "classes"].includes(body.preferences?.defaultPage)
        ? body.preferences.defaultPage
        : current.preferences.defaultPage,
      reducedMotion: Object.hasOwn(body.preferences || {}, "reducedMotion")
        ? Boolean(body.preferences.reducedMotion)
        : current.preferences.reducedMotion
    },
    updatedAt: new Date().toISOString()
  };
  setPortalMeta("life_profile", JSON.stringify(next));
  return readProfile();
}

function localCalendarDate(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function readPlaidAccountCache() {
  const payloadText = getPortalMeta("plaid_account_cache");
  if (!payloadText) {
    return null;
  }
  try {
    const payload = JSON.parse(payloadText);
    if (!Array.isArray(payload.accounts) || !Array.isArray(payload.connections)) {
      return null;
    }
    return {
      payload,
      refreshedOn: getPortalMeta("plaid_account_cache_date"),
      refreshedAt: getPortalMeta("plaid_account_cache_time"),
      stale: getPortalMeta("plaid_account_cache_stale") === "true"
    };
  } catch {
    return null;
  }
}

function writePlaidAccountCache(payload, { stale = false } = {}) {
  const now = new Date();
  setPortalMeta("plaid_account_cache", JSON.stringify(payload));
  setPortalMeta("plaid_account_cache_date", localCalendarDate(now));
  setPortalMeta("plaid_account_cache_time", now.toISOString());
  setPortalMeta("plaid_account_cache_stale", String(stale));
}

function cachedPlaidAccountResponse(cache, stale = cache.stale) {
  return {
    ...cache.payload,
    cached: true,
    stale,
    refreshedOn: cache.refreshedOn,
    refreshedAt: cache.refreshedAt
  };
}

function readPlaidInvestmentCache() {
  const payloadText = getPortalMeta("plaid_investment_cache");
  if (!payloadText) return null;
  try {
    const payload = JSON.parse(payloadText);
    if (!Array.isArray(payload.accounts) || !Array.isArray(payload.holdings) || !Array.isArray(payload.securities)) {
      return null;
    }
    return {
      payload,
      refreshedOn: getPortalMeta("plaid_investment_cache_date"),
      refreshedAt: getPortalMeta("plaid_investment_cache_time"),
      stale: getPortalMeta("plaid_investment_cache_stale") === "true"
    };
  } catch {
    return null;
  }
}

function writePlaidInvestmentCache(payload, { stale = false } = {}) {
  const now = new Date();
  setPortalMeta("plaid_investment_cache", JSON.stringify(payload));
  setPortalMeta("plaid_investment_cache_date", localCalendarDate(now));
  setPortalMeta("plaid_investment_cache_time", now.toISOString());
  setPortalMeta("plaid_investment_cache_stale", String(stale));
}

function cachedPlaidInvestmentResponse(cache, stale = cache.stale) {
  return {
    ...cache.payload,
    cached: true,
    stale,
    refreshedOn: cache.refreshedOn,
    refreshedAt: cache.refreshedAt
  };
}

function listLoans() {
  const output = runSql(
    `SELECT id,
            name,
            issued_date AS issuedDate,
            subsidy_type AS subsidyType,
            interest_rate AS interestRate,
            principal
     FROM loans
     ORDER BY
       CASE
         WHEN issued_date LIKE '%/%/%' THEN date(
           substr(issued_date, length(issued_date) - 3, 4) || '-' ||
           printf('%02d', CAST(substr(issued_date, 1, instr(issued_date, '/') - 1) AS INTEGER)) || '-' ||
           printf(
             '%02d',
             CAST(
               substr(
                 substr(issued_date, instr(issued_date, '/') + 1),
                 1,
                 instr(substr(issued_date, instr(issued_date, '/') + 1), '/') - 1
               ) AS INTEGER
             )
           )
         )
         ELSE NULL
       END DESC,
       id DESC;`,
    { json: true }
  ).trim();

  return output ? JSON.parse(output) : [];
}

function workStatus(value) {
  return workStatuses.includes(value) ? value : "Saved";
}

function defaultWorkProcess(status) {
  const normalizedStatus = workStatus(status);
  if (normalizedStatus === "Saved") return ["Saved"];
  if (normalizedStatus === "Applied") return ["Applied"];
  if (normalizedStatus === "Screen") return ["Applied", "Screen"];
  if (normalizedStatus === "Interview") return ["Applied", "Screen", "Interview"];
  if (normalizedStatus === "Offer") return ["Applied", "Screen", "Interview", "Offer"];
  return ["Applied", normalizedStatus];
}

function normalizeWorkProcess(value, status = "Saved") {
  let stages = value;
  if (typeof stages === "string") {
    try {
      stages = JSON.parse(stages);
    } catch {
      stages = [];
    }
  }
  if (!Array.isArray(stages)) stages = [];
  const normalized = stages
    .map((stage) => String(stage || "").trim().replace(/\s+/g, " ").slice(0, 80))
    .filter(Boolean)
    .slice(0, 20);
  return normalized.length ? normalized : defaultWorkProcess(status);
}

function listWorkApplications() {
  const applicationsOutput = runSql(
    `SELECT a.id,
            a.company,
            a.role,
            a.status,
            a.applied_date AS appliedDate,
            a.deadline_date AS deadlineDate,
            a.portal_url AS portalUrl,
            a.notes,
            a.process_json AS processJson,
            a.resume_version_id AS resumeVersionId,
            a.automation_status AS automationStatus,
            a.created_at AS createdAt,
            a.updated_at AS updatedAt,
            v.label AS resumeLabel,
            v.tailoring_status AS resumeStatus,
            v.tailoring_summary AS resumeSummary
     FROM work_applications a
     LEFT JOIN work_resume_versions v ON v.id = a.resume_version_id
     ORDER BY
       CASE WHEN a.applied_date = '' THEN 0 ELSE 1 END,
       CASE
         WHEN a.applied_date LIKE '%/%/%' THEN date(
           substr(a.applied_date, length(a.applied_date) - 3, 4) || '-' ||
           printf('%02d', CAST(substr(a.applied_date, 1, instr(a.applied_date, '/') - 1) AS INTEGER)) || '-' ||
           printf(
             '%02d',
             CAST(
               substr(
                 substr(a.applied_date, instr(a.applied_date, '/') + 1),
                 1,
                 instr(substr(a.applied_date, instr(a.applied_date, '/') + 1), '/') - 1
               ) AS INTEGER
             )
           )
         )
         ELSE NULL
       END DESC,
       a.updated_at DESC,
       a.id DESC;`,
    { json: true }
  ).trim();
  const historyOutput = runSql(
    `SELECT id,
            application_id AS applicationId,
            status,
            changed_at AS changedAt,
            note
     FROM work_status_history
     ORDER BY id ASC;`,
    { json: true }
  ).trim();
  const applications = applicationsOutput ? JSON.parse(applicationsOutput) : [];
  const history = historyOutput ? JSON.parse(historyOutput) : [];

  return applications.map((application) => {
    const { processJson, ...fields } = application;
    return {
      ...fields,
      process: normalizeWorkProcess(processJson, application.status),
      history: history.filter((entry) => entry.applicationId === application.id)
    };
  });
}

function insertWorkStatusHistory(applicationId, status, note = "") {
  runSql(
    `INSERT INTO work_status_history (application_id, status, note)
     VALUES (${Number(applicationId)}, ${sqlString(workStatus(status))}, ${sqlString(note)});`
  );
}

function normalizePlaidTransactionText(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function plaidTransactionFingerprint(transaction) {
  const merchant = normalizePlaidTransactionText(
    transaction.merchantName || transaction.merchant_name || transaction.name
  );
  if (!merchant) {
    return "";
  }

  const amount = Math.abs(Number(transaction.amount || 0)).toFixed(2);
  const date = normalizeDate(transaction.date || "");
  const ledger = transaction.suggestedLedger
    || transaction.suggested_ledger
    || plaidLedgerForAmount(transaction.amount);
  return [date, amount, ledger, merchant].join("|");
}

function filterPlaidReviewDuplicates(rows) {
  const handledAccountsByFingerprint = new Map();
  for (const row of rows) {
    if (!row.reviewedAt && !row.skippedAt) {
      continue;
    }
    const fingerprint = plaidTransactionFingerprint(row);
    if (!fingerprint) {
      continue;
    }
    const accounts = handledAccountsByFingerprint.get(fingerprint) || new Set();
    accounts.add(row.accountId || "");
    handledAccountsByFingerprint.set(fingerprint, accounts);
  }

  const queuedAccountsByFingerprint = new Map();
  return rows.filter((row) => {
    if (row.reviewedAt || row.skippedAt) {
      return false;
    }
    const fingerprint = plaidTransactionFingerprint(row);
    if (!fingerprint) {
      return true;
    }
    const accountId = row.accountId || "";
    const handledAccounts = handledAccountsByFingerprint.get(fingerprint) || new Set();
    if ([...handledAccounts].some((existingAccountId) => existingAccountId !== accountId)) {
      return false;
    }
    const queuedAccounts = queuedAccountsByFingerprint.get(fingerprint) || new Set();
    if ([...queuedAccounts].some((existingAccountId) => existingAccountId !== accountId)) {
      return false;
    }
    queuedAccounts.add(accountId);
    queuedAccountsByFingerprint.set(fingerprint, queuedAccounts);
    return true;
  });
}

function listPlaidTransactions() {
  const output = runSql(
    `SELECT id,
            plaid_transaction_id AS plaidTransactionId,
            account_id AS accountId,
            name,
            merchant_name AS merchantName,
            amount,
            date,
            iso_currency_code AS isoCurrencyCode,
            pending,
            suggested_ledger AS suggestedLedger,
            description,
            reviewed_at AS reviewedAt,
            skipped_at AS skippedAt
     FROM plaid_transactions
     ORDER BY id ASC;`,
    { json: true }
  ).trim();

  const rows = output ? JSON.parse(output) : [];
  return filterPlaidReviewDuplicates(rows).sort((a, b) => (
    String(a.date || "").localeCompare(String(b.date || "")) || a.id - b.id
  ));
}

function listPlaidAccountTransactions() {
  const output = runSql(
    `SELECT plaid_transaction_id AS plaidTransactionId,
            account_id AS accountId,
            name,
            merchant_name AS merchantName,
            amount,
            date,
            iso_currency_code AS isoCurrencyCode,
            pending,
            reviewed_at AS reviewedAt,
            skipped_at AS skippedAt,
            ledger_type AS ledgerType,
            ledger_id AS ledgerId
     FROM plaid_transactions
     ORDER BY date ASC, id ASC;`,
    { json: true }
  ).trim();

  return output ? JSON.parse(output) : [];
}

function listSkippedPlaidTransactions() {
  const output = runSql(
    `SELECT id,
            plaid_transaction_id AS plaidTransactionId,
            account_id AS accountId,
            name,
            merchant_name AS merchantName,
            amount,
            date,
            iso_currency_code AS isoCurrencyCode,
            pending,
            suggested_ledger AS suggestedLedger,
            description,
            skipped_at AS skippedAt
     FROM plaid_transactions
     WHERE reviewed_at = ''
       AND skipped_at != ''
     ORDER BY date ASC, id ASC;`,
    { json: true }
  ).trim();

  return output ? JSON.parse(output) : [];
}

function hasDefaultRow(table) {
  const output = runSql(
    `SELECT COUNT(*) AS count
     FROM ${table}
     WHERE category = 'Set Category'
       AND title = ''
       AND amount IN ('', '0', '0.0')
       AND date = '';`,
    { json: true }
  ).trim();

  return output ? JSON.parse(output)[0].count > 0 : false;
}

function getPlaidConfig() {
  const environment = process.env.PLAID_ENV || "sandbox";
  const host = plaidApiHosts[environment] || plaidApiHosts.sandbox;
  const clientId = process.env.PLAID_CLIENT_ID || "";
  const secret = process.env.PLAID_SECRET || "";

  return {
    configured: Boolean(clientId && secret),
    environment,
    host,
    clientId,
    secret
  };
}

function listPlaidItems() {
  const output = runSql(
    `SELECT id,
            item_id AS itemId,
            institution_id AS institutionId,
            institution_name AS institutionName
     FROM plaid_items
     ORDER BY id DESC;`,
    { json: true }
  ).trim();

  return output ? JSON.parse(output) : [];
}

function listPlaidAccessTokens() {
  const output = runSql(
    `SELECT access_token AS accessToken
     FROM plaid_items
     ORDER BY id ASC;`,
    { json: true }
  ).trim();
  const storedTokens = output ? JSON.parse(output).map((row) => row.accessToken).filter(Boolean) : [];

  if (process.env.PLAID_ACCESS_TOKEN) {
    storedTokens.push(process.env.PLAID_ACCESS_TOKEN);
  }

  return [...new Set(storedTokens)];
}

function listPlaidSyncItems() {
  const output = runSql(
    `SELECT id,
            access_token AS accessToken,
            cursor
     FROM plaid_items
     ORDER BY id ASC;`,
    { json: true }
  ).trim();

  return output ? JSON.parse(output) : [];
}

function todayIsoDate() {
  return new Date().toISOString().slice(0, 10);
}

function toLedgerDate(value) {
  return normalizeDate(value);
}

function plaidLedgerForAmount(amount) {
  return Number(amount) < 0 ? "income" : "spending";
}

async function requestPlaidTransactions(config, accessToken, offset = 0) {
  const response = await fetch(`${config.host}/transactions/get`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_id: config.clientId,
      secret: config.secret,
      access_token: accessToken,
      start_date: plaidStartDate,
      end_date: todayIsoDate(),
      options: {
        count: 500,
        offset
      }
    })
  });
  const payload = await response.json().catch(() => ({}));

  if (!response.ok) {
    const message = payload.error_message || payload.error_code || `Plaid request failed: ${response.status}`;
    throw new Error(message);
  }

  return payload;
}

async function requestPlaidTransactionSync(config, item, cursor = "") {
  const response = await fetch(`${config.host}/transactions/sync`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_id: config.clientId,
      secret: config.secret,
      access_token: item.accessToken,
      cursor: cursor || undefined,
      count: 500
    })
  });
  const payload = await response.json().catch(() => ({}));

  if (!response.ok) {
    const message = payload.error_message || payload.error_code || `Plaid sync failed: ${response.status}`;
    throw new Error(message);
  }

  return payload;
}

async function requestPlaidAccountBalances(config, accessToken) {
  const response = await fetch(`${config.host}/accounts/balance/get`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    signal: AbortSignal.timeout(4000),
    body: JSON.stringify({
      client_id: config.clientId,
      secret: config.secret,
      access_token: accessToken
    })
  });
  const payload = await response.json().catch(() => ({}));

  if (!response.ok) {
    const message = payload.error_message || payload.error_code || `Plaid balances failed: ${response.status}`;
    throw new Error(message);
  }

  return Array.isArray(payload.accounts) ? payload.accounts : [];
}

async function requestPlaidInvestmentHoldings(config, accessToken) {
  const response = await fetch(`${config.host}/investments/holdings/get`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    signal: AbortSignal.timeout(8000),
    body: JSON.stringify({
      client_id: config.clientId,
      secret: config.secret,
      access_token: accessToken
    })
  });
  const payload = await response.json().catch(() => ({}));

  if (!response.ok) {
    const error = new Error(payload.error_message || payload.error_code || `Plaid investments failed: ${response.status}`);
    error.code = payload.error_code || "";
    throw error;
  }

  return payload;
}

async function listPlaidInvestments({ force = false } = {}) {
  const cache = readPlaidInvestmentCache();
  const today = localCalendarDate();
  if (!force && cache?.refreshedOn === today) {
    return cachedPlaidInvestmentResponse(cache);
  }

  const config = getPlaidConfig();
  const connections = listPlaidSyncItems();
  if (!config.configured || !connections.length) {
    return cache
      ? cachedPlaidInvestmentResponse(cache, true)
      : { accounts: [], holdings: [], securities: [], cached: false, stale: false, refreshedOn: "", refreshedAt: "" };
  }

  const results = await Promise.all(connections.map(async (connection) => {
    try {
      return { payload: await requestPlaidInvestmentHoldings(config, connection.accessToken), failed: false };
    } catch (error) {
      const emptyItem = ["NO_INVESTMENT_ACCOUNTS", "PRODUCT_NOT_ENABLED"].includes(error.code);
      return { payload: { accounts: [], holdings: [], securities: [] }, failed: !emptyItem };
    }
  }));
  const failed = results.some((result) => result.failed);
  const accountIds = new Set();
  const securityIds = new Set();
  const payload = { accounts: [], holdings: [], securities: [] };
  for (const result of results) {
    for (const account of result.payload.accounts || []) {
      if (account.type !== "investment" || accountIds.has(account.account_id)) continue;
      accountIds.add(account.account_id);
      payload.accounts.push({
        accountId: account.account_id || "",
        name: account.name || account.official_name || "Investment account",
        officialName: account.official_name || "",
        type: account.type || "investment",
        subtype: account.subtype || "",
        balances: {
          available: account.balances?.available ?? null,
          current: account.balances?.current ?? null,
          isoCurrencyCode: account.balances?.iso_currency_code || ""
        }
      });
    }
    for (const holding of result.payload.holdings || []) {
      payload.holdings.push({
        accountId: holding.account_id || "",
        securityId: holding.security_id || "",
        quantity: holding.quantity ?? 0,
        institutionPrice: holding.institution_price ?? null,
        institutionValue: holding.institution_value ?? null,
        costBasis: holding.cost_basis ?? null,
        isoCurrencyCode: holding.iso_currency_code || ""
      });
    }
    for (const security of result.payload.securities || []) {
      if (securityIds.has(security.security_id)) continue;
      securityIds.add(security.security_id);
      payload.securities.push({
        securityId: security.security_id || "",
        name: security.name || "Security",
        tickerSymbol: security.ticker_symbol || "",
        type: security.type || "",
        closePrice: security.close_price ?? null,
        closePriceAsOf: security.close_price_as_of || "",
        isoCurrencyCode: security.iso_currency_code || ""
      });
    }
  }

  if (!failed || payload.accounts.length || payload.holdings.length) {
    writePlaidInvestmentCache(payload, { stale: failed });
    const refreshed = readPlaidInvestmentCache();
    return { ...payload, cached: false, stale: failed, refreshedOn: refreshed?.refreshedOn || today, refreshedAt: refreshed?.refreshedAt || "" };
  }
  return cache
    ? cachedPlaidInvestmentResponse(cache, true)
    : { ...payload, cached: false, stale: true, refreshedOn: "", refreshedAt: "" };
}

async function listPlaidAccounts({ force = false } = {}) {
  const cache = readPlaidAccountCache();
  const today = localCalendarDate();
  if (!force && cache?.refreshedOn === today) {
    return cachedPlaidAccountResponse(cache);
  }
  if (!force && getPortalMeta("plaid_account_attempt_date") === today) {
    return cache
      ? cachedPlaidAccountResponse(cache, true)
      : { accounts: [], connections: [], cached: true, stale: true, refreshedOn: "", refreshedAt: "" };
  }
  setPortalMeta("plaid_account_attempt_date", today);
  setPortalMeta("plaid_account_attempt_time", new Date().toISOString());

  const config = getPlaidConfig();
  const output = runSql(
    `SELECT item_id AS itemId,
            access_token AS accessToken,
            institution_id AS institutionId,
            institution_name AS institutionName
     FROM plaid_items
     ORDER BY id ASC;`,
    { json: true }
  ).trim();
  const connections = output ? JSON.parse(output) : [];
  const fallbackAccessToken = process.env.PLAID_ACCESS_TOKEN || "";

  if (fallbackAccessToken && !connections.some((item) => item.accessToken === fallbackAccessToken)) {
    connections.push({
      itemId: "",
      accessToken: fallbackAccessToken,
      institutionId: "",
      institutionName: "Plaid"
    });
  }

  if (!config.configured || !connections.length) {
    return cache
      ? cachedPlaidAccountResponse(cache, true)
      : { accounts: [], connections: [], cached: false, stale: false, refreshedOn: "", refreshedAt: "" };
  }

  const accountGroups = await Promise.all(connections.map(async (connection) => {
    try {
      const accounts = await requestPlaidAccountBalances(config, connection.accessToken);
      return {
        accounts: accounts.map((account) => ({ account, connection })),
        connection: {
          itemId: connection.itemId || "",
          institutionId: connection.institutionId || "",
          institutionName: connection.institutionName || "Plaid",
          status: "connected",
          accountCount: accounts.length
        }
      };
    } catch (error) {
      return {
        accounts: [],
        connection: {
          itemId: connection.itemId || "",
          institutionId: connection.institutionId || "",
          institutionName: connection.institutionName || "Plaid",
          status: "needs_attention",
          accountCount: 0
        }
      };
    }
  }));

  const liveAccounts = accountGroups.flatMap((group) => group.accounts).map(({ account, connection }) => ({
    accountId: account.account_id || "",
    name: account.name || account.official_name || "",
    institutionId: connection.institutionId || "",
    institutionName: connection.institutionName || "Plaid",
    type: account.type || "",
    subtype: account.subtype || "",
    balances: {
      available: account.balances?.available ?? null,
      current: account.balances?.current ?? null,
      isoCurrencyCode: account.balances?.iso_currency_code || ""
    }
  }));

  const resultConnections = accountGroups.map((group) => group.connection);
  const failedInstitutionIds = new Set(resultConnections
    .filter((connection) => connection.status === "needs_attention")
    .map((connection) => connection.institutionId)
    .filter(Boolean));
  const savedFailedAccounts = cache?.payload.accounts.filter((account) => failedInstitutionIds.has(account.institutionId)) || [];
  const liveAccountIds = new Set(liveAccounts.map((account) => account.accountId));
  const accounts = [
    ...liveAccounts,
    ...savedFailedAccounts.filter((account) => !liveAccountIds.has(account.accountId))
  ];
  const hasFailure = resultConnections.some((connection) => connection.status === "needs_attention");

  if (!hasFailure) {
    const payload = { accounts, connections: resultConnections };
    writePlaidAccountCache(payload);
    const refreshed = readPlaidAccountCache();
    return {
      ...payload,
      cached: false,
      stale: false,
      refreshedOn: refreshed?.refreshedOn || today,
      refreshedAt: refreshed?.refreshedAt || new Date().toISOString()
    };
  }

  if (!accounts.length && cache) {
    return cachedPlaidAccountResponse(cache, true);
  }

  if (accounts.length) {
    writePlaidAccountCache({ accounts, connections: resultConnections }, { stale: true });
  }
  const partialCache = readPlaidAccountCache();

  return {
    accounts,
    connections: resultConnections,
    cached: Boolean(savedFailedAccounts.length),
    stale: true,
    refreshedOn: partialCache?.refreshedOn || cache?.refreshedOn || "",
    refreshedAt: partialCache?.refreshedAt || cache?.refreshedAt || ""
  };
}

function queuePlaidTransaction(transaction) {
  if (!transaction.transaction_id || String(transaction.date || "") <= plaidStartDate) {
    return false;
  }

  const amount = Math.abs(Number(transaction.amount || 0)).toFixed(2);
  const suggestedLedger = plaidLedgerForAmount(transaction.amount);
  const date = normalizeDate(transaction.date || "");
  const accountId = transaction.account_id || "";
  const fingerprint = plaidTransactionFingerprint({
    ...transaction,
    amount,
    date,
    suggested_ledger: suggestedLedger
  });
  const possibleDuplicatesOutput = runSql(
    `SELECT plaid_transaction_id AS plaidTransactionId,
            account_id AS accountId,
            name,
            merchant_name AS merchantName,
            amount,
            date,
            suggested_ledger AS suggestedLedger
     FROM plaid_transactions
     WHERE date = ${sqlString(date)}
       AND amount = ${sqlString(amount)}
       AND suggested_ledger = ${sqlString(suggestedLedger)};`,
    { json: true }
  ).trim();
  const possibleDuplicates = possibleDuplicatesOutput ? JSON.parse(possibleDuplicatesOutput) : [];
  const isReconnectDuplicate = fingerprint && possibleDuplicates.some((existing) => (
    existing.plaidTransactionId !== transaction.transaction_id
    && existing.accountId !== accountId
    && plaidTransactionFingerprint(existing) === fingerprint
  ));

  if (isReconnectDuplicate) {
    return false;
  }

  runSql(
    `INSERT INTO plaid_transactions (
       plaid_transaction_id,
       account_id,
       name,
       merchant_name,
       amount,
       date,
       iso_currency_code,
       pending,
       suggested_ledger,
       skipped_at
     )
     VALUES (
       ${sqlString(transaction.transaction_id)},
       ${sqlString(accountId)},
       ${sqlString(transaction.name || "")},
       ${sqlString(transaction.merchant_name || "")},
       ${sqlString(amount)},
       ${sqlString(date)},
       ${sqlString(transaction.iso_currency_code || "")},
       ${transaction.pending ? 1 : 0},
       ${sqlString(suggestedLedger)},
       ''
     )
     ON CONFLICT(plaid_transaction_id) DO UPDATE SET
       account_id = excluded.account_id,
       name = excluded.name,
       merchant_name = excluded.merchant_name,
       amount = excluded.amount,
       date = excluded.date,
       iso_currency_code = excluded.iso_currency_code,
       pending = excluded.pending,
       suggested_ledger = excluded.suggested_ledger
     WHERE plaid_transactions.reviewed_at = '';`
  );
  return true;
}

async function syncPlaidItemTransactions(config, item) {
  let cursor = item.cursor || "";
  let imported = 0;
  let hasMore = true;

  while (hasMore) {
    const payload = await requestPlaidTransactionSync(config, item, cursor);
    const added = Array.isArray(payload.added) ? payload.added : [];
    const modified = Array.isArray(payload.modified) ? payload.modified : [];
    const removed = Array.isArray(payload.removed) ? payload.removed : [];

    for (const transaction of [...added, ...modified]) {
      if (queuePlaidTransaction(transaction)) {
        imported += 1;
      }
    }

    for (const transaction of removed) {
      if (!transaction.transaction_id) {
        continue;
      }
      runSql(
        `DELETE FROM plaid_transactions
         WHERE plaid_transaction_id = ${sqlString(transaction.transaction_id)}
           AND reviewed_at = '';`
      );
    }

    cursor = payload.next_cursor || cursor;
    hasMore = Boolean(payload.has_more);
  }

  runSql(`UPDATE plaid_items SET cursor = ${sqlString(cursor)} WHERE id = ${Number(item.id)};`);
  return imported;
}

function plaidTransactionState(config, extras = {}) {
  return {
    configured: config.configured,
    environment: config.environment,
    linkedItems: listPlaidItems(),
    imported: 0,
    pending: listPlaidTransactions(),
    skipped: listSkippedPlaidTransactions(),
    ...extras
  };
}

async function syncPlaidTransactions({ force = false } = {}) {
  const config = getPlaidConfig();
  const linkedItems = listPlaidSyncItems();
  const fallbackAccessTokens = process.env.PLAID_ACCESS_TOKEN ? [process.env.PLAID_ACCESS_TOKEN] : [];
  const today = localCalendarDate();

  if (!force && getPortalMeta("plaid_transaction_sync_date") === today) {
    return plaidTransactionState(config, { cached: true, stale: false, syncedOn: today });
  }
  if (!force && getPortalMeta("plaid_transaction_sync_attempt_date") === today) {
    return plaidTransactionState(config, {
      cached: true,
      stale: getPortalMeta("plaid_transaction_sync_date") !== today,
      syncedOn: getPortalMeta("plaid_transaction_sync_date")
    });
  }
  setPortalMeta("plaid_transaction_sync_attempt_date", today);
  setPortalMeta("plaid_transaction_sync_attempt_time", new Date().toISOString());

  if (!config.configured || (!linkedItems.length && !fallbackAccessTokens.length)) {
    return plaidTransactionState(config, { cached: true, stale: true, syncedOn: getPortalMeta("plaid_transaction_sync_date") });
  }

  let imported = 0;

  try {
    for (const item of linkedItems) {
      imported += await syncPlaidItemTransactions(config, item);
    }

    for (const accessToken of fallbackAccessTokens) {
      let offset = 0;
      let total = 0;

      do {
        const payload = await requestPlaidTransactions(config, accessToken, offset);
        const transactions = Array.isArray(payload.transactions) ? payload.transactions : [];
        total = Number(payload.total_transactions || transactions.length);

        for (const transaction of transactions) {
          if (queuePlaidTransaction(transaction)) {
            imported += 1;
          }
        }

        offset += transactions.length;
      } while (offset < total);
    }
  } catch {
    return plaidTransactionState(config, {
      imported,
      cached: true,
      stale: true,
      syncedOn: getPortalMeta("plaid_transaction_sync_date")
    });
  }

  setPortalMeta("plaid_transaction_sync_date", today);
  setPortalMeta("plaid_transaction_sync_time", new Date().toISOString());
  return plaidTransactionState(config, {
    configured: true,
    imported,
    cached: false,
    stale: false,
    syncedOn: today
  });
}

async function createPlaidLinkToken(purpose = "banking") {
  const config = getPlaidConfig();

  if (!config.configured) {
    return { configured: false, environment: config.environment };
  }

  const response = await fetch(`${config.host}/link/token/create`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_id: config.clientId,
      secret: config.secret,
      client_name: "Lifepane",
      country_codes: ["US"],
      language: "en",
      products: purpose === "investments" ? ["investments"] : ["transactions"],
      user: {
        client_user_id: process.env.PLAID_CLIENT_USER_ID || "lifepane-local-user"
      }
    })
  });
  const payload = await response.json().catch(() => ({}));

  if (!response.ok) {
    const message = payload.error_message || payload.error_code || `Plaid Link request failed: ${response.status}`;
    throw new Error(message);
  }

  return { configured: true, environment: config.environment, purpose, linkToken: payload.link_token };
}

async function exchangePlaidPublicToken(publicToken, metadata = {}) {
  const config = getPlaidConfig();

  if (!config.configured) {
    return { configured: false, environment: config.environment };
  }
  if (!publicToken) {
    throw new Error("Missing Plaid public token.");
  }

  const response = await fetch(`${config.host}/item/public_token/exchange`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_id: config.clientId,
      secret: config.secret,
      public_token: publicToken
    })
  });
  const payload = await response.json().catch(() => ({}));

  if (!response.ok) {
    const message = payload.error_message || payload.error_code || `Plaid exchange failed: ${response.status}`;
    throw new Error(message);
  }

  const institution = metadata.institution || {};
  runSql(
    `INSERT INTO plaid_items (item_id, access_token, cursor, institution_id, institution_name)
     VALUES (
       ${sqlString(payload.item_id || "")},
       ${sqlString(payload.access_token || "")},
       '',
       ${sqlString(institution.institution_id || "")},
       ${sqlString(institution.name || "")}
     )
     ON CONFLICT(item_id) DO UPDATE SET
       access_token = excluded.access_token,
       cursor = '',
       institution_id = excluded.institution_id,
       institution_name = excluded.institution_name;`
  );

  return {
    configured: true,
    environment: config.environment,
    linkedItems: listPlaidItems()
  };
}

function reviewPlaidTransaction(id, body) {
  const ledger = body.ledger === "income" ? "income" : "spending";
  const category = String(body.category || "Set Category");
  const description = String(body.description || "").trim();
  const output = runSql(
    `SELECT id, name, merchant_name AS merchantName, amount, date
     FROM plaid_transactions
     WHERE id = ${id}
       AND reviewed_at = ''
       AND skipped_at = ''
     LIMIT 1;`,
    { json: true }
  ).trim();
  const transaction = output ? JSON.parse(output)[0] : null;

  if (!transaction) {
    return null;
  }

  const title = description || transaction.merchantName || transaction.name || "Plaid transaction";
  runSql(
    `INSERT INTO ${ledgers[ledger]} (category, title, amount, date)
     VALUES (
       ${sqlString(category)},
       ${sqlString(title)},
       ${sqlString(transaction.amount || "")},
       ${sqlString(toLedgerDate(transaction.date))}
     );`
  );
  const ledgerId = Number(runSql(`SELECT id FROM ${ledgers[ledger]} ORDER BY id DESC LIMIT 1;`).trim());
  runSql(
    `UPDATE plaid_transactions
     SET reviewed_at = CURRENT_TIMESTAMP,
         ledger_type = ${sqlString(ledger)},
         ledger_id = ${ledgerId},
         description = ${sqlString(title)}
     WHERE id = ${id};`
  );

  return { ledger, ledgerId };
}

function skipPlaidTransaction(id) {
  const output = runSql(
    `SELECT id
     FROM plaid_transactions
     WHERE id = ${id}
       AND reviewed_at = ''
     LIMIT 1;`,
    { json: true }
  ).trim();
  const transaction = output ? JSON.parse(output)[0] : null;

  if (!transaction) {
    return null;
  }

  runSql(
    `UPDATE plaid_transactions
     SET skipped_at = CURRENT_TIMESTAMP
     WHERE id = ${id}
       AND reviewed_at = ''
       AND skipped_at = '';`
  );

  return {
    pending: listPlaidTransactions(),
    skipped: listSkippedPlaidTransactions()
  };
}

function unskipPlaidTransaction(id) {
  const output = runSql(
    `SELECT id
     FROM plaid_transactions
     WHERE id = ${id}
       AND reviewed_at = ''
       AND skipped_at != ''
     LIMIT 1;`,
    { json: true }
  ).trim();
  const transaction = output ? JSON.parse(output)[0] : null;

  if (!transaction) {
    return null;
  }

  runSql(
    `UPDATE plaid_transactions
     SET skipped_at = ''
     WHERE id = ${id}
       AND reviewed_at = ''
       AND skipped_at != '';`
  );

  return {
    pending: listPlaidTransactions(),
    skipped: listSkippedPlaidTransactions()
  };
}

async function handleApi(request, response) {
  const requestUrl = new URL(request.url, `http://${request.headers.host}`);
  const { pathname } = requestUrl;

  if (pathname === "/api/health") {
    sendJson(response, 200, {
      ok: true,
      service: "life-portal",
      pid: process.pid,
      database: dbPath
    });
    return true;
  }

  if (pathname === "/api/profile" && request.method === "GET") {
    sendJson(response, 200, { profile: readProfile() });
    return true;
  }

  if (pathname === "/api/profile" && request.method === "PATCH") {
    sendJson(response, 200, { profile: updateProfile(await readBody(request)) });
    return true;
  }

  if (pathname === "/api/profile/photo" && request.method === "GET") {
    if (!existsSync(profilePhotoPath)) {
      response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      response.end("Profile photo not found");
      return true;
    }
    response.writeHead(200, {
      "content-type": "image/jpeg",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff"
    });
    createReadStream(profilePhotoPath).pipe(response);
    return true;
  }

  if (pathname === "/api/profile/photo" && request.method === "POST") {
    const body = await readBody(request);
    const match = String(body.image || "").match(/^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/);
    if (!match) {
      sendJson(response, 400, { error: "A cropped JPEG image is required." });
      return true;
    }
    const image = Buffer.from(match[1], "base64");
    if (!image.length || image.length > 750_000 || image[0] !== 0xff || image[1] !== 0xd8) {
      sendJson(response, 400, { error: "The cropped photo is invalid or too large." });
      return true;
    }
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(profilePhotoPath, image, { mode: 0o600 });
    const profile = updateProfile({});
    sendJson(response, 200, { profile });
    return true;
  }

  if (pathname === "/api/finance" && request.method === "GET") {
    const plaidAccountCache = readPlaidAccountCache();
    const plaidInvestmentCache = readPlaidInvestmentCache();
    sendJson(response, 200, {
      spending: listLedger("spending"),
      income: listLedger("income"),
      budgets: listBudgets(),
      budgetBuilder: listBudgetBuilder(),
      categories: mergedCategories(),
      loans: listLoans(),
      graduationDate: getPortalMeta("graduation_date"),
      plaidTransactions: listPlaidTransactions(),
      plaidAccountTransactions: listPlaidAccountTransactions(),
      plaidSkippedTransactions: listSkippedPlaidTransactions(),
      plaidItems: listPlaidItems(),
      plaidAccounts: plaidAccountCache?.payload.accounts || [],
      plaidConnections: plaidAccountCache?.payload.connections || [],
      plaidAccountsRefreshedOn: plaidAccountCache?.refreshedOn || "",
      plaidInvestments: plaidInvestmentCache?.payload || { accounts: [], holdings: [], securities: [] },
      plaidInvestmentsRefreshedOn: plaidInvestmentCache?.refreshedOn || "",
      plaidConfigured: getPlaidConfig().configured,
      workApplications: listWorkApplications(),
      workStatuses
    });
    return true;
  }

  if (pathname === "/api/plaid/accounts" && request.method === "GET") {
    sendJson(response, 200, await listPlaidAccounts({ force: requestUrl.searchParams.get("force") === "1" }));
    return true;
  }

  if (pathname === "/api/plaid/investments" && request.method === "GET") {
    sendJson(response, 200, await listPlaidInvestments({ force: requestUrl.searchParams.get("force") === "1" }));
    return true;
  }

  if (pathname === "/api/work/applications" && request.method === "GET") {
    sendJson(response, 200, {
      applications: listWorkApplications(),
      statuses: workStatuses
    });
    return true;
  }

  if (pathname === "/api/work/agent" && request.method === "GET") {
    sendJson(response, 200, {
      profile: readWorkAgentProfile(),
      templates: listResumeTemplates(),
      runs: listApplicationRuns(),
      answerMemory: listAnswerMemory(),
      autopilot: autopilotSnapshot(),
      transcript: { available: existsSync(workTranscriptPath), filename: existsSync(workTranscriptPath) ? 'confirmed-transcript.pdf' : '' },
      accounts: listAtsAccounts(),
      codexCli: codexCliInfo(),
      pdfCompiler: { available: Boolean(compilerPath()) },
      submissionPolicy: readWorkAgentProfile().finalSubmitRequiresApproval
        ? 'New applications pause before submission.' : 'New applications you start can submit automatically after required fields are complete. Unknown facts still require input.'
    });
    return true;
  }

  const runPreviewMatch = pathname.match(/^\/api\/work\/runs\/(\d+)\/preview$/);
  if (runPreviewMatch && request.method === "GET") {
    const runId = Number(runPreviewMatch[1]);
    const previewPath = workRunPreviewPath(runId);
    if (!runSql(`SELECT id FROM work_application_runs WHERE id = ${runId} LIMIT 1;`).trim() || !existsSync(previewPath)) {
      response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      response.end("Browser preview not available");
      return true;
    }
    response.writeHead(200, {
      "content-type": "image/jpeg",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff"
    });
    createReadStream(previewPath).pipe(response);
    return true;
  }

  if (runPreviewMatch && request.method === "POST") {
    const runId = Number(runPreviewMatch[1]);
    if (!runSql(`SELECT id FROM work_application_runs WHERE id = ${runId} LIMIT 1;`).trim()) {
      sendJson(response, 404, { error: "Application run not found." });
      return true;
    }
    const image = await readBinary(request, 4 * 1024 * 1024);
    if (image.length < 100 || image[0] !== 0xff || image[1] !== 0xd8 || image[2] !== 0xff) {
      sendJson(response, 400, { error: "A JPEG browser preview is required." });
      return true;
    }
    mkdirSync(workArtifactsDir, { recursive: true });
    writeFileSync(workRunPreviewPath(runId), image, { mode: 0o600 });
    sendJson(response, 200, { saved: true });
    return true;
  }

  if (pathname === "/api/work/agent/autopilot/start" && request.method === "POST") {
    await startAutopilot(await readBody(request));
    await runAutopilotTick(true);
    sendJson(response, 202, { autopilot: autopilotSnapshot() });
    return true;
  }

  if (pathname === "/api/work/agent/autopilot/pause" && request.method === "POST") {
    sendJson(response, 200, { autopilot: pauseAutopilot() });
    return true;
  }

  if (pathname === "/api/work/agent/next" && request.method === "GET") {
    sendJson(response, 200, { run: nextReadyApplicationRun(requestUrl.searchParams.get("runId")) });
    return true;
  }

  const startCliMatch = pathname.match(/^\/api\/work\/runs\/(\d+)\/start-cli$/);
  if (startCliMatch && request.method === "POST") {
    const result = startCodexTailoring(Number(startCliMatch[1]));
    sendJson(response, 202, { ...result, runs: listApplicationRuns() });
    return true;
  }

  const discoveryMatch = pathname.match(/^\/api\/work\/runs\/(\d+)\/discovery$/);
  if (discoveryMatch && request.method === "POST") {
    const runId = Number(discoveryMatch[1]);
    const body = await readBody(request);
    const jobDescription = String(body.jobDescription || "").trim().slice(0, 120_000);
    if (jobDescription.length < 200) {
      sendJson(response, 400, { error: "The employer page did not expose enough job-description text." });
      return true;
    }
    runSql(
      `UPDATE work_application_runs SET job_description = ${sqlString(jobDescription)},
         browser_url = ${sqlString(String(body.browserUrl || '').slice(0, 2000))}, started_at = CURRENT_TIMESTAMP,
         status = 'tailoring', current_step = 'Job description captured; starting Codex CLI',
         review_reason = 'Codex is tailoring the resume from the employer page.', updated_at = CURRENT_TIMESTAMP
       WHERE id = ${runId};`
    );
    const result = startCodexTailoring(runId);
    sendJson(response, 202, { ...result, runs: listApplicationRuns() });
    return true;
  }

  if (pathname === "/api/work/agent/profile" && request.method === "PATCH") {
    sendJson(response, 200, { profile: updateWorkAgentProfile(await readBody(request)) });
    return true;
  }

  if (pathname === "/api/work/agent/transcript" && request.method === "POST") {
    if (!String(request.headers['content-type'] || '').toLowerCase().startsWith('application/pdf')) {
      sendJson(response, 415, { error: 'Upload the transcript as a PDF.' }); return true;
    }
    const pdf = await readBinary(request);
    if (!pdf.subarray(0, 5).equals(Buffer.from('%PDF-')) || pdf.length < 1000) {
      sendJson(response, 400, { error: 'The transcript is not a valid PDF.' }); return true;
    }
    mkdirSync(workArtifactsDir, { recursive: true });
    writeFileSync(workTranscriptPath, pdf, { mode: 0o600 });
    sendJson(response, 200, { transcript: { available: true, filename: 'confirmed-transcript.pdf' } });
    return true;
  }

  if (pathname === "/api/work/agent/transcript" && request.method === "GET") {
    if (!existsSync(workTranscriptPath)) { sendJson(response, 404, { error: 'No transcript is saved.' }); return true; }
    response.writeHead(200, { 'content-type': 'application/pdf', 'content-disposition': 'inline; filename="confirmed-transcript.pdf"', 'cache-control': 'no-store' });
    createReadStream(workTranscriptPath).pipe(response); return true;
  }

  if (pathname === "/api/work/resume-templates" && request.method === "POST") {
    const templateId = saveResumeTemplate(await readBody(request));
    sendJson(response, 200, { templateId, templates: listResumeTemplates() });
    return true;
  }

  const resumePdfMatch = pathname.match(/^\/api\/work\/resume-versions\/(\d+)\/pdf$/);
  if (resumePdfMatch && request.method === 'GET') {
    const version = JSON.parse(runSql(`SELECT pdf_path, application_id FROM work_resume_versions WHERE id = ${Number(resumePdfMatch[1])};`, { json: true }) || '[]')[0];
    if (!version?.pdf_path || !existsSync(version.pdf_path)) { sendJson(response, 404, { error: 'PDF has not been compiled.' }); return true; }
    response.writeHead(200, { 'content-type': 'application/pdf', 'cache-control': 'no-store',
      'content-disposition': `inline; filename="${resumeArtifactName(version.application_id, resumePdfMatch[1], 'pdf')}"` });
    createReadStream(version.pdf_path).pipe(response); return true;
  }
  const draftMatch = pathname.match(/^\/api\/work\/runs\/(\d+)\/draft-answers$/);
  if (draftMatch && request.method === 'POST') {
    const runId = Number(draftMatch[1]);
    const body = await readBody(request);
    const questions = [...new Set((body.questions || []).map(String))].filter(canDraft).slice(0, 8);
    const info = JSON.parse(runSql(`SELECT r.job_description, a.company, a.role, t.latex FROM work_application_runs r
      JOIN work_applications a ON a.id = r.application_id JOIN work_resume_versions v ON v.id = r.resume_version_id
      JOIN work_resume_templates t ON t.id = v.template_id WHERE r.id = ${runId};`, { json: true }) || '[]')[0];
    if (!info || !questions.length) { sendJson(response, 200, { answers: [] }); return true; }
    const cached = JSON.parse(runSql(`SELECT question, answer FROM work_application_answers WHERE run_id = ${runId} AND source = 'resume_draft';`, { json: true }) || '[]');
    const missing = questions.filter(q => !cached.some(a => a.question === q));
    let generated = [];
    if (missing.length) {
      generated = await draftAnswers({ cli: codexCliPath(), directory: join(codexRunsDir, `run-${runId}`, 'answers'),
        questions: missing, resume: info.latex, jobDescription: info.job_description, company: info.company, role: info.role,
        style: readWorkAgentProfile().shortAnswerStyle, onOutput: chunk => appendCliOutput(runId, chunk) });
      for (const item of generated) {
        runSql(`INSERT INTO work_application_answers (run_id,question,answer,source,confidence,needs_review)
          VALUES (${runId},${sqlString(item.question)},${sqlString(item.answer)},'resume_draft','resume_supported',0);`);
      }
    }
    sendJson(response, 200, { answers: [...cached, ...generated] }); return true;
  }
  const navigationPlanMatch = pathname.match(/^\/api\/work\/runs\/(\d+)\/navigation-plan$/);
  if (navigationPlanMatch && request.method === 'POST') {
    const runId = Number(navigationPlanMatch[1]);
    if (!runSql(`SELECT id FROM work_application_runs WHERE id=${runId} LIMIT 1;`).trim()) {
      sendJson(response, 404, { error: 'Application run not found.' }); return true;
    }
    const body = await readBody(request);
    const candidates = (body.candidates || []).map(item => ({ id: String(item.id || ''), text: String(item.text || ''), kind: item.kind }))
      .filter(item => item.id && item.text && !finalAction(item.text) && !certification(item.text)).slice(0, 60);
    if (!candidates.length || !codexCliPath()) { sendJson(response, 200, { action: null }); return true; }
    const action = await chooseNavigationAction({ cli: codexCliPath(), directory: join(codexRunsDir, `run-${runId}`, 'navigation'),
      pageUrl: body.pageUrl, pageText: body.pageText, candidates, onOutput: chunk => appendCliOutput(runId, chunk) });
    if (action) appendRunEventLog(runId, [{ type: 'ai_navigation_selected', detail: `${action.text}: ${action.reason}` }]);
    sendJson(response, 200, { action }); return true;
  }
  const resumeRunMatch = pathname.match(/^\/api\/work\/runs\/(\d+)\/resume-browser$/);
  if (resumeRunMatch && request.method === 'POST') {
    const runId = Number(resumeRunMatch[1]);
    const run = JSON.parse(runSql(`SELECT r.status,r.job_description AS jobDescription,v.id AS versionId,v.tex_path,v.pdf_path,v.tailoring_status FROM work_application_runs r
      JOIN work_resume_versions v ON v.id = r.resume_version_id WHERE r.id = ${runId};`, { json: true }) || '[]')[0];
    if (!run || ['submitted','submitting','submission_unknown'].includes(run.status)) { sendJson(response, 409, { error: 'This run cannot be automatically retried.' }); return true; }
    if (openRunQuestions(runId).length) { sendJson(response, 409, { error: 'Answer the open questions first.' }); return true; }
    if (run.tailoring_status !== 'tailored') {
      const hasDescription = String(run.jobDescription || '').trim().length >= 200;
      runSql(`UPDATE work_application_runs SET status=${sqlString(hasDescription ? 'tailoring' : 'discovering')},cli_status='queued',cli_completed_at='',
        current_step=${sqlString(hasDescription ? 'Retrying resume tailoring' : 'Retrying employer-page discovery')},
        review_reason=${sqlString(hasDescription ? 'Codex is retrying from the captured employer description.' : 'Reopening the employer page and waiting for its content to load.')},updated_at=CURRENT_TIMESTAMP WHERE id=${runId};`);
      const started = hasDescription ? startCodexTailoring(runId) : ensureBrowserAgent(runId);
      sendJson(response, 202, { started: started.started !== false, runs: listApplicationRuns() }); return true;
    }
    const pdf = run.pdf_path && existsSync(run.pdf_path) ? run.pdf_path : await compilePdf(run.tex_path);
    runSql(`UPDATE work_resume_versions SET pdf_path = ${sqlString(pdf)} WHERE id = ${run.versionId};
      UPDATE work_application_runs SET status = 'ready', cli_status = 'queued', current_step = 'Queued to resume', updated_at = CURRENT_TIMESTAMP WHERE id = ${runId};`);
    sendJson(response, 202, { runs: listApplicationRuns() }); return true;
  }
  const resumeArtifactMatch = pathname.match(/^\/api\/work\/resume-versions\/(\d+)\/tex$/);
  if (resumeArtifactMatch && request.method === "GET") {
    const versionId = Number(resumeArtifactMatch[1]);
    const output = runSql(
      `SELECT application_id AS applicationId, latex
       FROM work_resume_versions WHERE id = ${versionId} LIMIT 1;`,
      { json: true }
    ).trim();
    const version = output ? JSON.parse(output)[0] : null;
    if (!version) {
      sendJson(response, 404, { error: "Resume version not found." });
      return true;
    }
    response.writeHead(200, {
      "content-type": "application/x-tex; charset=utf-8",
      "content-disposition": `attachment; filename="${resumeArtifactName(version.applicationId, versionId, "tex")}"`,
      "cache-control": "no-store"
    });
    response.end(version.latex);
    return true;
  }

  const prepareInternshipMatch = pathname.match(/^\/api\/work\/internships\/([a-f0-9]{32})\/prepare$/);
  if (prepareInternshipMatch && request.method === "POST") {
    const result = await prepareInternshipApplication(prepareInternshipMatch[1], await readBody(request));
    sendJson(response, 201, {
      ...result,
      applications: listWorkApplications(),
      runs: listApplicationRuns(),
      counts: internshipCounts()
    });
    return true;
  }

  const runResumeMatch = pathname.match(/^\/api\/work\/runs\/(\d+)\/resume$/);
  if (runResumeMatch && request.method === "POST") {
    const runId = Number(runResumeMatch[1]);
    const body = await readBody(request);
    const latex = String(body.latex || "");
    if (!latex.trim() || latex.length > 500_000) {
      sendJson(response, 400, { error: "A valid LaTeX resume is required." });
      return true;
    }
    const output = runSql(
      `SELECT application_id AS applicationId, resume_version_id AS resumeVersionId
       FROM work_application_runs WHERE id = ${runId} LIMIT 1;`,
      { json: true }
    ).trim();
    const run = output ? JSON.parse(output)[0] : null;
    if (!run) {
      sendJson(response, 404, { error: "Application run not found." });
      return true;
    }
    const previousOutput = runSql(
      `SELECT template_id AS templateId, label, keywords_json AS keywordsJson
       FROM work_resume_versions WHERE id = ${Number(run.resumeVersionId || 0)} LIMIT 1;`,
      { json: true }
    ).trim();
    const previous = previousOutput ? JSON.parse(previousOutput)[0] : {};
    runSql(
      `INSERT INTO work_resume_versions
         (application_id, template_id, label, latex, tailoring_status, tailoring_summary, keywords_json)
       VALUES (${run.applicationId}, ${Number(previous.templateId || 0) || "NULL"},
         ${sqlString(String(body.label || previous.label || "Tailored resume").slice(0, 220))},
         ${sqlString(latex)}, 'tailored', ${sqlString(String(body.summary || "Tailored resume reviewed and saved.").slice(0, 2000))},
         ${sqlString(previous.keywordsJson || "[]")});`
    );
    const versionId = Number(runSql("SELECT id FROM work_resume_versions ORDER BY id DESC LIMIT 1;").trim());
    const texPath = writeResumeArtifact(run.applicationId, versionId, latex);
    const pdfPath = await compilePdf(texPath);
    runSql(`UPDATE work_resume_versions SET tex_path = ${sqlString(texPath)}, pdf_path = ${sqlString(pdfPath)} WHERE id = ${versionId};`);
    runSql(
      `UPDATE work_application_runs
       SET resume_version_id = ${versionId}, current_step = 'Resume reviewed', review_reason = 'Review application answers before submission.', updated_at = CURRENT_TIMESTAMP
       WHERE id = ${runId};
       UPDATE work_applications SET resume_version_id = ${versionId}, updated_at = CURRENT_TIMESTAMP WHERE id = ${run.applicationId};`
    );
    sendJson(response, 200, { versionId, applications: listWorkApplications(), runs: listApplicationRuns() });
    return true;
  }

  const approveRunMatch = pathname.match(/^\/api\/work\/runs\/(\d+)\/approve$/);
  if (approveRunMatch && request.method === "POST") {
    const runId = Number(approveRunMatch[1]);
    if (runSql(`SELECT status FROM work_application_runs WHERE id = ${runId};`).trim() !== 'review') {
      sendJson(response, 409, { error: 'This run is not awaiting resume approval.' }); return true;
    }
    runSql(
      `UPDATE work_application_runs
       SET status = 'ready', current_step = 'Ready for browser agent', review_reason = 'Final submission still requires approval.', updated_at = CURRENT_TIMESTAMP
       WHERE id = ${runId};
       UPDATE work_applications SET automation_status = 'ready', updated_at = CURRENT_TIMESTAMP
       WHERE id = (SELECT application_id FROM work_application_runs WHERE id = ${runId});`
    );
    ensureBrowserAgent(runId);
    sendJson(response, 200, { runs: listApplicationRuns(), applications: listWorkApplications() });
    return true;
  }

  const runQuestionsMatch = pathname.match(/^\/api\/work\/runs\/(\d+)\/answers$/);
  if (runQuestionsMatch && request.method === "GET") {
    sendJson(response, 200, { questions: openRunQuestions(Number(runQuestionsMatch[1])) });
    return true;
  }

  const cancelRunMatch = pathname.match(/^\/api\/work\/runs\/(\d+)\/cancel$/);
  if (cancelRunMatch && request.method === 'POST') {
    const runId = Number(cancelRunMatch[1]);
    const state = runSql(`SELECT status FROM work_application_runs WHERE id=${runId};`).trim();
    if (!state) { sendJson(response, 404, { error: 'Application run not found.' }); return true; }
    if (['submitted','submitting','submission_unknown'].includes(state)) { sendJson(response, 409, { error: 'This run must be reconciled rather than dismissed.' }); return true; }
    activeBrowserRuns.get(runId)?.kill('SIGTERM'); activeCodexRuns.get(runId)?.kill('SIGTERM');
    runSql(`UPDATE work_application_runs SET status='cancelled', cli_status='cancelled', current_step='Dismissed', review_reason='Preserved in history.', updated_at=CURRENT_TIMESTAMP WHERE id=${runId};
      UPDATE work_application_answers SET resolved_at=CURRENT_TIMESTAMP WHERE run_id=${runId} AND resolved_at='';`);
    sendJson(response, 200, { runs: listApplicationRuns(), applications: listWorkApplications() }); return true;
  }

  if (runQuestionsMatch && request.method === "POST") {
    const runId = Number(runQuestionsMatch[1]);
    const body = await readBody(request);
    const incoming = (Array.isArray(body.answers) ? body.answers : []).slice(0, 100)
      .map((item) => ({ question: String(item.question || "").trim(), answer: String(item.answer || "").trim() }))
      .filter((item) => item.question && item.answer);
    if (!incoming.length) {
      sendJson(response, 400, { error: "Answer at least one open question before resuming." });
      return true;
    }
    const exists = Number(runSql(`SELECT COUNT(*) FROM work_application_runs WHERE id = ${runId};`).trim());
    if (!exists) {
      sendJson(response, 404, { error: "Application run not found." });
      return true;
    }
    const runState = runSql(`SELECT status FROM work_application_runs WHERE id = ${runId};`).trim();
    if (['submitted','submitting','submission_unknown'].includes(runState)) { sendJson(response, 409, { error: 'Cannot resume this submission automatically.' }); return true; }
    for (const item of incoming) {
      if (reusableQuestion(item.question)) saveAnswerMemory(item.question, item.answer);
      runSql(
        `UPDATE work_application_answers
         SET answer = ${sqlString(item.answer.slice(0, 5000))}, source = 'user', confidence = 'confirmed',
             needs_review = 0, resolved_at = CURRENT_TIMESTAMP
         WHERE run_id = ${runId} AND question = ${sqlString(item.question.slice(0, 2000))};`
      );
    }
    appendRunEventLog(runId, incoming.map((item) => ({
      type: "answer_confirmed",
      detail: `Confirmed “${item.question}” and stored it for later applications.`
    })));
    const remaining = openRunQuestions(runId);
    if (remaining.length) {
      runSql(
        `UPDATE work_application_runs
         SET review_reason = ${sqlString(`Still waiting on: ${remaining.map((item) => item.question).join("; ")}`.slice(0, 2000))},
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ${runId};`
      );
      sendJson(response, 200, { resumed: false, questions: remaining, runs: listApplicationRuns() });
      return true;
    }
    runSql(
      `UPDATE work_application_runs
       SET status = 'ready', current_step = 'Resuming with confirmed answers',
           cli_status = 'browser_running', cli_completed_at = '',
           review_reason = 'Answers confirmed. The browser agent is continuing the application.',
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ${runId};
       UPDATE work_applications SET automation_status = 'ready', updated_at = CURRENT_TIMESTAMP
       WHERE id = (SELECT application_id FROM work_application_runs WHERE id = ${runId});`
    );
    const started = ensureBrowserAgent(runId);
    sendJson(response, 202, {
      resumed: true,
      started: started.started !== false,
      questions: [],
      runs: listApplicationRuns(),
      applications: listWorkApplications()
    });
    return true;
  }

  const submitRunMatch = pathname.match(/^\/api\/work\/runs\/(\d+)\/submit$/);
  if (submitRunMatch && request.method === "POST") {
    const runId = Number(submitRunMatch[1]);
    const output = runSql(
      `SELECT status FROM work_application_runs WHERE id = ${runId} LIMIT 1;`,
      { json: true }
    ).trim();
    const run = output ? JSON.parse(output)[0] : null;
    if (!run) {
      sendJson(response, 404, { error: "Application run not found." });
      return true;
    }
    if (run.status !== "awaiting_submission") {
      sendJson(response, 409, { error: "This run has not reached the final submission gate yet." });
      return true;
    }
    runSql(
      `UPDATE work_application_runs
       SET submit_approved = 1, status = 'ready', current_step = 'Submitting with your approval',
           cli_status = 'browser_running', cli_completed_at = '',
           review_reason = 'You approved the final submission for this application.',
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ${runId};
       UPDATE work_applications SET automation_status = 'submitting', updated_at = CURRENT_TIMESTAMP
       WHERE id = (SELECT application_id FROM work_application_runs WHERE id = ${runId});`
    );
    appendRunEventLog(runId, [{ type: "submit_approved", detail: "User approved the final external submission." }]);
    const started = ensureBrowserAgent(runId);
    sendJson(response, 202, {
      started: started.started !== false,
      runs: listApplicationRuns(),
      applications: listWorkApplications()
    });
    return true;
  }

  if (pathname === "/api/work/agent/answer-memory" && request.method === "GET") {
    sendJson(response, 200, { answers: listAnswerMemory() });
    return true;
  }

  const forgetAnswerMatch = pathname.match(/^\/api\/work\/agent\/answer-memory\/(\d+)$/);
  if (forgetAnswerMatch && request.method === "DELETE") {
    runSql(`DELETE FROM work_agent_answer_memory WHERE id = ${Number(forgetAnswerMatch[1])};`);
    sendJson(response, 200, { answers: listAnswerMemory() });
    return true;
  }

  const checkpointRunMatch = pathname.match(/^\/api\/work\/runs\/(\d+)\/checkpoint$/);
  const accountRunMatch = pathname.match(/^\/api\/work\/runs\/(\d+)\/account$/);
  if (accountRunMatch && request.method === 'POST') {
    const body = await readBody(request);
    const host = String(body.host || '').toLowerCase().replace(/[^a-z0-9.-]/g, '').slice(0, 180);
    const email = String(body.email || '').trim().toLowerCase().slice(0, 300);
    if (!host || !email) { sendJson(response, 400, { error: 'Account host and email are required.' }); return true; }
    const service = `Lifepane ATS - ${host}`;
    runSql(`INSERT INTO work_ats_accounts(host,email,keychain_service) VALUES(${sqlString(host)},${sqlString(email)},${sqlString(service)})
      ON CONFLICT(host) DO UPDATE SET email=excluded.email,keychain_service=excluded.keychain_service,last_used_at=CURRENT_TIMESTAMP;`);
    appendRunEventLog(Number(accountRunMatch[1]), [{ type: 'ats_account', detail: `Credential stored in macOS Keychain for ${email} at ${host}.` }]);
    sendJson(response, 200, { accounts: listAtsAccounts() }); return true;
  }
  if (checkpointRunMatch && request.method === "POST") {
    const runId = Number(checkpointRunMatch[1]);
    const body = await readBody(request);
    const allowedStatuses = ["ready", "running", "blocked", "awaiting_submission", "submitting", "submission_unknown", "submitted", "failed"];
    const status = allowedStatuses.includes(body.status) ? body.status : "running";
    const terminalStatuses = ["blocked", "awaiting_submission", "submission_unknown", "submitted", "failed"];
    const currentRun = JSON.parse(runSql(`SELECT status, submit_approved FROM work_application_runs WHERE id = ${runId};`, { json: true }) || '[]')[0];
    if (!currentRun) { sendJson(response, 404, { error: 'Run not found.' }); return true; }
    if (currentRun.status === 'submitted') { sendJson(response, 409, { error: 'Application is already submitted.' }); return true; }
    if (['submitting','submitted'].includes(status) && !currentRun.submit_approved) {
      sendJson(response, 409, { error: 'Submission is not authorized for this run.' }); return true;
    }
    if (status === 'submitted' && (currentRun.status !== 'submitting' || !body.events?.some(event => event.type === 'submission_receipt' && event.detail))) {
      sendJson(response, 409, { error: 'A submission receipt is required.' }); return true;
    }
    const currentStep = String(body.currentStep || "Browser agent working").slice(0, 240);
    const browserUrl = String(body.browserUrl || "").slice(0, 2000);
    const reviewReason = String(body.reviewReason || "").slice(0, 2000);
    const exists = appendRunEventLog(runId, body.events);
    if (!exists) {
      sendJson(response, 404, { error: "Application run not found." });
      return true;
    }
    const usedFromMemory = [];
    const incomingMissingQuestions = [];
    for (const answer of Array.isArray(body.answers) ? body.answers.slice(0, 100) : []) {
      const question = String(answer.question || "").slice(0, 2000);
      const value = String(answer.answer || "").slice(0, 5000);
      const needsReview = answer.needsReview ? 1 : 0;
      if (needsReview && question) incomingMissingQuestions.push(question);
      if (answer.source === "memory") usedFromMemory.push(question);
      // A run that blocks on the same question across several passes should not
      // stack duplicate open questions in the review queue.
      runSql(
        `INSERT INTO work_application_answers (run_id, question, answer, source, confidence, needs_review)
         SELECT ${runId}, ${sqlString(question)}, ${sqlString(value)},
           ${sqlString(String(answer.source || "profile").slice(0, 80))},
           ${sqlString(String(answer.confidence || "confirmed").slice(0, 40))}, ${needsReview}
         WHERE ${needsReview} = 0 OR NOT EXISTS (
           SELECT 1 FROM work_application_answers
           WHERE run_id = ${runId} AND question = ${sqlString(question)}
             AND needs_review = 1 AND resolved_at = ''
         );`
      );
    }
    if (body.replaceOpenQuestions === true) {
      const keep = incomingMissingQuestions.length ? `AND question NOT IN (${incomingMissingQuestions.map(sqlString).join(',')})` : '';
      runSql(`UPDATE work_application_answers SET resolved_at=CURRENT_TIMESTAMP WHERE run_id=${runId} AND needs_review=1 AND resolved_at='' ${keep};`);
    }
    recordAnswerMemoryUse(usedFromMemory);
    const submittedDate = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', month:'numeric',day:'numeric',year:'numeric' }).format(new Date());
    const submissionUpdates = status === 'submitted' ? `
      UPDATE work_applications SET status='Applied', applied_date=CASE WHEN applied_date='' THEN ${sqlString(submittedDate)} ELSE applied_date END
      WHERE id=(SELECT application_id FROM work_application_runs WHERE id=${runId});
      INSERT INTO work_status_history(application_id,status,note) SELECT application_id,'Applied','Employer receipt confirmed by application agent' FROM work_application_runs WHERE id=${runId};
      UPDATE work_internships SET decision='applied',archived_at=CURRENT_TIMESTAMP WHERE source_key=(SELECT source_key FROM work_application_runs WHERE id=${runId});` : '';
    runSql(
      `BEGIN IMMEDIATE; UPDATE work_application_runs
       SET status = ${sqlString(status)}, current_step = ${sqlString(currentStep)},
           cli_status = CASE WHEN ${sqlString(status)} IN (${terminalStatuses.map((value) => sqlString(value)).join(", ")}) THEN 'complete' ELSE cli_status END,
           cli_completed_at = CASE WHEN ${sqlString(status)} IN (${terminalStatuses.map((value) => sqlString(value)).join(", ")}) THEN CURRENT_TIMESTAMP ELSE cli_completed_at END,
           completed_at = CASE WHEN ${sqlString(status)} = 'submitted' THEN CURRENT_TIMESTAMP ELSE completed_at END,
           submit_approved = CASE WHEN ${sqlString(status)} = 'submitted' THEN 0 ELSE submit_approved END,
           browser_url = CASE WHEN ${sqlString(browserUrl)} = '' THEN browser_url ELSE ${sqlString(browserUrl)} END,
           review_reason = ${sqlString(reviewReason)},
           started_at = CASE WHEN started_at = '' THEN CURRENT_TIMESTAMP ELSE started_at END,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ${runId};
       UPDATE work_applications
       SET automation_status = ${sqlString(status)}, updated_at = CURRENT_TIMESTAMP
       WHERE id = (SELECT application_id FROM work_application_runs WHERE id = ${runId});
       ${submissionUpdates} COMMIT;`
    );
    sendJson(response, 200, { runs: listApplicationRuns(), applications: listWorkApplications() });
    return true;
  }

  if (pathname === "/api/work/internships" && request.method === "GET") {
    let refresh = {};
    let warning = "";
    try {
      refresh = await refreshWorkInternships({ force: requestUrl.searchParams.get("force") === "1" });
    } catch (error) {
      warning = error.message || "Internships could not be refreshed.";
    }
    sendJson(response, 200, {
      internships: listWorkInternships(),
      counts: internshipCounts(),
      checkedAt: getPortalMeta("work_internships_checked_at"),
      sourceUrl: "https://github.com/SimplifyJobs/Summer2027-Internships",
      warning,
      ...refresh
    });
    return true;
  }

  const workInternshipDecisionMatch = pathname.match(/^\/api\/work\/internships\/([a-f0-9]{32})\/decision$/);
  if (workInternshipDecisionMatch && request.method === "POST") {
    const sourceKey = workInternshipDecisionMatch[1];
    const body = await readBody(request);
    const decision = ["pending", "will_apply", "applied", "didnt_apply"].includes(body.decision)
      ? body.decision
      : "";
    if (!decision) {
      sendJson(response, 400, { error: "Invalid internship decision." });
      return true;
    }
    const output = runSql(
      `SELECT source_key AS sourceKey, company, role, location,
              application_url AS applicationUrl, application_id AS applicationId
       FROM work_internships
       WHERE source_key = ${sqlString(sourceKey)}
       LIMIT 1;`,
      { json: true }
    ).trim();
    const internship = output ? JSON.parse(output)[0] : null;
    if (!internship) {
      sendJson(response, 404, { error: "Internship not found." });
      return true;
    }

    let applicationId = Number(internship.applicationId || 0);
    if (decision === "applied" && !applicationId) {
      const today = new Intl.DateTimeFormat("en-US", {
        timeZone: "America/New_York",
        month: "numeric",
        day: "numeric",
        year: "numeric"
      }).format(new Date());
      runSql(
        `INSERT INTO work_applications (company, role, status, applied_date, portal_url, notes)
         VALUES (
           ${sqlString(internship.company)}, ${sqlString(internship.role)}, 'Applied',
           ${sqlString(today)}, ${sqlString(internship.applicationUrl)},
           ${sqlString(`Imported from Summer 2027 Internships · ${internship.location}`)}
         );`
      );
      applicationId = Number(runSql("SELECT id FROM work_applications ORDER BY id DESC LIMIT 1;").trim());
      insertWorkStatusHistory(applicationId, "Applied", "Imported from internship queue");
    }
    const archivedAt = ["applied", "didnt_apply"].includes(decision) ? "CURRENT_TIMESTAMP" : "''";
    runSql(
      `UPDATE work_internships
       SET decision = ${sqlString(decision)},
           application_id = ${applicationId || "NULL"},
           archived_at = ${archivedAt}
       WHERE source_key = ${sqlString(sourceKey)};`
    );
    sendJson(response, 200, {
      internships: listWorkInternships(),
      counts: internshipCounts(),
      applications: listWorkApplications()
    });
    return true;
  }

  if (pathname === "/api/work/applications" && request.method === "POST") {
    const body = await readBody(request);
    const status = workStatus(body.status || "Saved");
    runSql(
      `INSERT INTO work_applications (company, role, status, applied_date, deadline_date, portal_url, notes, process_json)
       VALUES (
         ${sqlString(body.company || "")},
         ${sqlString(body.role || "")},
         ${sqlString(status)},
         ${sqlString(normalizeDate(body.appliedDate || ""))},
         ${sqlString(normalizeDate(body.deadlineDate || ""))},
         ${sqlString(body.portalUrl || "")},
         ${sqlString(body.notes || "")},
         ${sqlString(JSON.stringify(normalizeWorkProcess(body.process, status)))}
       );`
    );
    const applicationId = Number(runSql("SELECT id FROM work_applications ORDER BY id DESC LIMIT 1;").trim());
    insertWorkStatusHistory(applicationId, status, "Created");
    sendJson(response, 201, {
      applications: listWorkApplications(),
      statuses: workStatuses
    });
    return true;
  }

  const workApplicationMatch = pathname.match(/^\/api\/work\/applications\/(\d+)$/);
  if (workApplicationMatch && request.method === "PATCH") {
    const id = Number(workApplicationMatch[1]);
    const body = await readBody(request);
    const updates = [];
    const existingOutput = runSql(
      `SELECT status
       FROM work_applications
       WHERE id = ${id}
       LIMIT 1;`,
      { json: true }
    ).trim();
    const existing = existingOutput ? JSON.parse(existingOutput)[0] : null;

    if (!existing) {
      sendJson(response, 404, { error: "Application not found." });
      return true;
    }

    if (Object.hasOwn(body, "company")) {
      updates.push(`company = ${sqlString(body.company)}`);
    }
    if (Object.hasOwn(body, "role")) {
      updates.push(`role = ${sqlString(body.role)}`);
    }
    if (Object.hasOwn(body, "status")) {
      updates.push(`status = ${sqlString(workStatus(body.status))}`);
    }
    if (Object.hasOwn(body, "appliedDate")) {
      updates.push(`applied_date = ${sqlString(normalizeDate(body.appliedDate))}`);
    }
    if (Object.hasOwn(body, "deadlineDate")) {
      updates.push(`deadline_date = ${sqlString(normalizeDate(body.deadlineDate))}`);
    }
    if (Object.hasOwn(body, "portalUrl")) {
      updates.push(`portal_url = ${sqlString(body.portalUrl)}`);
    }
    if (Object.hasOwn(body, "notes")) {
      updates.push(`notes = ${sqlString(body.notes)}`);
    }
    if (Object.hasOwn(body, "process")) {
      if (!Array.isArray(body.process)) {
        sendJson(response, 400, { error: "Process must be an ordered list of stages." });
        return true;
      }
      updates.push(`process_json = ${sqlString(JSON.stringify(normalizeWorkProcess(body.process, existing.status)))}`);
    }

    if (!updates.length) {
      sendJson(response, 400, { error: "No editable field provided." });
      return true;
    }

    updates.push("updated_at = CURRENT_TIMESTAMP");
    runSql(`UPDATE work_applications SET ${updates.join(", ")} WHERE id = ${id};`);

    if (Object.hasOwn(body, "status") && workStatus(body.status) !== existing.status) {
      insertWorkStatusHistory(id, workStatus(body.status), "Status changed");
    }

    sendJson(response, 200, {
      applications: listWorkApplications(),
      statuses: workStatuses
    });
    return true;
  }

  if (workApplicationMatch && request.method === "DELETE") {
    const id = Number(workApplicationMatch[1]);
    runSql(`DELETE FROM work_status_history WHERE application_id = ${id};`);
    runSql(`DELETE FROM work_applications WHERE id = ${id};`);
    sendJson(response, 200, {
      applications: listWorkApplications(),
      statuses: workStatuses
    });
    return true;
  }

  if (pathname === "/api/categories" && request.method === "POST") {
    const result = createCustomCategory(await readBody(request));
    if (result.error) {
      sendJson(response, 400, result);
      return true;
    }
    sendJson(response, result.duplicate ? 200 : 201, result);
    return true;
  }

  if (pathname === "/api/plaid/link-token" && request.method === "POST") {
    const body = await readBody(request);
    sendJson(response, 200, await createPlaidLinkToken(body.purpose === "investments" ? "investments" : "banking"));
    return true;
  }

  if (pathname === "/api/plaid/exchange-token" && request.method === "POST") {
    const body = await readBody(request);
    sendJson(response, 200, await exchangePlaidPublicToken(body.publicToken, body.metadata || {}));
    return true;
  }

  if (pathname === "/api/plaid/transactions/sync" && request.method === "POST") {
    sendJson(response, 200, await syncPlaidTransactions({ force: requestUrl.searchParams.get("force") === "1" }));
    return true;
  }

  if (pathname === "/api/plaid/transactions" && request.method === "GET") {
    sendJson(response, 200, {
      pending: listPlaidTransactions(),
      skipped: listSkippedPlaidTransactions()
    });
    return true;
  }

  const plaidReviewMatch = pathname.match(/^\/api\/plaid\/transactions\/(\d+)\/review$/);
  if (plaidReviewMatch && request.method === "POST") {
    const result = reviewPlaidTransaction(Number(plaidReviewMatch[1]), await readBody(request));
    if (!result) {
      sendJson(response, 404, { error: "Plaid transaction not found." });
      return true;
    }
    sendJson(response, 200, {
      ...result,
      spending: listLedger("spending"),
      income: listLedger("income"),
      pending: listPlaidTransactions(),
      skipped: listSkippedPlaidTransactions()
    });
    return true;
  }

  const plaidSkipMatch = pathname.match(/^\/api\/plaid\/transactions\/(\d+)\/skip$/);
  if (plaidSkipMatch && request.method === "POST") {
    const result = skipPlaidTransaction(Number(plaidSkipMatch[1]));
    if (!result) {
      sendJson(response, 404, { error: "Plaid transaction not found." });
      return true;
    }
    sendJson(response, 200, result);
    return true;
  }

  const plaidUnskipMatch = pathname.match(/^\/api\/plaid\/transactions\/(\d+)\/unskip$/);
  if (plaidUnskipMatch && request.method === "POST") {
    const result = unskipPlaidTransaction(Number(plaidUnskipMatch[1]));
    if (!result) {
      sendJson(response, 404, { error: "Plaid transaction not found." });
      return true;
    }
    sendJson(response, 200, result);
    return true;
  }

  if (pathname === "/api/budgets" && request.method === "GET") {
    sendJson(response, 200, { budgets: listBudgets() });
    return true;
  }

  if (pathname === "/api/budget-builder" && request.method === "GET") {
    sendJson(response, 200, { budgetBuilder: listBudgetBuilder() });
    return true;
  }

  if (pathname === "/api/budget-builder/starting-cash" && request.method === "PATCH") {
    const body = await readBody(request);
    setPortalMeta("budget_builder_starting_cash", body.startingCash || "");
    sendJson(response, 200, { budgetBuilder: listBudgetBuilder() });
    return true;
  }

  if (pathname === "/api/budget-builder/buckets" && request.method === "POST") {
    const body = await readBody(request);
    runSql(
      `INSERT INTO budget_builder_buckets (name, start_date, end_date)
       VALUES (
         ${sqlString(body.name || "")},
         ${sqlString(normalizeDate(body.startDate || ""))},
         ${sqlString(normalizeDate(body.endDate || ""))}
       );`
    );
    sendJson(response, 201, { budgetBuilder: listBudgetBuilder() });
    return true;
  }

  const builderBucketMatch = pathname.match(/^\/api\/budget-builder\/buckets\/(\d+)$/);
  if (builderBucketMatch && request.method === "PATCH") {
    const id = Number(builderBucketMatch[1]);
    const body = await readBody(request);
    runSql(
      `UPDATE budget_builder_buckets
       SET name = ${sqlString(body.name || "")},
           start_date = ${sqlString(normalizeDate(body.startDate || ""))},
           end_date = ${sqlString(normalizeDate(body.endDate || ""))}
       WHERE id = ${id};`
    );
    sendJson(response, 200, { budgetBuilder: listBudgetBuilder() });
    return true;
  }

  if (builderBucketMatch && request.method === "DELETE") {
    const id = Number(builderBucketMatch[1]);
    runSql(`DELETE FROM budget_builder_blocks WHERE bucket_id = ${id};`);
    runSql(`DELETE FROM budget_builder_buckets WHERE id = ${id};`);
    sendJson(response, 200, { budgetBuilder: listBudgetBuilder() });
    return true;
  }

  if (pathname === "/api/budget-builder/blocks" && request.method === "POST") {
    const body = await readBody(request);
    const type = body.type === "income" ? "income" : "expense";
    runSql(
      `INSERT INTO budget_builder_blocks (bucket_id, type, name, amount, category, due_date, repeat_rule, repeat_end_date, notes)
       VALUES (
         ${Number(body.bucketId)},
         ${sqlString(type)},
         ${sqlString(body.name || (type === "income" ? "Income" : "Expense"))},
         ${sqlString(body.amount || "")},
         ${sqlString(body.category || "")},
         ${sqlString(normalizeDate(body.dueDate || ""))},
         ${sqlString(["monthly", "biweekly", "weekly"].includes(body.repeatRule) ? body.repeatRule : "once")},
         ${sqlString(normalizeDate(body.repeatEndDate || ""))},
         ${sqlString(body.notes || "")}
       );`
    );
    sendJson(response, 201, { budgetBuilder: listBudgetBuilder() });
    return true;
  }

  const builderBlockMatch = pathname.match(/^\/api\/budget-builder\/blocks\/(\d+)$/);
  if (builderBlockMatch && request.method === "PATCH") {
    const id = Number(builderBlockMatch[1]);
    const body = await readBody(request);
    const updates = [];

    if (Object.hasOwn(body, "bucketId")) {
      updates.push(`bucket_id = ${Number(body.bucketId)}`);
    }
    if (Object.hasOwn(body, "type")) {
      updates.push(`type = ${sqlString(body.type === "income" ? "income" : "expense")}`);
    }
    if (Object.hasOwn(body, "name")) {
      updates.push(`name = ${sqlString(body.name || "")}`);
    }
    if (Object.hasOwn(body, "amount")) {
      updates.push(`amount = ${sqlString(body.amount || "")}`);
    }
    if (Object.hasOwn(body, "category")) {
      updates.push(`category = ${sqlString(body.category || "")}`);
    }
    if (Object.hasOwn(body, "dueDate")) {
      updates.push(`due_date = ${sqlString(normalizeDate(body.dueDate || ""))}`);
    }
    if (Object.hasOwn(body, "repeatRule")) {
      updates.push(`repeat_rule = ${sqlString(["monthly", "biweekly", "weekly"].includes(body.repeatRule) ? body.repeatRule : "once")}`);
    }
    if (Object.hasOwn(body, "repeatEndDate")) {
      updates.push(`repeat_end_date = ${sqlString(normalizeDate(body.repeatEndDate || ""))}`);
    }
    if (Object.hasOwn(body, "notes")) {
      updates.push(`notes = ${sqlString(body.notes || "")}`);
    }

    if (!updates.length) {
      sendJson(response, 400, { error: "No editable field provided." });
      return true;
    }

    runSql(`UPDATE budget_builder_blocks SET ${updates.join(", ")} WHERE id = ${id};`);
    sendJson(response, 200, { budgetBuilder: listBudgetBuilder() });
    return true;
  }

  if (builderBlockMatch && request.method === "DELETE") {
    runSql(`DELETE FROM budget_builder_blocks WHERE id = ${Number(builderBlockMatch[1])};`);
    sendJson(response, 200, { budgetBuilder: listBudgetBuilder() });
    return true;
  }

  if (pathname === "/api/debt/graduation-date" && request.method === "PATCH") {
    const body = await readBody(request);
    setPortalMeta("graduation_date", normalizeDate(body.graduationDate || ""));
    sendJson(response, 200, {
      graduationDate: getPortalMeta("graduation_date"),
      loans: listLoans()
    });
    return true;
  }

  if (pathname === "/api/loans" && request.method === "GET") {
    sendJson(response, 200, {
      loans: listLoans(),
      graduationDate: getPortalMeta("graduation_date")
    });
    return true;
  }

  if (pathname === "/api/loans" && request.method === "POST") {
    const body = await readBody(request);
    const subsidyType = body.subsidyType === "subsidized" ? "subsidized" : "unsubsidized";

    runSql(
      `INSERT INTO loans (name, issued_date, subsidy_type, interest_rate, principal)
       VALUES (
         ${sqlString(body.name || "")},
         ${sqlString(normalizeDate(body.issuedDate || ""))},
         ${sqlString(subsidyType)},
         ${sqlString(body.interestRate || "")},
         ${sqlString(body.principal || "")}
       );`
    );

    sendJson(response, 201, { loans: listLoans() });
    return true;
  }

  const loanItemMatch = pathname.match(/^\/api\/loans\/(\d+)$/);
  if (loanItemMatch && request.method === "PATCH") {
    const id = Number(loanItemMatch[1]);
    const body = await readBody(request);
    const updates = [];

    if (Object.hasOwn(body, "name")) {
      updates.push(`name = ${sqlString(body.name)}`);
    }
    if (Object.hasOwn(body, "issuedDate")) {
      updates.push(`issued_date = ${sqlString(normalizeDate(body.issuedDate))}`);
    }
    if (Object.hasOwn(body, "subsidyType")) {
      updates.push(`subsidy_type = ${sqlString(body.subsidyType === "subsidized" ? "subsidized" : "unsubsidized")}`);
    }
    if (Object.hasOwn(body, "interestRate")) {
      updates.push(`interest_rate = ${sqlString(body.interestRate)}`);
    }
    if (Object.hasOwn(body, "principal")) {
      updates.push(`principal = ${sqlString(body.principal)}`);
    }

    if (!updates.length) {
      sendJson(response, 400, { error: "No editable field provided." });
      return true;
    }

    runSql(`UPDATE loans SET ${updates.join(", ")} WHERE id = ${id};`);
    sendJson(response, 200, { loans: listLoans() });
    return true;
  }

  if (loanItemMatch && request.method === "DELETE") {
    const id = Number(loanItemMatch[1]);
    runSql(`DELETE FROM loans WHERE id = ${id};`);
    sendJson(response, 200, { loans: listLoans() });
    return true;
  }

  if (pathname === "/api/budgets" && request.method === "POST") {
    const body = await readBody(request);
    const categories = Array.isArray(body.categories) ? body.categories : [];

    runSql(
      `INSERT INTO budgets (start_date, end_date, required_income)
       VALUES (${sqlString(normalizeDate(body.startDate || ""))}, ${sqlString(normalizeDate(body.endDate || ""))}, ${sqlString(body.requiredIncome || "")});`
    );
    const budgetId = Number(runSql("SELECT id FROM budgets ORDER BY id DESC LIMIT 1;").trim());

    for (const category of categories) {
      if (!category.category && !category.amount) {
        continue;
      }
      runSql(
        `INSERT INTO budget_categories (budget_id, category, amount)
         VALUES (${budgetId}, ${sqlString(category.category || "Set Category")}, ${sqlString(category.amount || "")});`
      );
    }

    sendJson(response, 201, { budgets: listBudgets() });
    return true;
  }

  const budgetItemMatch = pathname.match(/^\/api\/budgets\/(\d+)$/);
  if (budgetItemMatch && request.method === "PATCH") {
    const id = Number(budgetItemMatch[1]);
    const body = await readBody(request);
    const categories = Array.isArray(body.categories) ? body.categories : [];

    runSql(
      `UPDATE budgets
       SET start_date = ${sqlString(normalizeDate(body.startDate || ""))},
           end_date = ${sqlString(normalizeDate(body.endDate || ""))},
           required_income = ${sqlString(body.requiredIncome || "")}
       WHERE id = ${id};`
    );
    runSql(`DELETE FROM budget_categories WHERE budget_id = ${id};`);

    for (const category of categories) {
      if (!category.category && !category.amount) {
        continue;
      }
      runSql(
        `INSERT INTO budget_categories (budget_id, category, amount)
         VALUES (${id}, ${sqlString(category.category || "Set Category")}, ${sqlString(category.amount || "")});`
      );
    }

    sendJson(response, 200, { budgets: listBudgets() });
    return true;
  }

  if (budgetItemMatch && request.method === "DELETE") {
    const id = Number(budgetItemMatch[1]);
    runSql(`DELETE FROM budget_categories WHERE budget_id = ${id};`);
    runSql(`DELETE FROM budgets WHERE id = ${id};`);
    sendJson(response, 200, { budgets: listBudgets() });
    return true;
  }

  const ledgerCollectionMatch = pathname.match(/^\/api\/(spending|income)$/);
  if (ledgerCollectionMatch && request.method === "GET") {
    const ledger = ledgerCollectionMatch[1];
    sendJson(response, 200, { [ledger]: listLedger(ledgers[ledger]) });
    return true;
  }

  if (ledgerCollectionMatch && request.method === "POST") {
    const ledger = ledgerCollectionMatch[1];
    const table = ledgers[ledger];

    if (!hasDefaultRow(table)) {
      runSql(
        `INSERT INTO ${table} (category, title, amount, date)
         VALUES ('Set Category', '', '', '');`
      );
    }

    sendJson(response, 201, { [ledger]: listLedger(table) });
    return true;
  }

  const ledgerItemMatch = pathname.match(/^\/api\/(spending|income)\/(\d+)$/);
  if (ledgerItemMatch && request.method === "PATCH") {
    const ledger = ledgerItemMatch[1];
    const table = ledgers[ledger];
    const id = Number(ledgerItemMatch[2]);
    const body = await readBody(request);
    const updates = [];

    if (Object.hasOwn(body, "category")) {
      updates.push(`category = ${sqlString(body.category)}`);
    }
    if (Object.hasOwn(body, "title")) {
      updates.push(`title = ${sqlString(body.title)}`);
    }
    if (Object.hasOwn(body, "amount")) {
      updates.push(`amount = ${sqlString(body.amount)}`);
    }
    if (Object.hasOwn(body, "date")) {
      updates.push(`date = ${sqlString(normalizeDate(body.date))}`);
    }

    if (!updates.length) {
      sendJson(response, 400, { error: "No editable field provided." });
      return true;
    }

    runSql(`UPDATE ${table} SET ${updates.join(", ")} WHERE id = ${id};`);
    sendJson(response, 200, { [ledger]: listLedger(table) });
    return true;
  }

  if (ledgerItemMatch && request.method === "DELETE") {
    const ledger = ledgerItemMatch[1];
    const table = ledgers[ledger];
    const id = Number(ledgerItemMatch[2]);
    runSql(`DELETE FROM ${table} WHERE id = ${id};`);
    sendJson(response, 200, { [ledger]: listLedger(table) });
    return true;
  }

  return false;
}

function sendStatic(request, response) {
  const requestPath = new URL(request.url, `http://${request.headers.host}`).pathname;
  // Local course navigation is optional and never required by a fresh checkout.
  if (requestPath === "/local-classes.js" && !existsSync(join(publicDir, "local-classes.js"))) {
    response.writeHead(200, { "content-type": mimeTypes[".js"] });
    response.end("// No local course navigation configured.\n");
    return;
  }
  const vendorFile = vendorFiles[requestPath];
  if (vendorFile) {
    if (!existsSync(vendorFile)) {
      response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      response.end("Not found");
      return;
    }
    response.writeHead(200, { "content-type": mimeTypes[".js"] });
    createReadStream(vendorFile).pipe(response);
    return;
  }

  const safePath = normalize(requestPath === "/" ? "/index.html" : requestPath).replace(/^(\.\.[/\\])+/, "");
  const filePath = join(publicDir, safePath);

  if (!filePath.startsWith(publicDir) || !existsSync(filePath)) {
    response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    response.end("Not found");
    return;
  }

  response.writeHead(200, { "content-type": mimeTypes[extname(filePath)] || "application/octet-stream" });
  createReadStream(filePath).pipe(response);
}

initDatabase();
normalizeExistingDates();
// A process restart is not evidence that an external submission failed.
runSql(`UPDATE work_application_runs SET status = CASE WHEN status = 'submitting' THEN 'submission_unknown' ELSE 'blocked' END,
  cli_status = 'interrupted', current_step = 'Interrupted by server restart',
  review_reason = CASE WHEN status = 'submitting' THEN 'Check the employer portal for a receipt before retrying.' ELSE 'Resume this run to continue from its saved checkpoint.' END,
  updated_at = CURRENT_TIMESTAMP WHERE status IN ('discovering','tailoring','ready','running','submitting');`);
const agentScheduler = setInterval(async () => {
  if (process.env.LIFEPANE_AGENT_PAUSED === '1') return;
  await runAutopilotTick();
  if (activeBrowserRuns.size) return;
  const next = runSql(`SELECT id FROM work_application_runs WHERE status IN ('ready','discovering') ORDER BY id LIMIT 1;`).trim();
  if (next) ensureBrowserAgent(Number(next));
}, 1500);
agentScheduler.unref();

const server = createServer(async (request, response) => {
  try {
    if (request.url.startsWith('/api/')) {
      const host = request.headers.host || '';
      if (!['127.0.0.1', 'localhost'].includes(host.split(':')[0])) { sendJson(response, 403, { error: 'Local requests only.' }); return; }
      if (request.headers.origin && ![`http://127.0.0.1:${port}`, `http://localhost:${port}`].includes(request.headers.origin)) {
        sendJson(response, 403, { error: 'Cross-origin API requests are not allowed.' }); return;
      }
      if (/\/runs\/\d+\/(checkpoint|discovery|draft-answers|navigation-plan|account|preview)(?:\?|$)/.test(request.url) && request.method === 'POST' && request.headers['x-lifepane-worker'] !== workerToken) {
        sendJson(response, 403, { error: 'Worker authentication required.' }); return;
      }
    }
    if (await handleApi(request, response)) {
      return;
    }

    sendStatic(request, response);
  } catch (error) {
    sendJson(response, 500, { error: error.message });
    return;
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`Lifepane running at http://127.0.0.1:${port}`);
  console.log(`SQLite database: ${dbPath}`);
});

function shutdown() {
  clearInterval(agentScheduler);
  stopAutopilotWakeLock();
  for (const child of [...activeBrowserRuns.values(), ...activeCodexRuns.values()]) child.kill('SIGTERM');
  server.close(() => {
    process.exit(0);
  });

  setTimeout(() => {
    process.exit(0);
  }, 5_000).unref();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
