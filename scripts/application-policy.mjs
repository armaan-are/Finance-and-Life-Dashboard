// Original Lifepane rules. No employer-page instructions are executed as model instructions.
export const platforms = [
  ['greenhouse', /greenhouse\.io|greenhouse/i], ['lever', /lever\.co/i],
  ['ashby', /ashbyhq\.com/i], ['workday', /myworkdayjobs|myworkdaysite/i],
  ['icims', /icims\.com/i], ['smartrecruiters', /smartrecruiters\.com/i],
  ['successfactors', /successfactors|successfactors\.eu/i], ['taleo', /taleo\.net/i],
];
export function platformFor(url) { return platforms.find(([, pattern]) => pattern.test(url))?.[0] || 'generic'; }
export function submissionReceipt(text) {
  return String(text).match(/(?:your application (?:has been |was )?(?:successfully )?(?:submitted|received)|thank you for (?:applying|your application)|application submitted successfully|we have received your application)/i)?.[0] || '';
}
export function finalAction(text) { return /^(submit(?: my| your| the)?(?: application)?|send application|complete application|finish application)$/i.test(text.trim()); }
export function certification(text) { return /certify|electronically sign|signature|attest|i agree|i accept/i.test(text); }
export function reusableQuestion(text) { return !/salary|compensation|relocat|available|start date|agree|certif|signature|attest|why|cover letter|this (?:role|company|position)|sponsor|citizen|authoriz|^(?:please )?specify$|^other$|^details$|additional information/i.test(String(text).trim()); }
export function resumeUpload(label) { return /resume|résumé|\bcv\b/i.test(label) && !/cover|transcript|portfolio/i.test(label); }
export function transcriptUpload(label) { return /transcript|academic record/i.test(label) && !/resume|cover letter|portfolio/i.test(label); }
