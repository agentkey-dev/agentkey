import type { NextConfig } from "next";
import { initOpenNextCloudflareForDev } from "@opennextjs/cloudflare";

import { buildContentSecurityPolicy } from "./src/lib/response-privacy";

// Do not initialize remote AI/email bindings while building production code.
if (process.env.NODE_ENV === "development") {
  initOpenNextCloudflareForDev();
}

const contentSecurityPolicy = buildContentSecurityPolicy({
  dev: process.env.NODE_ENV !== "production",
});

const securityHeaders = [
  { key: "Content-Security-Policy", value: contentSecurityPolicy },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin" },
  {
    key: "Strict-Transport-Security",
    value: "max-age=63072000; includeSubDomains",
  },
  {
    key: "Permissions-Policy",
    value: "camera=(), microphone=(), geolocation=()",
  },
];

const nextConfig: NextConfig = {
  poweredByHeader: false,
  headers: async () => [
    {
      source: "/(.*)",
      headers: securityHeaders,
    },
    {
      source: "/api/:path*",
      headers: [
        { key: "Cache-Control", value: "no-store, private" },
        { key: "Pragma", value: "no-cache" },
      ],
    },
  ],
};

export default nextConfig;
