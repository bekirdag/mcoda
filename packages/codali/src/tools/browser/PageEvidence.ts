/** Authentication gates and bot challenges can return HTTP 200 while
 * withholding the requested page. Match the gate, not discussion of a login. */
export function documentWithheld(url: unknown, title: unknown, content: unknown): boolean {
  const gate = /^(?:(?:403\s*[-:]?\s*)?(?:access denied|forbidden)|just a moment|checking your browser|(?:please )?verify (?:that )?you are human|security (?:check|checkpoint)|request blocked|captcha|log[ -]?in|sign in)(?:\s+(?:to (?:your (?:account|workspace)|continue|proceed)|before (?:continuing|accessing)))?\s*[.!…]*(?:\s*[|–—-].*)?$/i;
  const first = String(content ?? "").trim().split(/\r?\n/, 1)[0].replace(/^- heading "(.*?)" \[level=\d\]$/, "$1");
  if (gate.test(String(title ?? "").trim()) || gate.test(first)) return true;
  if (/^(?:access denied[.!:]?\s+you (?:do not|don't) have permission|please verify (?:that )?you are human|checking your browser before accessing|enable javascript and cookies to continue)\b/i.test(first)) return true;
  try {
    const path = new URL(String(url)).pathname;
    return /\/(?:log-?in|sign-?in|challenge|captcha)(?:\/|$)/i.test(path) &&
      /\b(?:enter (?:your |an? )?(?:email|password)|(?:sign in|log in|authenticate) to (?:continue|view|access)|verify (?:that )?you are human)\b/i.test(String(content ?? "").slice(0, 2000));
  } catch { return false; }
}
