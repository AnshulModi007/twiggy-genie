import { PHOTO_SLUGS } from './dishPhotos';

/** "Masala Dosa (Large)" and "Masala Dosa" share a photo: the dataset's 3,000 dishes are 46 dishes in variants. */
export function dishSlug(name: string): string {
  return name
    .replace(/\s*\(.*\)\s*$/, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

const FALLBACK: [RegExp, string][] = [
  [/biryani|rice|khichdi|pulao/i, '🍚'],
  [/dosa|idli|vada|upma|uttapam/i, '🥞'],
  [/noodle|manchurian|kung pao|chilli|schezwan/i, '🥡'],
  [/roll|wrap|pav|puri|bhel|dabeli|chaat/i, '🌯'],
  [/salad|bowl|quinoa|sprout/i, '🥗'],
  [/jamun|rasmalai|custard|chikki|brownie|sweet|kheer/i, '🍮'],
  [/fish|prawn|crab/i, '🐟'],
  [/chicken|mutton|rogan/i, '🍗'],
  [/paratha|bhature|naan|roti/i, '🫓'],
];

/** A representative photo of the dish (Wikimedia Commons, see docs/PHOTO_CREDITS.md), or a tidy tile when there is none. */
export function DishPhoto({ name, size = 56 }: { name: string; size?: number }) {
  const slug = dishSlug(name);
  const style = { width: size, height: size };
  if (PHOTO_SLUGS.has(slug)) return <img className="dish-photo" src={`/dishes/${slug}.jpg`} alt="" loading="lazy" style={style} />;
  const emoji = FALLBACK.find(([re]) => re.test(name))?.[1] ?? '🍛';
  return (
    <span className="dish-photo tile" style={{ ...style, fontSize: size * 0.45 }} aria-hidden="true">
      {emoji}
    </span>
  );
}
