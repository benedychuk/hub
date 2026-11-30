// Перевірка палітри бренду (docs/DESIGN.md §2): падає, якщо в коді колір поза токенами.
// Запускається в `npm run lint` і перед збіркою (`npm run build`), тож деплой із чужим кольором не пройде.
// Правила: усі кольори — CSS-змінні з :root у src/app/globals.css; там рівно палітра бренду; ніде немає HEX/RGB/HSL,
// стандартних кольорів Tailwind (gray-*, red-*, …) і назв кольорів (black, white, red…). Виняток — рядок із «check-colors: allow»
// (прев’ю кольорів Telegram) і src/lib/brand.ts (копія палітри для HTML без CSS — звіряється з :root).
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = process.cwd();
const PALETTE = {
  "--color-paper": "#FAF7F2", "--color-white": "#FFFFFF", "--color-ink": "#211B15", "--color-ink-soft": "#3C342B", "--color-muted": "#5F554A",
  "--color-muted-light": "#8A7D6D", "--color-line": "#E7DDD1", "--color-underline": "#E0C9B8", "--color-accent": "#D90F0F", "--color-accent-deep": "#5C0505",
  "--color-positive": "#2B7A3D", // поза палітрою сайту: зелений для позитивних змін (власник 2026-11-30)
};
// тінь картки (власник 2026-11-30: м’якша за ТЗ); лише ink-колір
const SHADOW = "0 1px 2px rgba(33, 27, 21, .04), 0 12px 32px -20px rgba(33, 27, 21, .18)";
const COLOR_RE = /#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklch|oklab)\(/g;
const TW_RE = /\b(?:bg|text|border|from|to|via|ring|fill|stroke|outline|decoration|divide|placeholder|caret|accent|shadow)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|black|white)(?:-\d{2,3})?\b/g;
const NAMED_RE = /(?:^|[\s:,(])(?:black|white|red|green|blue|gray|grey|orange|yellow|purple|pink|brown|silver|navy|maroon)(?=\s*[;,)}!]|\s*$)/;
const errors = [];
const err = (file, line, msg) => errors.push(`${relative(ROOT, file)}:${line}: ${msg}`);

// 1) globals.css: токени в першому :root — рівно палітра; поза ним — жодних літералів кольору
const cssFile = join(ROOT, "src/app/globals.css");
const css = readFileSync(cssFile, "utf8");
const rs = css.indexOf(":root {"), re = css.indexOf("}", rs);
const root = css.slice(rs, re);
for (const [k, v] of Object.entries(PALETTE)) {
  const m = root.match(new RegExp(`${k}:\\s*([^;]+);`));
  if (!m) err(cssFile, 1, `немає токена ${k}`); else if (m[1].trim().toUpperCase() !== v) err(cssFile, 1, `${k} = ${m[1].trim()}, має бути ${v}`);
}
const shadow = root.match(/--shadow-card:\s*([^;]+);/)?.[1].trim();
if (shadow !== SHADOW) err(cssFile, 1, `--shadow-card = ${shadow}, має бути ${SHADOW}`);
// у :root літерали дозволені лише в рядках палітри й --shadow-card
root.split("\n").forEach((l, i) => { l = l.replace(/\/\*.*?\*\//g, ""); if (COLOR_RE.test(l) && !/--color-[a-z-]+:|--shadow-card:/.test(l)) err(cssFile, i + 1, `колір поза палітрою в :root: ${l.trim()}`); COLOR_RE.lastIndex = 0; });
const before = css.slice(0, rs).split("\n").length;
css.split("\n").forEach((l, i) => {
  const ln = i + 1; const inRoot = ln >= before && ln <= before + root.split("\n").length - 1;
  if (inRoot) return;
  const code = l.replace(/\/\*.*?\*\//g, "");
  if (COLOR_RE.test(code)) err(cssFile, ln, `літерал кольору: ${l.trim().slice(0, 120)}`); COLOR_RE.lastIndex = 0;
  if (NAMED_RE.test(code.replace(/white-space|var\([^)]*\)/g, ""))) err(cssFile, ln, `назва кольору: ${l.trim().slice(0, 120)}`);
});

// 2) код: src/**/*.{ts,tsx,css}
const walk = (d) => readdirSync(d).flatMap((f) => { const p = join(d, f); return statSync(p).isDirectory() ? walk(p) : [p]; });
for (const file of walk(join(ROOT, "src")).filter((f) => /\.(tsx?|css)$/.test(f) && !f.endsWith("globals.css"))) {
  if (file.endsWith(join("lib", "brand.ts"))) continue;
  readFileSync(file, "utf8").split("\n").forEach((l, i) => {
    if (l.includes("check-colors: allow")) return;
    const code = l.replace(/\/\/.*$/, "");
    const hex = code.match(/#[0-9a-fA-F]{3,8}\b/g)?.filter((h) => !/^#[0-9]+$/.test(h) || h.length > 4);
    if (hex?.length && /["'`]\s*#|:\s*#|=\s*["']#|\(#|,\s*#/.test(code)) err(file, i + 1, `HEX-колір ${hex.join(", ")}`);
    if (/\b(?:rgba?|hsla?)\(\s*\d/.test(code)) err(file, i + 1, "RGB/HSL-колір");
    const tw = code.match(TW_RE); if (tw) err(file, i + 1, `колір Tailwind поза палітрою: ${tw.join(", ")}`);
  });
}

// 2б) SVG у src (іконка): HEX лише з палітри
for (const file of walk(join(ROOT, "src")).filter((f) => f.endsWith(".svg"))) {
  for (const h of readFileSync(file, "utf8").match(/#[0-9a-fA-F]{3,8}\b/g) ?? []) if (!Object.values(PALETTE).includes(h.toUpperCase())) err(file, 1, `колір поза палітрою в SVG: ${h}`);
}

// 3) brand.ts = :root
const brand = readFileSync(join(ROOT, "src/lib/brand.ts"), "utf8");
const pairs = { paper: "--color-paper", white: "--color-white", ink: "--color-ink", inkSoft: "--color-ink-soft", muted: "--color-muted", mutedLight: "--color-muted-light", line: "--color-line", underline: "--color-underline", accent: "--color-accent", accentDeep: "--color-accent-deep" };
for (const [k, tok] of Object.entries(pairs)) {
  const v = brand.match(new RegExp(`\\b${k}:\\s*"([^"]+)"`))?.[1];
  if (v?.toUpperCase() !== PALETTE[tok]) err(join(ROOT, "src/lib/brand.ts"), 1, `BRAND.${k} = ${v}, має бути ${PALETTE[tok]} (${tok})`);
}

if (errors.length) { console.error(`Кольори поза палітрою бренду (${errors.length}):\n` + errors.join("\n")); process.exit(1); }
console.log("check-colors: палітра бренду дотримана");
