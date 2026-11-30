export type ClassValue = string | false | null | undefined;

/**
 * Concatenates class names cleanly without requiring third-party runtime dependencies.
 * Portable across Vite, Next.js, and any React environment.
 */
export function cn(...classes: ClassValue[]): string {
  return classes.filter((value): value is string => typeof value === 'string' && value.length > 0).join(' ');
}
