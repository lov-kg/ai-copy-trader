/** @type {import('next').NextConfig} */
const nextConfig = {
  // Cloudflare Pages: produce a fully static site in ./out (no SSR/runtime).
  output: 'export',
  images: {
    unoptimized: true,
  },
  // Keeps static hosting predictable (emits /page/index.html style).
  trailingSlash: true,
  // This folder lives inside a parent repo that also has a lockfile.
  outputFileTracingRoot: process.cwd(),
};

export default nextConfig;
