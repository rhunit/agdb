// Google returns a review that isn't in the profile's language as one
// string with its machine translation, in either order:
//   "(Translated by Google) <translation>\n\n(Original)\n<original>"
//   "<original>\n\n(Translated by Google)\n<translation>"
// (or the Dutch labels). Kept in sync with app/src/lib/reviewText.ts.

const TRANSLATION_FIRST =
  /^\((?:Translated by Google|Vertaald door Google)\)\s*([\s\S]*?)\s*\((?:Original|Origineel)\)\s*([\s\S]*)$/i;
const ORIGINAL_FIRST = /^([\s\S]*?)\s*\((?:Translated by Google|Vertaald door Google)\)\s*([\s\S]*)$/i;

export interface SplitReviewText {
  /** What the reviewer actually wrote. Empty for a stars-only review. */
  original: string;
  /** Google's machine translation, or null when there is none. */
  translation: string | null;
}

export function splitReviewText(text: string): SplitReviewText {
  const trimmed = text.trim();
  const first = trimmed.match(TRANSLATION_FIRST);
  if (first) return { original: first[2].trim(), translation: first[1].trim() || null };
  const after = trimmed.match(ORIGINAL_FIRST);
  if (after && after[1].trim()) return { original: after[1].trim(), translation: after[2].trim() || null };
  return { original: trimmed, translation: null };
}
