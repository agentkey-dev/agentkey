import { z } from "zod";

const ipv4 = z.ipv4();

// URL's IPv6 parser normalizes compressed and zero-padded forms. Restrict its
// input to literal addresses (no zones, delimiters, ports or hostnames).
export function normalizeIp(value: string) {
  if (!/^[\da-f:.]{1,45}$/i.test(value)) return null;
  if (!value.includes(":")) return ipv4.safeParse(value).success ? value : null;
  try {
    return new URL(`https://[${value}]/`).hostname.slice(1, -1);
  } catch {
    return null;
  }
}

// Never fall back to forwarding headers for authorization. Cloudflare uses
// one shared address for cross-zone Worker subrequests.
export function agentClientIp(headers: Pick<Headers, "get">) {
  const ip = normalizeIp(headers.get("cf-connecting-ip") ?? "");
  return ip === "2a06:98c0:3600::103" ? null : ip;
}

function network64(ip: string) {
  const [left, right] = ip.split("::");
  const head = left ? left.split(":") : [];
  const tail = right ? right.split(":") : [];
  const words = [...head, ...Array(8 - head.length - tail.length).fill("0"), ...tail];
  return normalizeIp(words.slice(0, 4).join(":") + "::") + "/64";
}

export function normalizeRestriction(value: string): string | null {
  let v4, v6;
  for (const raw of value.split(",")) {
    const rule = raw.trim();
    const network = rule.endsWith("/64");
    const ip = normalizeIp(network ? rule.slice(0, -3) : rule);
    if (!ip || ip === "2a06:98c0:3600::103") return null;
    if (ip.includes(":")) {
      if (v6 || (network && ip + "/64" !== network64(ip))) return null;
      v6 = network ? network64(ip) : ip;
    } else {
      if (v4 || network) return null;
      v4 = ip;
    }
  }
  return [v4, v6].filter(Boolean).join(", ");
}

export function matchesRestriction(restriction: string, ip: string | null) {
  if (!ip || normalizeRestriction(restriction) !== restriction) return false;
  const rules = restriction.split(", ");
  return rules.includes(ip) || (ip.includes(":") && rules.includes(network64(ip)));
}

export const restrictionChange = z.strictObject({
  confirmImpact: z.boolean().optional(),
  previous: z.string().max(100).nullable(),
  restriction: z.string().max(100).transform((value, ctx) => {
    const normalized = normalizeRestriction(value);
    if (normalized) return normalized;
    ctx.addIssue({
      code: "custom",
      message: "Enter one IPv4 address, one IPv6 address or /64 network, or one of each separated by a comma.",
    });
    return z.NEVER;
  }).nullable(),
});
