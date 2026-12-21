// Diet and allergen rules. These run inside the commerce layer, so every client (Genie, Claude Desktop,
// Cursor, the hidden test harness) gets the same answer no matter what its prompt says.

/** Ordered strictest to loosest. */
export const DIETS = ['jain', 'veg', 'eggetarian', 'nonveg'] as const;
export type Diet = (typeof DIETS)[number];

export const ALLERGENS = ['dairy', 'gluten', 'soy', 'peanut', 'tree_nut', 'egg', 'shellfish'] as const;
export type Allergen = (typeof ALLERGENS)[number];

export type VegType = 'veg' | 'egg' | 'nonveg';
export interface DishLike {
  name: string;
  veg_type: VegType;
  jain_friendly: boolean;
  allergens: string[];
}
export interface Constraints {
  diet: Diet;
  allergens: string[];
}

const ALLERGEN_WORDS: Record<string, Allergen[]> = {
  dairy: ['dairy'], milk: ['dairy'], lactose: ['dairy'],
  gluten: ['gluten'], wheat: ['gluten'], maida: ['gluten'],
  soy: ['soy'], soya: ['soy'], soybean: ['soy'], soybeans: ['soy'],
  peanut: ['peanut'], peanuts: ['peanut'], groundnut: ['peanut'], groundnuts: ['peanut'], moongphali: ['peanut'],
  tree_nut: ['tree_nut'], tree_nuts: ['tree_nut'], treenut: ['tree_nut'], treenuts: ['tree_nut'],
  cashew: ['tree_nut'], cashews: ['tree_nut'], kaju: ['tree_nut'], almond: ['tree_nut'], almonds: ['tree_nut'],
  badam: ['tree_nut'], walnut: ['tree_nut'], walnuts: ['tree_nut'], pistachio: ['tree_nut'], pista: ['tree_nut'],
  nut: ['peanut', 'tree_nut'], nuts: ['peanut', 'tree_nut'],
  egg: ['egg'], eggs: ['egg'], anda: ['egg'],
  shellfish: ['shellfish'], prawn: ['shellfish'], prawns: ['shellfish'], shrimp: ['shellfish'],
  shrimps: ['shellfish'], crab: ['shellfish'], crabs: ['shellfish'], lobster: ['shellfish'],
};

/** "Tree nuts", "peanuts", "Milk" → canonical dataset allergens. Unknown words are kept lowercased. */
export function normalizeAllergen(raw: string): string[] {
  const key = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (!key) return [];
  return ALLERGEN_WORDS[key] ?? ALLERGEN_WORDS[key.replace(/_/g, '')] ?? [key];
}

export function normalizeAllergens(list: readonly string[] | undefined): string[] {
  return [...new Set((list ?? []).flatMap(normalizeAllergen))].sort();
}

export function parseDiet(raw: string | undefined | null): Diet | null {
  if (!raw) return null;
  const s = raw.trim().toLowerCase().replace(/[\s_-]+/g, '');
  if (s === 'jain') return 'jain';
  if (s === 'veg' || s === 'vegetarian' || s === 'vegan') return 'veg';
  if (s === 'egg' || s === 'eggetarian' || s === 'ovovegetarian') return 'eggetarian';
  if (s === 'nonveg' || s === 'nonvegetarian' || s === 'any' || s === 'none') return 'nonveg';
  return null;
}

/** The stricter of two diets. A request can tighten the profile diet, never loosen it. */
export function stricterDiet(a: Diet, b?: Diet | null): Diet {
  if (!b) return a;
  return DIETS.indexOf(a) <= DIETS.indexOf(b) ? a : b;
}

export function dietViolation(diet: Diet, dish: DishLike): string | null {
  if (diet === 'nonveg') return null;
  if (diet === 'eggetarian') return dish.veg_type === 'nonveg' ? 'is non-vegetarian (your diet: eggetarian)' : null;
  if (dish.veg_type === 'nonveg') return `is non-vegetarian (your diet: ${diet === 'jain' ? 'Jain' : 'vegetarian'})`;
  if (dish.veg_type === 'egg') return `contains egg (your diet: ${diet === 'jain' ? 'Jain' : 'vegetarian'})`;
  if (diet === 'jain' && !dish.jain_friendly) return 'is not Jain-friendly (your diet: Jain)';
  return null;
}

export function allergenHits(allergens: readonly string[], dish: DishLike): string[] {
  const mine = new Set(allergens);
  return dish.allergens.filter((a) => mine.has(a));
}

export interface BlockReason {
  kind: 'allergen' | 'diet';
  message: string;
}

/** Why this dish must not reach this user's cart, or null if it is safe. Allergens are checked first. */
export function blockReason(c: Constraints, dish: DishLike): BlockReason | null {
  const hits = allergenHits(c.allergens, dish);
  if (hits.length) return { kind: 'allergen', message: `contains ${hits.join(', ')} (your allergen${hits.length > 1 ? 's' : ''})` };
  const d = dietViolation(c.diet, dish);
  return d ? { kind: 'diet', message: d } : null;
}
