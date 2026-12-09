/**
 * Helpers for keeping personal data out of logs, error reports and fixtures
 * shown in docs. They are deliberately lossy: the result is meant for a human
 * to recognise ("which account was that?"), not to look anything up.
 */

const EMAIL_PATTERN = /([A-Za-z0-9._%+-]+)@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;

/** `marta.admin@acme-cloud.example` → `m***@acme-cloud.example`. Anything that is not an email becomes `***`. */
export function maskEmail(email: string): string {
  const trimmed = email.trim();
  const at = trimmed.lastIndexOf("@");
  if (at < 1 || at === trimmed.length - 1) return "***";
  return `${trimmed[0]}***@${trimmed.slice(at + 1).toLowerCase()}`;
}

/** `Marta Ruiz` → `M. R.`; keeps initials only. */
export function maskName(name: string): string {
  const initials = name
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((part) => `${part[0]!.toUpperCase()}.`);
  return initials.length > 0 ? initials.join(" ") : "***";
}

/** Masks every email address inside free text, such as an error message or stack trace. */
export function redactEmails(text: string): string {
  return text.replace(EMAIL_PATTERN, (_match, local: string, domain: string) => `${local[0]}***@${domain.toLowerCase()}`);
}

const PHONE_PATTERN = /(?<![\w+])\+?\d(?:[\s().-]*\d){6,14}(?!\w)/g;
const CARD_CANDIDATE = /(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g;

function passesLuhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    let digit = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }
  return sum % 10 === 0;
}

/**
 * Replaces email addresses, card-like numbers (13–19 digits passing the Luhn
 * check, spaces or dashes allowed) and phone-like numbers (7–15 digits) with
 * `[email]`, `[card]` and `[phone]`. Used on ticket text before it reaches an
 * AI provider; the provider never needs them to triage.
 */
export function maskPii(text: string): string {
  return text
    .replace(EMAIL_PATTERN, "[email]")
    .replace(CARD_CANDIDATE, (match) => {
      const digits = match.replace(/\D/g, "");
      return digits.length >= 13 && digits.length <= 19 && passesLuhn(digits) ? "[card]" : match;
    })
    .replace(PHONE_PATTERN, "[phone]");
}
