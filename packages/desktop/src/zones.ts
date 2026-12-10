// Time zones. A program learns its zone from the TZ variable, which the C library reads as a
// POSIX rule ("GMT0BST,M3.5.0/1,M10.5.0"): there are no zone files in the image. This is the
// table of zones Configure offers (its System section lists the same names), by their
// usual names, with the rule for each. The page works the rule out, from the zone chosen or the
// browser's, and tells the kernel at the start and when the choice changes.
const EU = ",M3.5.0,M10.5.0/3";
const US = ",M3.2.0,M11.1.0";
const AU = ",M10.1.0,M4.1.0/3";

export const ZONES: Record<string, string> = {
  "UTC": "UTC0",
  "Europe/London": "GMT0BST,M3.5.0/1,M10.5.0", "Europe/Dublin": "GMT0IST,M3.5.0/1,M10.5.0", "Europe/Lisbon": "WET0WEST,M3.5.0/1,M10.5.0",
  "Europe/Paris": `CET-1CEST${EU}`, "Europe/Berlin": `CET-1CEST${EU}`, "Europe/Madrid": `CET-1CEST${EU}`, "Europe/Rome": `CET-1CEST${EU}`,
  "Europe/Amsterdam": `CET-1CEST${EU}`, "Europe/Stockholm": `CET-1CEST${EU}`, "Europe/Warsaw": `CET-1CEST${EU}`,
  "Europe/Athens": "EET-2EEST,M3.5.0/3,M10.5.0/4", "Europe/Helsinki": "EET-2EEST,M3.5.0/3,M10.5.0/4", "Europe/Kyiv": "EET-2EEST,M3.5.0/3,M10.5.0/4",
  "Europe/Istanbul": "<+03>-3", "Europe/Moscow": "MSK-3",
  "America/New_York": `EST5EDT${US}`, "America/Toronto": `EST5EDT${US}`, "America/Chicago": `CST6CDT${US}`, "America/Denver": `MST7MDT${US}`,
  "America/Phoenix": "MST7", "America/Los_Angeles": `PST8PDT${US}`, "America/Vancouver": `PST8PDT${US}`, "America/Anchorage": `AKST9AKDT${US}`,
  "Pacific/Honolulu": "HST10", "America/Mexico_City": "CST6", "America/Bogota": "<-05>5", "America/Sao_Paulo": "<-03>3",
  "Africa/Lagos": "WAT-1", "Africa/Cairo": "EET-2EEST,M4.5.5/0,M10.5.4/24", "Africa/Johannesburg": "SAST-2", "Africa/Nairobi": "EAT-3",
  "Asia/Jerusalem": "IST-2IDT,M3.4.4/26,M10.5.0", "Asia/Dubai": "<+04>-4", "Asia/Karachi": "PKT-5", "Asia/Kolkata": "IST-5:30",
  "Asia/Dhaka": "<+06>-6", "Asia/Bangkok": "<+07>-7", "Asia/Singapore": "<+08>-8", "Asia/Hong_Kong": "HKT-8", "Asia/Shanghai": "CST-8",
  "Asia/Tokyo": "JST-9", "Asia/Seoul": "KST-9",
  "Australia/Perth": "AWST-8", "Australia/Adelaide": `ACST-9:30ACDT${AU}`, "Australia/Brisbane": "AEST-10", "Australia/Sydney": `AEST-10AEDT${AU}`,
  "Australia/Melbourne": `AEST-10AEDT${AU}`, "Pacific/Auckland": "NZST-12NZDT,M9.5.0,M4.1.0/3",
};

/** A fixed offset as a POSIX rule: 330 minutes east is "<+0530>-5:30". */
export function fixedZone(minutesEast: number): string {
  if (minutesEast === 0) return "UTC0";
  const abs = Math.abs(minutesEast), h = Math.floor(abs / 60), m = abs % 60;
  const east = minutesEast > 0;
  return `<${east ? "+" : "-"}${String(h).padStart(2, "0")}${m ? String(m).padStart(2, "0") : ""}>${east ? "-" : ""}${h}${m ? `:${String(m).padStart(2, "0")}` : ""}`;
}

/**
 * The TZ rule for the zone chosen in Configure. "" or "Automatic" follows the browser: its
 * zone's rule if the table has it, otherwise its offset as it is now (so without summer time).
 */
export function posixZone(chosen: string, browser?: { name: string; minutesEast: number }): string {
  if (chosen && chosen !== "Automatic") return ZONES[chosen] ?? "UTC0";
  if (!browser) return "UTC0";
  return ZONES[browser.name] ?? fixedZone(browser.minutesEast);
}
