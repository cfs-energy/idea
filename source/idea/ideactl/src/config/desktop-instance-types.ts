/**
 * The desktop instance families every cluster is offered. An upgrade adds the ones its region
 * offers to `<vdc>.dcv_session.instance_types.allow` and never removes an entry: taking a family
 * away is a decision made by hand when AWS sunsets it, not by a release.
 * Keep in step with the allow list in templates/virtual-desktop-controller/settings.yml.
 */
export const DESKTOP_INSTANCE_FAMILIES: readonly string[] = [
  "g4dn", "g5", "g6", "g6e", "g7e", "gr6",
  "m7i", "m7g", "m8a",
  "c6i", "c7i", "c8g",
  "r8g", "z1d",
  "hpc6a", "hpc6id", "hpc7a",
];

const familyOf = (entry: string) => entry.split(".")[0];

function classOf(family: string): string {
  if (/^hpc/.test(family)) return "hpc";
  if (/^(g|gr|p)\d/.test(family)) return "gpu";
  if (/^c\d/.test(family)) return "compute";
  if (/^(m|t)\d/.test(family)) return "general";
  if (/^(r|x|z|u)\d/.test(family)) return "memory";
  return family;
}

/**
 * The entries to add to `current` and the entries already there that `offered` (every instance type
 * the region offers) does not contain. A catalog family the list already names, whole or by size,
 * is left alone, and so is one with any entry in `denied` (the deny list is how an administrator
 * disables a type). Otherwise it comes in whole when the list allows a whole family of the same class
 * (gpu, compute, general, memory, hpc); at the sizes the list pins for that class when it pins only
 * sizes there; and whole for a class the list does not use, unless every entry is a pinned size.
 */
export function planDesktopAllowList(
  current: readonly string[],
  offered: ReadonlySet<string>,
  denied: readonly string[] = [],
): { add: string[]; notOffered: string[] } {
  const offeredFamilies = new Set([...offered].map(familyOf));
  // a family an administrator disabled (any deny entry of it) is never added back
  const named = new Set([...current, ...denied].map(familyOf));
  const allPinned = current.length > 0 && current.every((entry) => entry.includes("."));
  const add: string[] = [];
  for (const family of DESKTOP_INSTANCE_FAMILIES) {
    if (named.has(family)) continue;
    const peers = current.filter((entry) => classOf(familyOf(entry)) === classOf(family));
    const sizes = [...new Set(peers.filter((entry) => entry.includes(".")).map((entry) => entry.slice(entry.indexOf(".") + 1)))];
    if (peers.some((entry) => !entry.includes(".")) || (peers.length === 0 && !allPinned)) {
      if (offeredFamilies.has(family)) add.push(family);
    } else {
      for (const size of sizes) if (offered.has(`${family}.${size}`)) add.push(`${family}.${size}`);
    }
  }
  const notOffered = current.filter((entry) => (entry.includes(".") ? !offered.has(entry) : !offeredFamilies.has(entry)));
  return { add, notOffered };
}
