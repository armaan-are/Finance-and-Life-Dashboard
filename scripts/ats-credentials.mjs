import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';

export const serviceFor = host => `Lifepane ATS - ${String(host).replace(/[^a-z0-9.-]/gi, '').slice(0, 120)}`;
export function savedCredential(host, email) {
  if (!host || !email || process.platform !== 'darwin') return '';
  try {
    return execFileSync('/usr/bin/security', ['find-generic-password', '-w', '-s', serviceFor(host), '-a', email], {
      encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
  } catch { return ''; }
}
export function credentialFor(host, email) {
  if (process.env.LIFEPANE_TEST_PASSWORD) return process.env.LIFEPANE_TEST_PASSWORD;
  if (!host || !email || process.platform !== 'darwin') throw new Error('Account credentials need manual setup.');
  const service = serviceFor(host);
  const saved = savedCredential(host, email);
  if (saved) return saved;
  try {
    const password = `${randomBytes(18).toString('base64url')}!Aa7`;
    execFileSync('/usr/bin/security', ['add-generic-password', '-U', '-s', service, '-a', email, '-w', password], {
      timeout: 5000, stdio: 'ignore'
    });
    return password;
  } catch { throw new Error('Could not save the ATS password in macOS Keychain.'); }
}
