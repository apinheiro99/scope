// How well the place of a posting fits where the candidate lives.
export interface CandidateLocation { city: string | null; country: string | null }

const US_STATE = "AL|AK|AZ|AR|CA|CO|CT|DE|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY|DC";
const COUNTRIES: readonly (readonly [string, RegExp])[] = [
  ["united states", new RegExp(`\\b(united states|usa|u\\.s\\.a?|us)\\b|,\\s*(${US_STATE})\\b|\\b(new york|san francisco|seattle|boston|chicago|austin|california|texas|washington)\\b`, "i")],
  ["canada", /\bcanada\b|\b(toronto|vancouver|montreal|ontario|quebec)\b/i],
  ["united kingdom", /\b(united kingdom|uk|england|london|scotland)\b/i],
  ["india", /\bindia\b|\b(bangalore|bengaluru|hyderabad|pune|mumbai|chennai|gurgaon|noida)\b/i],
  ["brazil", /\b(brazil|brasil|são paulo|sao paulo)\b/i],
  ["other", /\b(germany|berlin|munich|france|paris|spain|madrid|barcelona|portugal|lisbon|poland|warsaw|krakow|ireland|dublin|netherlands|amsterdam|israel|tel aviv|japan|tokyo|singapore|australia|sydney|melbourne|mexico|romania|bucharest|serbia|belgrade|switzerland|zurich|sweden|stockholm|china|shanghai|beijing|korea|seoul|taiwan|taipei|philippines|manila|argentina|colombia|bogot[aá]|emea|apac|latam|europe)\b/i],
];
const ALIASES: Readonly<Record<string, string>> = { us: "united states", usa: "united states", "united states of america": "united states", uk: "united kingdom", brasil: "brazil" };

/** "United States" alone is a nationwide listing: it does not say where the work happens. */
const COUNTRY_ONLY = /^(united states( of america)?|usa?|u\.s\.a?\.?|canada|united kingdom|uk|india|brazil|brasil)$/i;

const HYBRID_FIT = 0.4;
const RELOCATION_FIT = 0.2;

function countriesIn(text: string): string[] {
  return COUNTRIES.filter(([, pattern]) => pattern.test(text)).map(([name]) => name);
}

/** 1 = remote at home or in the candidate's city, 0 = another country; null when the posting states no place. */
export function locationFit(postingLocation: string | null, candidate: CandidateLocation): number | null {
  const text = postingLocation?.trim();
  if (!text || !candidate.country) return null;
  const home = ALIASES[candidate.country.toLowerCase()] ?? candidate.country.toLowerCase();
  const named = countriesIn(text);
  if (named.length > 0 && !named.includes(home)) return 0;
  if (/\bremote\b|\banywhere\b/i.test(text)) return 1;
  if (COUNTRY_ONLY.test(text)) return null;
  if (candidate.city && text.toLowerCase().includes(candidate.city.toLowerCase())) return 1;
  return /\bhybrid\b/i.test(text) ? HYBRID_FIT : RELOCATION_FIT;
}
