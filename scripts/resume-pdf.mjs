import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, readFileSync, writeFileSync, copyFileSync, rmSync, mkdtempSync } from 'node:fs';
import { dirname, join } from 'node:path';
const execute = promisify(execFile);
export function compilerPath() {
  return [process.env.LIFEPANE_TECTONIC_PATH, '/opt/homebrew/bin/tectonic', '/usr/local/bin/tectonic'].find(p => p && existsSync(p)) || '';
}
export async function compilePdf(texPath) {
  const compiler = compilerPath();
  if (!compiler) throw new Error('Install Tectonic to compile resume PDFs.');
  const scratch = mkdtempSync(join(dirname(texPath), '.compile-'));
  const output = texPath.replace(/\.tex$/i, '.pdf');
  try {
    const latex = readFileSync(texPath, 'utf8').replace(/^\\input\{glyphtounicode\}\s*$/m, '').replace(/^\\pdfgentounicode=1\s*$/m, '');
    writeFileSync(join(scratch, 'resume.tex'), latex, { mode: 0o600 });
    await execute(compiler, ['--untrusted', '--color', 'never', '--outdir', scratch, join(scratch, 'resume.tex')], {
      cwd: scratch, timeout: 120000, maxBuffer: 4 * 1024 * 1024
    });
    const pdf = readFileSync(join(scratch, 'resume.pdf'));
    if (!pdf.subarray(0, 5).equals(Buffer.from('%PDF-')) || pdf.length < 1000) throw new Error('Invalid PDF output.');
    copyFileSync(join(scratch, 'resume.pdf'), output);
    return output;
  } catch (error) { throw new Error(`PDF compilation failed: ${String(error.stderr || error.message).slice(-1800)}`); }
  finally { rmSync(scratch, { recursive: true, force: true }); }
}
