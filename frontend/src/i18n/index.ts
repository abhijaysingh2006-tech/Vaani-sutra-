import en from "./en.json";
import hi from "./hi.json";
import kn from "./kn.json";
import ta from "./ta.json";
import te from "./te.json";
import mr from "./mr.json";
import type { LanguageCode } from "../types";

export type TranslationDict = typeof en;

export const TRANSLATIONS: Record<LanguageCode, TranslationDict> = {
  en,
  hi,
  kn,
  ta,
  te,
  mr,
};

export const LANGUAGE_LIST: { code: LanguageCode; label: string; native: string }[] = [
  { code: "en", label: "English", native: "English" },
  { code: "hi", label: "Hindi", native: "हिन्दी" },
  { code: "kn", label: "Kannada", native: "ಕನ್ನಡ" },
  { code: "ta", label: "Tamil", native: "தமிழ்" },
  { code: "te", label: "Telugu", native: "తెలుగు" },
  { code: "mr", label: "Marathi", native: "मराठी" },
];
