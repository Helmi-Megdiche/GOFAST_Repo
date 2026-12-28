import { Inter, JetBrains_Mono, Noto_Sans_Arabic, Poppins } from "next/font/google";
import localFont from "next/font/local";

// Each font exposes a CSS variable that packages/ui/src/styles/base.css reads.
// Under dir="rtl" the UI and display stacks put Noto Sans Arabic first (base.css).

// `subsets` and `preload` only choose which files the page asks for at once. The other subsets (Latin Extended,
// Cyrillic...) stay declared: the browser fetches one when a page shows a character of it.
// A size test (e2e/size-budget.spec.ts) fails when a page loads a font file its text does not use.

/** Display: headings, numbers. */
const poppins = Poppins({
  subsets: ["latin"],
  weight: ["600", "700"],
  variable: "--font-poppins",
  display: "swap",
});

/**
 * The slanted headlines, true italics of the same family ("Poppins"): the three calls add up under
 * --font-poppins. 700 opens the home page and the main public pages.
 */
const poppinsItalic = Poppins({
  subsets: ["latin"],
  weight: "700",
  style: "italic",
  variable: "--font-poppins",
  display: "swap",
});

/** 800 italic: the offer names lower on the home page, so not preloaded. */
const poppinsOffers = Poppins({
  subsets: ["latin"],
  weight: "800",
  style: "italic",
  variable: "--font-poppins",
  display: "swap",
  preload: false,
});

/** UI text. Variable font. */
const inter = Inter({
  subsets: ["latin"],
  variable: "--font-inter",
  display: "swap",
});

/** Codes and tracking numbers. Not preloaded: few pages open with one. */
const jetbrainsMono = JetBrains_Mono({
  subsets: ["latin"],
  variable: "--font-jetbrains-mono",
  display: "swap",
  preload: false,
});

/** Arabic. Not preloaded: French pages never need it, the browser fetches it on first Arabic glyph. */
const notoSansArabic = Noto_Sans_Arabic({
  subsets: ["arabic"],
  variable: "--font-arabic",
  display: "swap",
  preload: false,
});

/**
 * Only the letters of "عربي", for the language switcher of the French and English pages, which would otherwise
 * fetch the whole Arabic file (163 KB) for one word. How it was made: font-files/README.md.
 */
const arabicSwitcher = localFont({
  src: "./font-files/noto-sans-arabic-switcher.woff2",
  weight: "100 900",
  variable: "--font-arabic-switcher",
  display: "swap",
  preload: false,
  adjustFontFallback: false,
});

export const fontVariables = [
  poppins.variable,
  poppinsItalic.variable,
  poppinsOffers.variable,
  inter.variable,
  jetbrainsMono.variable,
  notoSansArabic.variable,
  arabicSwitcher.variable,
].join(" ");
