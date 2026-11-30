import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  transpilePackages: ["@goalfi/core", "@goalfi/chain", "@goalfi/services", "@goalfi/bot", "@pm-amm/sdk"],
  serverExternalPackages: ["@goalfi/db", "@prisma/client", "@prisma/adapter-pg", "pg", "web-push"],
  poweredByHeader: false,
  turbopack: {
    // @anchor-lang/core's browser build has a dead-code require("fs") (NodeWallet.local()).
    resolveAlias: { fs: { browser: "./src/lib/empty-module.cjs" } },
  },
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "X-Frame-Options", value: "SAMEORIGIN" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
        ],
      },
      {
        // The service worker must always be fresh so fixes reach phones quickly.
        source: "/sw.js",
        headers: [
          { key: "Cache-Control", value: "no-cache, no-store, must-revalidate" },
          { key: "Content-Type", value: "application/javascript; charset=utf-8" },
        ],
      },
    ];
  },
};

export default nextConfig;
