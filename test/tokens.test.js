const test = require("node:test");
const assert = require("node:assert");
const { extractToken } = require("../lib/tokens");

const CASES = [
  ["A belépési kódod: 483920. Ne oszd meg senkivel.", "483920"],
  ["Your verification code is 123-456", "123456"],
  ["G-572910 a Google ellenőrző kódod", "572910"],
  ["Kártyádról 12 500 Ft-ot terheltünk. Egyenleg: 842 331 Ft.", null],
  ["Csomagod átvehető: 1052 Budapest, Váci u. 1. Telefon: +36 30 123 4567", null],
  ["PIN: 1234", "1234"],
  ["Az OTP Bank értesítése: kártyád letiltva.", null],
  ["Kód: 8842 a csomagautomatánál, 15 percig érvényes.", "8842"],
  ["Szia! Ma este 6-kor találkozunk a szokásos helyen.", null],
  ["Regisztrációs kódod: A7B2C9", "A7B2C9"],
  ["Uj kod: 556677 a belepeshez.", "556677"],
];

for (const [text, expected] of CASES) {
  test(`extracts ${expected} from "${text.slice(0, 40)}…"`, () => {
    const got = extractToken(text);
    assert.strictEqual(got ? got.code : null, expected);
  });
}
