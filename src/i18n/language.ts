export type Language = 'ar' | 'en';

export const LANGUAGE_HEADER = 'x-app-language';

/** Older app versions and the admin panel send nothing; their texts must stay as they were. */
export function readLanguage(value: unknown): Language | undefined {
  return value === 'ar' || value === 'en' ? value : undefined;
}
