export interface NigeriaStateMeta {
  readonly code: string;
  readonly label: string;
  readonly centerLon: number;
  readonly centerLat: number;
  readonly radiusKm: number;
  readonly primaryHubSlug: string;
}

export const NIGERIA_STATES: readonly NigeriaStateMeta[] = [
  { code: "abia", label: "Abia", centerLon: 7.42, centerLat: 5.36, radiusKm: 58, primaryHubSlug: "isi-gate" },
  { code: "adamawa", label: "Adamawa", centerLon: 12.45, centerLat: 9.28, radiusKm: 85, primaryHubSlug: "yola-jimeta-park" },
  { code: "akwa-ibom", label: "Akwa Ibom", centerLon: 7.89, centerLat: 5.05, radiusKm: 60, primaryHubSlug: "uyo-itam-park" },
  { code: "anambra", label: "Anambra", centerLon: 6.94, centerLat: 6.17, radiusKm: 55, primaryHubSlug: "onitsha-upper-iweka" },
  { code: "bauchi", label: "Bauchi", centerLon: 9.84, centerLat: 10.31, radiusKm: 85, primaryHubSlug: "bauchi-mudallabi-park" },
  { code: "bayelsa", label: "Bayelsa", centerLon: 6.3, centerLat: 4.93, radiusKm: 65, primaryHubSlug: "yenagoa-ekeki-park" },
  { code: "benue", label: "Benue", centerLon: 8.54, centerLat: 7.73, radiusKm: 80, primaryHubSlug: "makurdi-wurukum-park" },
  { code: "borno", label: "Borno", centerLon: 13.12, centerLat: 11.84, radiusKm: 95, primaryHubSlug: "maiduguri-kano-park" },
  { code: "cross-river", label: "Cross River", centerLon: 8.33, centerLat: 4.96, radiusKm: 80, primaryHubSlug: "calabar-etim-park" },
  { code: "delta", label: "Delta", centerLon: 6.18, centerLat: 5.82, radiusKm: 90, primaryHubSlug: "warri-effurun-roundabout" },
  { code: "ebonyi", label: "Ebonyi", centerLon: 8.1, centerLat: 6.32, radiusKm: 60, primaryHubSlug: "abakaliki-spera-park" },
  { code: "edo", label: "Edo", centerLon: 5.62, centerLat: 6.36, radiusKm: 75, primaryHubSlug: "benin-ring-road" },
  { code: "ekiti", label: "Ekiti", centerLon: 5.22, centerLat: 7.62, radiusKm: 55, primaryHubSlug: "ado-ekiti-fajuyi-park" },
  { code: "enugu", label: "Enugu", centerLon: 7.49, centerLat: 6.42, radiusKm: 60, primaryHubSlug: "enugu-holy-ghost" },
  { code: "fct", label: "FCT Abuja", centerLon: 7.41, centerLat: 9.06, radiusKm: 62, primaryHubSlug: "abuja-utako-berger" },
  { code: "gombe", label: "Gombe", centerLon: 11.17, centerLat: 10.29, radiusKm: 75, primaryHubSlug: "gombe-central-park" },
  { code: "imo", label: "Imo", centerLon: 7.02, centerLat: 5.48, radiusKm: 55, primaryHubSlug: "owerri-control-post" },
  { code: "jigawa", label: "Jigawa", centerLon: 9.34, centerLat: 11.7, radiusKm: 80, primaryHubSlug: "dutse-central-park" },
  { code: "kaduna", label: "Kaduna", centerLon: 7.55, centerLat: 10.82, radiusKm: 85, primaryHubSlug: "kaduna-mando-park" },
  { code: "kano", label: "Kano", centerLon: 8.55, centerLat: 11.99, radiusKm: 65, primaryHubSlug: "kano-sabon-gari" },
  { code: "katsina", label: "Katsina", centerLon: 7.62, centerLat: 12.99, radiusKm: 80, primaryHubSlug: "katsina-central-park" },
  { code: "kebbi", label: "Kebbi", centerLon: 4.2, centerLat: 12.45, radiusKm: 85, primaryHubSlug: "birnin-kebbi-central" },
  { code: "kogi", label: "Kogi", centerLon: 6.73, centerLat: 7.83, radiusKm: 85, primaryHubSlug: "lokoja-nataco-park" },
  { code: "kwara", label: "Kwara", centerLon: 4.56, centerLat: 8.49, radiusKm: 75, primaryHubSlug: "ilorin-post-office" },
  { code: "lagos", label: "Lagos", centerLon: 3.41, centerLat: 6.53, radiusKm: 58, primaryHubSlug: "lagos-oshodi" },
  { code: "nasarawa", label: "Nasarawa", centerLon: 8.52, centerLat: 8.5, radiusKm: 75, primaryHubSlug: "lafia-central-park" },
  { code: "niger", label: "Niger", centerLon: 6.56, centerLat: 9.61, radiusKm: 90, primaryHubSlug: "minna-mobil-park" },
  { code: "ogun", label: "Ogun", centerLon: 3.36, centerLat: 7.14, radiusKm: 65, primaryHubSlug: "abeokuta-kuto-park" },
  { code: "ondo", label: "Ondo", centerLon: 5.17, centerLat: 7.27, radiusKm: 70, primaryHubSlug: "akure-ilesha-garage" },
  { code: "osun", label: "Osun", centerLon: 4.55, centerLat: 7.78, radiusKm: 60, primaryHubSlug: "osogbo-olaiya-park" },
  { code: "oyo", label: "Oyo", centerLon: 3.91, centerLat: 7.4, radiusKm: 70, primaryHubSlug: "ibadan-iwo-road" },
  { code: "plateau", label: "Plateau", centerLon: 8.89, centerLat: 9.92, radiusKm: 75, primaryHubSlug: "jos-terminus-park" },
  { code: "rivers", label: "Rivers", centerLon: 7.01, centerLat: 4.84, radiusKm: 48, primaryHubSlug: "waterlines" },
  { code: "sokoto", label: "Sokoto", centerLon: 5.25, centerLat: 13.05, radiusKm: 80, primaryHubSlug: "sokoto-central-park" },
  { code: "taraba", label: "Taraba", centerLon: 11.36, centerLat: 8.89, radiusKm: 85, primaryHubSlug: "jalingo-central-park" },
  { code: "yobe", label: "Yobe", centerLon: 11.96, centerLat: 11.75, radiusKm: 85, primaryHubSlug: "damaturu-central-park" },
  { code: "zamfara", label: "Zamfara", centerLon: 6.66, centerLat: 12.16, radiusKm: 80, primaryHubSlug: "gusau-central-park" },
];

export const NATIONWIDE_PRIMARY_HUB_SLUGS = new Set(
  NIGERIA_STATES.map((state) => state.primaryHubSlug),
);

export const POPULAR_STOP_SLUGS: readonly string[] = [
  "lagos-oshodi",
  "lagos-lekki-ajah",
  "abuja-utako-berger",
  "abuja-gwagwalada",
  "rumuokoro",
  "waterlines",
  "isi-gate",
  "kano-sabon-gari",
  "enugu-holy-ghost",
  "ibadan-iwo-road",
];

export function filterRankedStopSuggestions<
  T extends {
    readonly slug: string;
    readonly name: string;
    readonly zone_name: string;
    readonly aliases: readonly string[];
  },
>(stops: readonly T[], rawQuery: string, limit = 6): T[] {
  const needle = rawQuery.trim().toLowerCase();
  if (!needle) {
    const bySlug = new Map(stops.map((stop) => [stop.slug, stop]));
    const curated = POPULAR_STOP_SLUGS.map((slug) => bySlug.get(slug)).filter(
      (stop): stop is T => Boolean(stop),
    );
    const seen = new Set(curated.map((stop) => stop.slug));
    for (const stop of stops) {
      if (curated.length >= limit) break;
      if (!seen.has(stop.slug)) {
        curated.push(stop);
      }
    }
    return curated.slice(0, limit);
  }
  const scored: { score: number; stop: T }[] = [];
  for (const stop of stops) {
    const lowerName = stop.name.toLowerCase();
    if (lowerName === needle) continue;
    const lowerZone = stop.zone_name.toLowerCase();
    const aliasMatch = stop.aliases.some((alias) => alias.toLowerCase().includes(needle));
    let score = 0;
    if (lowerName.startsWith(needle)) score = 90;
    else if (lowerName.includes(needle)) score = 70;
    else if (aliasMatch) score = 55;
    else if (lowerZone.includes(needle)) score = 40;
    if (score > 0) {
      scored.push({ score, stop });
    }
  }
  scored.sort((a, b) => b.score - a.score || a.stop.name.localeCompare(b.stop.name));
  return scored.slice(0, limit).map((item) => item.stop);
}

export const NATIONWIDE_COMMUTE_ZONES: readonly { slug: string; label: string }[] = [
  { slug: "lagos-oshodi", label: "Lagos (Oshodi / Mainland)" },
  { slug: "lagos-lekki-ajah", label: "Lagos (Island / Lekki)" },
  { slug: "abuja-utako-berger", label: "Abuja (Berger / Utako)" },
  { slug: "abuja-nyanya-mararaba", label: "Abuja (Nyanya / Kubwa)" },
  { slug: "rumuokoro", label: "Port Harcourt (Rumuokoro)" },
  { slug: "choba-uniport", label: "Port Harcourt (Choba / UniPort)" },
  { slug: "waterlines", label: "Port Harcourt (Waterlines)" },
  { slug: "kano-sabon-gari", label: "Kano" },
  { slug: "ibadan-iwo-road", label: "Ibadan" },
  { slug: "benin-ring-road", label: "Benin City" },
  { slug: "enugu-holy-ghost", label: "Enugu" },
  { slug: "onitsha-upper-iweka", label: "Onitsha / Awka" },
  { slug: "owerri-control-post", label: "Owerri" },
  { slug: "isi-gate", label: "Umuahia / Aba" },
  { slug: "uyo-itam-park", label: "Uyo / Calabar" },
  { slug: "warri-effurun-roundabout", label: "Warri / Asaba" },
  { slug: "kaduna-mando-park", label: "Kaduna / Zaria" },
  { slug: "jos-terminus-park", label: "Jos" },
  { slug: "ilorin-post-office", label: "Ilorin" },
  { slug: "abeokuta-kuto-park", label: "Abeokuta / Akure" },
  { slug: "maiduguri-kano-park", label: "Maiduguri / Bauchi" },
  { slug: "sokoto-central-park", label: "Sokoto / Katsina" },
];
