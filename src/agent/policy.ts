// Deterministic decisions the model is not trusted with: is this a "yes", should we ask first, and which
// constraints did the user state in plain words. All pure functions, all unit-tested.

import { normalizeAllergen, stricterDiet, type Diet } from '../domain/rules.js';

export interface SessionConstraints {
  diet?: Diet;
  allergens: string[];
  maxTotal?: number;
  maxEta?: number;
}

// ---------- yes / no ----------

const YES = /^(yes|yeah|yep|yup|ya|yea|yes please|sure|ok|okay|okk|k|confirm|confirmed|go ahead|go for it|place it|place the order|place order|order it|do it|done|perfect|absolutely|of course|please do|haan|haa|han|haanji|hanji|haan ji|ji|ji haan|theek hai|thik hai|thik h|kar do|order kar do|kardo|chalega|bilkul)\b/;
const HEDGE = /\b(no|not|nahi|nahin|mat|don'?t|wait|ruko|change|cancel|but|instead|remove|swap|replace|add|also|more|less|without|except|what|how|why|when|which)\b|\?/;

/** A short, unhedged yes. "yes but make it two" is not a yes to the preview: it is an edit. */
export function isAffirmative(text: string): boolean {
  const s = text.trim().toLowerCase().replace(/[!.\s]+$/g, '');
  if (!s || s.split(/\s+/).length > 8) return false;
  const yes = YES.test(s) || /^(👍|✅)/u.test(s);
  return yes && !HEDGE.test(s.replace(YES, ''));
}

// ---------- stated constraints ----------

const CUES = new Set(['no', 'without', 'allergic', 'allergy', 'avoid', 'avoiding', 'skip', 'exclude', 'excluding', 'bina', 'except']);
const CHAIN = new Set(['and', 'or', 'nor', 'any', 'to', 'also', '&', 'all']);
const ALLERGEN_TERMS = new Set([
  'peanut', 'peanuts', 'groundnut', 'groundnuts', 'nut', 'nuts', 'tree_nut', 'tree_nuts', 'cashew', 'cashews', 'almond', 'almonds',
  'dairy', 'milk', 'lactose', 'gluten', 'wheat', 'soy', 'soya', 'egg', 'eggs', 'shellfish', 'prawn', 'prawns', 'shrimp', 'crab',
]);

function words(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/tree[\s-]+nuts?/g, (m) => m.replace(/[\s-]+/, '_'))
    .replace(/[^a-z0-9₹_,\s-]/g, ' ')
    .replace(/,/g, ' , ')
    .split(/[\s-]+/)
    .filter(Boolean);
}

export function extractAllergens(text: string): string[] {
  const w = words(text);
  const found = new Set<string>();
  let window = 0;
  for (let i = 0; i < w.length; i++) {
    const t = w[i];
    if (CUES.has(t)) {
      window = w[i + 1] === ',' ? 0 : 3; // "no, I want egg rice" is not "no egg"
      continue;
    }
    if (ALLERGEN_TERMS.has(t)) {
      const after = w[i + 1];
      if (window > 0 || after === 'free' || after === 'allergy' || after === 'nahi') {
        normalizeAllergen(t).forEach((a) => found.add(a));
        window = 3; // "no peanuts or dairy"
      }
      continue;
    }
    if (!CHAIN.has(t)) window = Math.max(0, window - 1);
  }
  return [...found].sort();
}

export function extractDiet(text: string): { diet?: Diet; allergens: string[] } {
  const t = text.toLowerCase();
  if (/\bjain\b/.test(t)) return { diet: 'jain', allergens: [] };
  if (/\bvegan\b/.test(t)) return { diet: 'veg', allergens: ['dairy', 'egg'] };
  if (/\beggetarian\b/.test(t)) return { diet: 'eggetarian', allergens: [] };
  if (/\b(vegetarian|veggie|shakahari|pure veg|only veg|veg only)\b/.test(t) && !/\bnon[\s-]?vegetarian\b/.test(t)) return { diet: 'veg', allergens: [] };
  if (/\b(i am|i'm|im|main)\s+(a\s+)?veg\b/.test(t)) return { diet: 'veg', allergens: [] };
  return { allergens: [] };
}

export function extractMaxTotal(text: string): number | undefined {
  const t = text.toLowerCase().replace(/,(\d{3})/g, '$1');
  const re = /(?:under|below|less than|within|upto|up to|max(?:imum)?|budget(?: of| is)?|not more than|no more than|<=?)\s*(?:rs\.?|inr|₹)?\s*(\d{2,6})(?!\s*(?:min|mins|minute|minutes|km|m\b))/g;
  const re2 = /(?:rs\.?|inr|₹)?\s*(\d{2,6})\s*(?:rs|rupees)?\s*(?:tak|se kam|max|budget)\b/g;
  let last: number | undefined;
  for (const m of t.matchAll(re)) last = Number(m[1]);
  for (const m of t.matchAll(re2)) last = Number(m[1]);
  return last;
}

export function extractMaxEta(text: string): number | undefined {
  const m = /(\d{1,3})\s*(?:min|mins|minute|minutes)\b/.exec(text.toLowerCase());
  return m ? Number(m[1]) : undefined;
}

/** Fold what the user just said into the session. Diet and allergens only ever tighten. */
export function mergeConstraints(s: SessionConstraints, text: string): SessionConstraints {
  const d = extractDiet(text);
  const allergens = [...new Set([...s.allergens, ...extractAllergens(text), ...d.allergens])].sort();
  const diet = d.diet ? (s.diet ? stricterDiet(s.diet, d.diet) : d.diet) : s.diet;
  return { diet, allergens, maxTotal: extractMaxTotal(text) ?? s.maxTotal, maxEta: extractMaxEta(text) ?? s.maxEta };
}

// ---------- ask vs act ----------

const FOOD_SIGNAL = new RegExp(
  '\\b(' +
    [
      'biryanis?', 'paneer', 'dosas?', 'idli', 'vadas?', 'chicken', 'mutton', 'fish', 'prawns?', 'crab', 'eggs?', 'rice', 'noodles?', 'manchurian',
      'thali', 'paratha', 'chole', 'bhature', 'pav', 'bhaji', 'puri', 'chaat', 'dabeli', 'rolls?', 'salads?', 'khichdi', 'upma', 'rasmalai', 'jamun',
      'brownies?', 'custard', 'chikki', 'dal', 'curry', 'masala', 'tikka', 'kebabs?', 'pizza', 'burgers?', 'sandwich', 'soup', 'momos?', 'quinoa',
      'south indian', 'north indian', 'chinese', 'street food', 'healthy', 'seafood', 'desserts?', 'sweets?', 'spicy', 'mild', 'light', 'veg',
      'vegetarian', 'jain', 'vegan', 'non-?veg', 'breakfast', 'lunch', 'dinner', 'snacks?', 'meal', 'tiffin', 'usual', 'repeat', 'last time',
      'track', 'status', 'where is', 'cancel', 'cart', 'menu', 'cheap', 'protein', 'teekha', 'meetha', 'chatpata', 'nashta', 'recommend',
    ].join('|') +
    ')\\b',
  'i',
);

export interface AskContext {
  hasCart: boolean;
  hasHistory: boolean;
  restaurantNames: string[];
}

/**
 * Ask first when the message names no food, place, constraint or action AND there is nothing in the
 * conversation or cart it could refer to ("something nice", "make it two" in a fresh chat). Everything
 * else goes to the agent, which may still ask one question if the tools return no clear choice.
 */
export interface AskDecision {
  ask: boolean;
  /** signal: the message itself names food/a place/a constraint, so the first step must use a tool. */
  kind: 'signal' | 'context' | 'none';
  reason: string;
}

/** Group-order talk: a code, or ordering together with others. Enough to act on, and turns on the group tools. */
export const GROUP_SIGNAL = /\bgrp-[0-9a-f]{4,}\b|\bgroup\b|\b(with|for) (my )?(friends|team|colleagues|roommates|flatmates|everyone)\b|\bsplit (the )?bill\b|\bshared? (cart|basket|order)\b/i;

/** "Repeat my last order", "my usual": enough to act on, and turns on the reorder tool. */
export const SPEND_SIGNAL = /\b(spen[dt]|spending|kharch|kharcha|how much (have|did) i|total so far|expenses?)\b/i;
export const RATE_SIGNAL = /\b(rate|rating|review|thumbs|loved it|liked it|was (great|good|bad|awful|terrible)|didn'?t like|accha tha|bekar|bekaar)\b/i;
export const REORDER_SIGNAL = /\b(again|repeat|usual|reorder|re-order|same as (last|before)|phir se|dobara)\b/i;

export function needsClarification(text: string, ctx: AskContext): AskDecision {
  const t = text.toLowerCase();
  if (REORDER_SIGNAL.test(t)) return { ask: false, kind: 'signal', reason: 'order again' };
  if (GROUP_SIGNAL.test(t)) return { ask: false, kind: 'signal', reason: 'a group order' };
  if (FOOD_SIGNAL.test(t)) return { ask: false, kind: 'signal', reason: 'names a dish, cuisine, meal, constraint or action' };
  if (ctx.restaurantNames.some((n) => t.includes(n))) return { ask: false, kind: 'signal', reason: 'names a restaurant' };
  if (extractMaxTotal(t) || extractAllergens(t).length) return { ask: false, kind: 'signal', reason: 'states a budget or allergen' };
  if (ctx.hasCart || ctx.hasHistory) return { ask: false, kind: 'context', reason: 'follow-up with context in the cart or chat' };
  return { ask: true, kind: 'none', reason: 'no dish, cuisine, restaurant or constraint, and nothing earlier to refer to' };
}

// ---------- time of day (bonus: suggestions by time) ----------

export function mealSlot(now = new Date()): { label: string; hourIst: number; hint: string } {
  const ist = new Date(now.getTime() + 330 * 60_000);
  const h = ist.getUTCHours();
  if (h >= 6 && h < 11) return { label: 'breakfast', hourIst: h, hint: 'idli, dosa, upma, paratha' };
  if (h >= 11 && h < 16) return { label: 'lunch', hourIst: h, hint: 'thali, biryani, rice and curry' };
  if (h >= 16 && h < 19) return { label: 'evening snacks', hourIst: h, hint: 'chaat, vada pav, pav bhaji, rolls' };
  if (h >= 19 && h < 23) return { label: 'dinner', hourIst: h, hint: 'biryani, North Indian curries, noodles' };
  return { label: 'late night', hourIst: h, hint: 'biryani, rolls, desserts' };
}

/**
 * Starter chips for the chat: by time of day, diet and past orders, so the first tap is likely useful.
 */
export function suggestionsFor(
  user: { diet: string; budget: number },
  usuals: { name: string; restaurant: string }[],
  hasActiveOrder: boolean,
  now = new Date(),
): string[] {
  const slot = mealSlot(now).label;
  const meat = user.diet === 'nonveg';
  const egg = user.diet === 'eggetarian';
  const jain = user.diet === 'jain';
  const byTime: Record<string, string[]> = {
    breakfast: [jain ? 'A Jain-friendly breakfast, quick' : 'Masala dosa for breakfast, quick delivery', egg ? 'Egg bhurji and paratha' : 'Something light for breakfast under ₹200'],
    lunch: [meat ? 'Chicken biryani for two under ₹600' : jain ? 'A Jain thali for lunch' : 'A veg thali for lunch under ₹300', 'Something filling that arrives in 30 minutes'],
    'evening snacks': ['Chaat or vada pav, under ₹150', 'Kuch chatpata chahiye, jaldi'],
    dinner: [meat ? 'Spicy chicken biryani for two' : jain ? 'Jain dinner for two, not spicy' : 'Paneer butter masala and naan for two', `Dinner for two under ₹${Math.max(400, Math.round(user.budget / 50) * 50)}`],
    'late night': ['Something comforting, fast', 'Kuch meetha chahiye, 150 ke andar'],
  };
  const chips: string[] = [];
  if (hasActiveOrder) chips.push('Where is my order?');
  if (usuals[0]) chips.push(`My usual ${usuals[0].name} from ${usuals[0].restaurant}`);
  chips.push(...(byTime[slot] ?? byTime.dinner));
  chips.push('Start a group order for my team', 'Kuch meetha chahiye, 150 ke andar');
  return [...new Set(chips)].slice(0, 4);
}
