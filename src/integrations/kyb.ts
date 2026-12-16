// Business checks (KYB). Resumix checks the GSTIN's shape and check digit for free.
// A paid GST lookup can be plugged in later through KybProvider; none is wired in yet,
// because the vendor and its keys are the founder's choice.

const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** GSTIN check digit (15th character): mod 36 over the first 14, factors 1 and 2 alternating. */
export function gstinCheckDigit(first14: string): string | null {
  if (first14.length !== 14) return null;
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const v = ALPHABET.indexOf(first14[i]);
    if (v < 0) return null;
    const p = v * (i % 2 ? 2 : 1);
    sum += Math.floor(p / 36) + (p % 36);
  }
  return ALPHABET[(36 - (sum % 36)) % 36];
}

/** True when the last character of a 15-character GSTIN matches its check digit. */
export function gstinChecksumOk(gstin: string): boolean {
  const g = gstin.trim().toUpperCase();
  return g.length === 15 && gstinCheckDigit(g.slice(0, 14)) === g[14];
}

/** Udyam (MSME) registration number, e.g. UDYAM-TN-02-0012345. */
export const UDYAM_RE = /\bUDYAM-[A-Z]{2}-\d{2}-\d{7}\b/i;
export function findUdyam(text: string | null | undefined): string | null {
  const m = text ? UDYAM_RE.exec(text) : null;
  return m ? m[0].toUpperCase() : null;
}

export type KybCheck = { status: 'active' | 'inactive' | 'not_found' | 'error'; legalName?: string; tradeName?: string };
export interface KybProvider {
  name: string;
  checkGstin(gstin: string): Promise<KybCheck>;
}

const NOISE = new Set(['m', 's', 'ms', 'the', 'and', 'pvt', 'private', 'ltd', 'limited', 'llp', 'co', 'company', 'india', 'enterprises', 'enterprise', 'traders']);
function words(name: string): string[] {
  return name.toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter((w) => w && !NOISE.has(w));
}

/** Loose match between the name the employer typed and the name on the GST record. */
export function namesMatch(given: string, onRecord: string | undefined): boolean {
  if (!onRecord) return false;
  const a = words(given), b = new Set(words(onRecord));
  if (!a.length || !b.size) return false;
  const hits = a.filter((w) => b.has(w)).length;
  return hits / a.length >= 0.6;
}
