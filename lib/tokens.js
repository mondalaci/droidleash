// Token extraction: pull the one-time code out of an SMS.
// Heuristics tuned to reject the things that look like codes but aren't:
// forint amounts, phone numbers, postal codes, and bank names like "OTP".

const KEYWORD = /(k[óo]d\w*|code|pin\b|token|azonos[íi]t\w*|jelsz\w*|verif\w*|verify|otp\b|egyszeri|bel[ée]p[ée]si|meger[őo]s[íi]t\w*|password)/i;
const CURRENCY = /^\s*(ft|forint|huf|eur|usd|%|,-)/i;
const PHONEISH = /^(\+?36|06)\d{6,}$/;

const PATTERNS = [
  { kind: "gcode", re: /\bG-(\d{5,7})\b/g },
  { kind: "prefixed", re: /\b([A-Z]{2,4})-?(\d{4,7})\b/g },
  { kind: "grouped", re: /\b(\d{3})[ -](\d{3})\b/g },
  { kind: "plain", re: /(?<![\d.,])(\d{4,8})(?!\d)/g },
  { kind: "alnum", re: /\b([A-Z0-9]{5,8})\b/g },
];

const digitsOf = (s) => s.replace(/\D/g, "");

function extractToken(text) {
  if (!text) return null;
  let best = null;

  for (const { kind, re } of PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      const raw = m[0];
      if (CURRENCY.test(text.slice(m.index + raw.length, m.index + raw.length + 12))) continue;

      const digits = digitsOf(raw);
      if (!digits || PHONEISH.test(digits) || digits.length > 8) continue;
      if (kind === "alnum" && !(/\d/.test(raw) && /[A-Z]/.test(raw))) continue;
      if (kind === "prefixed" && !/\d{4,7}$/.test(raw)) continue;

      const base = {
        gcode: 260, prefixed: 240, grouped: 170,
        plain: digits.length >= 5 ? 150 : 45, alnum: 160,
      }[kind];

      let score = base;
      if (digits.length === 6) score += 60;
      else if (digits.length === 5 || digits.length === 7) score += 30;

      const near = text.slice(Math.max(0, m.index - 45), m.index + 45);
      if (KEYWORD.test(near)) score += 400;

      score += Math.floor(30 * (m.index / Math.max(1, text.length)));

      // numeric tokens are matched on digits, alphanumeric ones keep their letters
      const normalised = (kind === "gcode" || kind === "prefixed") ? digits
        : raw.replace(/[^\w]/g, "").toUpperCase();

      if (!best || score > best.score) best = { score, display: raw.trim(), code: normalised };
    }
  }

  return best && best.score >= 90 ? { display: best.display, code: best.code } : null;
}

module.exports = { extractToken };
