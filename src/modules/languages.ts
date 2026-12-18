export const supportedLanguages = ['en-IN', 'hi-IN', 'bn-IN', 'ta-IN', 'te-IN', 'mr-IN'] as const;
export type Language = (typeof supportedLanguages)[number];

export function languageOrFallback(
  preferred: string | null | undefined,
  campaignDefault: Language,
): {
  language: Language;
  fallbackReason?: string;
} {
  if (preferred && (supportedLanguages as readonly string[]).includes(preferred))
    return { language: preferred as Language };
  if (preferred)
    return { language: campaignDefault, fallbackReason: 'unsupported_lead_preference' };
  return { language: campaignDefault, fallbackReason: 'missing_lead_preference' };
}
