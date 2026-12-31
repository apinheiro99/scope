// robots.txt as RFC 9309 reads it: the group naming this program (else `*`), longest matching rule wins, allow wins a tie.

const PRODUCT = "scope"; // the name in DEFAULT_USER_AGENT

type Rule = { allow: boolean; pattern: string };

function rulesFor(text: string): Rule[] {
  const groups: { agents: string[]; rules: Rule[] }[] = [];
  let group: (typeof groups)[number] | null = null;
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(user-agent|allow|disallow)\s*:\s*([^#]*)/i.exec(line);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const value = match[2].trim();
    if (key === "user-agent") {
      // consecutive User-agent lines share one group
      if (!group || group.rules.length) groups.push((group = { agents: [], rules: [] }));
      group.agents.push(value.toLowerCase());
    } else group?.rules.push({ allow: key === "allow", pattern: value });
  }
  const named = groups.filter((g) => g.agents.includes(PRODUCT));
  return (named.length ? named : groups.filter((g) => g.agents.includes("*"))).flatMap((g) => g.rules);
}

function matches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith("$");
  const source = (anchored ? pattern.slice(0, -1) : pattern).split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*");
  return new RegExp(`^${source}${anchored ? "$" : ""}`).test(path);
}

export function robotsAllows(text: string, url: URL): boolean {
  const path = url.pathname + url.search;
  const hit = rulesFor(text)
    .filter((rule) => rule.pattern && matches(rule.pattern, path))
    .sort((a, b) => b.pattern.length - a.pattern.length || Number(b.allow) - Number(a.allow))[0];
  return hit?.allow ?? true;
}
