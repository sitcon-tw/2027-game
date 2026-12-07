const configuredPath = process.env.NEXT_PUBLIC_ADMIN_BASE_PATH || '';
if (configuredPath !== '' && configuredPath !== '/admin') {
  throw new Error('NEXT_PUBLIC_ADMIN_BASE_PATH must be empty or /admin');
}

export const adminBasePath = configuredPath;
