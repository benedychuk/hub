/**
 * Палітра бренду для місць, де немає globals.css (HTML-рядки сторінок-переходів, листи).
 * Значення — копія токенів із :root у src/app/globals.css; scripts/check-colors.mjs звіряє їх і падає, якщо розійдуться.
 */
export const BRAND = {
  paper: "#FAF7F2", white: "#FFFFFF", ink: "#211B15", inkSoft: "#3C342B", muted: "#5F554A", mutedLight: "#8A7D6D",
  line: "#E7DDD1", underline: "#E0C9B8", accent: "#D90F0F", accentDeep: "#5C0505",
} as const;
