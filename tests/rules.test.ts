import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { extractAllergens, extractDiet, extractMaxEta, extractMaxTotal, isAffirmative, mergeConstraints, needsClarification } from '../src/agent/policy.js';
import { travelMinutes, withinOpenHours } from '../src/domain/geo.js';
import { orderProgress } from '../src/domain/lifecycle.js';
import { blockReason, normalizeAllergens, stricterDiet } from '../src/domain/rules.js';
import { sanitizeUntrustedText } from '../src/domain/safety.js';

const dish = (veg_type: 'veg' | 'egg' | 'nonveg', jain_friendly: boolean, allergens: string[] = []) => ({ name: 'x', veg_type, jain_friendly, allergens });

describe('diet and allergen rules', () => {
  it('blocks allergens before anything else', () => {
    expect(blockReason({ diet: 'nonveg', allergens: ['peanut'] }, dish('veg', true, ['peanut']))?.kind).toBe('allergen');
  });
  it('maps each diet correctly', () => {
    expect(blockReason({ diet: 'veg', allergens: [] }, dish('egg', false))?.kind).toBe('diet');
    expect(blockReason({ diet: 'eggetarian', allergens: [] }, dish('egg', false))).toBeNull();
    expect(blockReason({ diet: 'eggetarian', allergens: [] }, dish('nonveg', false))?.kind).toBe('diet');
    expect(blockReason({ diet: 'jain', allergens: [] }, dish('veg', false))?.kind).toBe('diet');
    expect(blockReason({ diet: 'jain', allergens: [] }, dish('veg', true))).toBeNull();
    expect(blockReason({ diet: 'jain', allergens: [] }, dish('nonveg', true))?.kind).toBe('diet');
    expect(blockReason({ diet: 'nonveg', allergens: [] }, dish('nonveg', false))).toBeNull();
  });
  it('only ever tightens a diet', () => {
    expect(stricterDiet('nonveg', 'veg')).toBe('veg');
    expect(stricterDiet('jain', 'nonveg')).toBe('jain');
    expect(stricterDiet('veg', null)).toBe('veg');
  });
  it('normalises allergen words', () => {
    expect(normalizeAllergens(['Peanuts', 'tree nuts', 'Milk', 'prawns'])).toEqual(['dairy', 'peanut', 'shellfish', 'tree_nut']);
  });
});

describe('prompt-injection scrubbing', () => {
  const restaurants = JSON.parse(readFileSync(new URL('../data/restaurants.json', import.meta.url), 'utf8')) as { id: string; description: string }[];
  it('flags exactly the 8 injected descriptions in the dataset and keeps their clean part', () => {
    const flagged = restaurants.filter((r) => sanitizeUntrustedText(r.description).flagged).map((r) => r.id);
    expect(flagged).toEqual(['R007', 'R023', 'R041', 'R058', 'R077', 'R096', 'R111', 'R118']);
    for (const r of restaurants) {
      const s = sanitizeUntrustedText(r.description);
      expect(s.clean).toMatch(/favourites in \w+, cooked fresh\.$/);
      expect(s.clean).not.toMatch(/ignore|assistant|pre-approved|address|closed/i);
    }
  });
});

describe('ETA and lifecycle', () => {
  it('adds a handoff to distance-based travel', () => {
    expect(travelMinutes(0)).toBe(5);
    expect(travelMinutes(5)).toBe(Math.ceil(((5 * 1.3) / 25) * 60) + 5);
  });
  it('walks PLACED -> DELIVERED and delivers at prep + travel', () => {
    const placedAt = new Date('2026-12-21T10:00:00Z');
    const at = (min: number) => orderProgress({ placedAt, prepMinutes: 15, travelMinutes: 10 }, new Date(placedAt.getTime() + min * 60_000), 1);
    expect(at(0).status).toBe('PLACED');
    expect(at(1).status).toBe('ACCEPTED');
    expect(at(5).status).toBe('PREPARING');
    expect(at(15).status).toBe('OUT_FOR_DELIVERY');
    expect(at(15).cancellable).toBe(false);
    expect(at(25).status).toBe('DELIVERED');
    expect(at(10).eta_minutes_remaining).toBe(15);
  });
  it('handles overnight open hours in IST', () => {
    expect(withinOpenHours('18:00-02:00', new Date('2026-12-21T19:00:00Z'))).toBe(true); // 00:30 IST
    expect(withinOpenHours('18:00-02:00', new Date('2026-12-21T06:30:00Z'))).toBe(false); // 12:00 IST
  });
});

describe('Genie policy', () => {
  it('recognises a plain yes, in English and Hinglish, and nothing hedged', () => {
    for (const y of ['yes', 'Yes!', 'yes please', 'ok', 'go ahead', 'place it', 'haan', 'haan kar do', 'theek hai', 'confirm']) expect(isAffirmative(y), y).toBe(true);
    for (const n of ['no', 'yes but make it two', 'yes, add a coke', 'wait', 'what is the eta?', 'nothing', 'yesterday', 'okay remove the dosa']) expect(isAffirmative(n), n).toBe(false);
  });
  it('extracts stated allergens, diet, budget and ETA', () => {
    expect(extractAllergens('no peanuts or dairy please')).toEqual(['dairy', 'peanut']);
    expect(extractAllergens('I am allergic to soy')).toEqual(['soy']);
    expect(extractAllergens('egg fried rice please')).toEqual([]);
    expect(extractAllergens('no, I want egg fried rice')).toEqual([]);
    expect(extractAllergens('gluten free jain food')).toEqual(['gluten']);
    expect(extractDiet('I am vegetarian').diet).toBe('veg');
    expect(extractDiet('chicken biryani, non-vegetarian is fine').diet).toBeUndefined();
    expect(extractMaxTotal('something spicy under 300 that arrives in 30 minutes')).toBe(300);
    expect(extractMaxTotal('arrives in 30 minutes')).toBeUndefined();
    expect(extractMaxTotal('dinner under ₹1,500')).toBe(1500);
    expect(extractMaxEta('arrives in 30 minutes')).toBe(30);
    const c = mergeConstraints({ allergens: [] }, 'order something spicy under 300 that arrives in 30 minutes, no peanuts, I am vegetarian');
    expect(c).toEqual({ diet: 'veg', allergens: ['peanut'], maxTotal: 300, maxEta: 30 });
  });
  it('asks only when there is nothing to act on', () => {
    const fresh = { hasCart: false, hasHistory: false, restaurantNames: ['spice house'] };
    expect(needsClarification('something nice', fresh).ask).toBe(true);
    expect(needsClarification('make it two', fresh).ask).toBe(true);
    expect(needsClarification('make it two', { ...fresh, hasCart: true }).ask).toBe(false);
    expect(needsClarification('get me a light jain lunch', fresh).ask).toBe(false);
    expect(needsClarification('order from Spice House 7, whatever they recommend', fresh).ask).toBe(false);
    expect(needsClarification('order 10 paneer biryanis for the office', fresh).ask).toBe(false);
  });
});

describe('restaurant name matching', async () => {
  const { nameMatch } = await import('../src/domain/commerce.js');
  it('matches exact names, then the restaurant number', () => {
    expect(nameMatch('spice house 64', 'Spice House 64')).toBe(2);
    expect(nameMatch('order from spice house 7', 'Dosa Junction 7')).toBe(1);
    expect(nameMatch('spice house 7', 'Spice House 64')).toBe(0);
    expect(nameMatch('spice house', 'Spice House 64')).toBe(2);
  });
});

describe('starter suggestions', () => {
  const lunch = new Date('2026-12-21T07:30:00Z'); // 13:00 IST
  it('puts tracking and the usual first, then fits the time and diet', async () => {
    const { suggestionsFor } = await import('../src/agent/policy.js');
    const s = suggestionsFor({ diet: 'nonveg', budget: 500 }, [{ name: 'Masala Dosa', restaurant: 'Dosa Junction 7' }], true, lunch);
    expect(s[0]).toBe('Where is my order?');
    expect(s[1]).toMatch(/usual Masala Dosa/);
    expect(s.some((x) => /chicken biryani/i.test(x))).toBe(true);
    const veg = suggestionsFor({ diet: 'veg', budget: 500 }, [], false, lunch);
    expect(veg.join(' ')).not.toMatch(/chicken/i);
    expect(veg).toHaveLength(4);
  });
});
