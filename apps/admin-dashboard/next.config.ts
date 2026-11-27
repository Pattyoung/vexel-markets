import type { NextConfig } from "next";
import path from "node:path";

const config: NextConfig = {
  transpilePackages: ["@vexel/ui", "@vexel/contracts"],
  turbopack: { root: path.resolve(__dirname, "../..") },
  poweredByHeader: false,
};
export default config;
