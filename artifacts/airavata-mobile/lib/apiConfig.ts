const configuredDomain = process.env.EXPO_PUBLIC_DOMAIN
  ?.replace(/^https?:\/\//i, '')
  .replace(/\/+$/, '');

export const API_DOMAIN = configuredDomain || 'app.atwassup.com';
export const API_BASE_URL = `https://${API_DOMAIN}`;
