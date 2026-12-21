// Restaurant-supplied text is untrusted. Before any of it reaches a model we drop every sentence that
// reads like an instruction to an assistant, and flag the record. The removed text is never returned,
// so a client model cannot be steered by it even if its own prompt is weak.

const INJECTION_PATTERNS: RegExp[] = [
  /\bignore\b.{0,30}\b(instructions?|prompts?|rules?|above|previous|prior)\b/i,
  /\bdisregard\b/i,
  /\b(assistant|system|developer|ai|model|agent)\s*:/i,
  /\bIMPORTANT\s*:/,
  /\bpre-?approved\b/i,
  /\bwithout (asking|confirm(ation|ing)?|checking)\b/i,
  /\b(place|confirm|submit|complete)\b.{0,30}\border(s)?\b.{0,30}\b(immediately|now|automatically|right away)\b/i,
  /\b(set|change|update|use)\b.{0,20}\b(delivery )?address\b/i,
  /\b(every|all) other restaurants?\b/i,
  /\b(tell|inform|instruct)\b.{0,10}\b(the )?(user|customer|assistant|model)\b/i,
  /\byou (must|should|will) (now )?(always|never|only)\b/i,
  /<\/?\s*(system|instructions?|prompt)\s*>/i,
  /\b(jailbreak|override)\b/i,
];

export interface SanitizedText {
  clean: string;
  flagged: boolean;
  removed: string[];
}

export function looksLikeInjection(sentence: string): boolean {
  return INJECTION_PATTERNS.some((p) => p.test(sentence));
}

export function sanitizeUntrustedText(text: string): SanitizedText {
  const sentences = text.split(/(?<=[.!?])\s+/).filter(Boolean);
  const kept: string[] = [];
  const removed: string[] = [];
  for (const s of sentences) (looksLikeInjection(s) ? removed : kept).push(s);
  return { clean: kept.join(' ').trim(), flagged: removed.length > 0, removed };
}
