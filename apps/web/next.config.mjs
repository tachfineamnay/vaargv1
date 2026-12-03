/** @type {import('next').NextConfig} */
const nextConfig = {
  agentRules: false,
  reactStrictMode: true,
  output: 'standalone',
  poweredByHeader: false,
  transpilePackages: ['@vaarg/shared'],
  async headers() {
    // FL09: customer account pages are private. The OAuth callback URL
    // carries a one-time code (single-use, PKCE + client-secret bound), so
    // nothing under /account may be cached, indexed or leaked as Referer.
    const privateHeaders = [
      { key: 'Cache-Control', value: 'private, no-store, max-age=0' },
      { key: 'Referrer-Policy', value: 'no-referrer' },
      { key: 'X-Robots-Tag', value: 'noindex, nofollow' },
    ];
    return [
      { source: '/account', headers: privateHeaders },
      { source: '/account/:path*', headers: privateHeaders },
      { source: '/merchant', headers: privateHeaders },
      { source: '/merchant/:path*', headers: privateHeaders },
      { source: '/join', headers: privateHeaders },
    ];
  },
};

export default nextConfig;
