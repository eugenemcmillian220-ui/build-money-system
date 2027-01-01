import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  eslint: {
    // Lint runs in CI separately; skip during build to reduce peak memory on Vercel Hobby (8 GB)
    ignoreDuringBuilds: true,
  },
  typescript: {
    // Typecheck runs in CI separately; skip during build to reduce peak memory on Vercel Hobby (8 GB)
    ignoreBuildErrors: true,
  },
  // Builds use Turbopack, so legacy webpack tuning is not needed.
  output: "standalone",
  productionBrowserSourceMaps: false,
  
  // Externalize heavy server packages to prevent webpack from bundling them.
  // @sentry/node bundles OpenTelemetry instrumentations for prisma, redis, mysql2,
  // mongoose, knex, lru-memoizer — none used here.
  // NOTE: @sentry/nextjs and @opentelemetry/api are auto-transpiled and CANNOT be listed here.
  serverExternalPackages: [
    "@sentry/node",
    "@opentelemetry/instrumentation",
    "@vercel/otel",
  ],
  
  // Experimental memory optimizations
  experimental: {
    workerThreads: false,
    cpus: 1,
    optimizePackageImports: [
      "@supabase/supabase-js",
      "stripe",
      "zod",
      "axios",
      "lucide-react",
      "@sentry/nextjs",
      "@opentelemetry/api",
      "highlight.js",
    ],
  },
  
  // Reduce build cache memory footprint
  onDemandEntries: {
    maxInactiveAge: 15 * 1000,
    pagesBufferLength: 2,
  },
};

export default nextConfig;
