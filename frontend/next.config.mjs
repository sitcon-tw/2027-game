import { adminBasePath } from './admin-base-path.mjs';

const nextConfig = {
  basePath: adminBasePath,
  skipTrailingSlashRedirect: adminBasePath !== '',
  poweredByHeader: false,
  turbopack: { root: import.meta.dirname },
};

export default nextConfig;
