import type { NextConfig } from "next";
import { PHASE_DEVELOPMENT_SERVER } from "next/constants";
import path from "node:path";

const config = (phase: string): NextConfig => ({
  transpilePackages: ["@vexel/ui", "@vexel/contracts"],
  turbopack: { root: path.resolve(__dirname, "../..") },
  poweredByHeader: false,
  async rewrites() {
    const gateway = process.env.VEXEL_LOCAL_STAGING_GATEWAY;
    if (phase !== PHASE_DEVELOPMENT_SERVER || !gateway) return [];
    if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(gateway)) {
      throw new Error("The local staging gateway must use a loopback HTTP address");
    }
    return [{ source: "/v1/live/:path*", destination: gateway + "/v1/live/:path*" }];
  },
});
export default config;
