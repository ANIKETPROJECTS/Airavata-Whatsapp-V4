const configuredUrl = process.env.EXPO_PUBLIC_API_URL?.trim();

export const API_BASE_URL = (configuredUrl || 'https://app.atwassup.com').replace(/\/+$/, '');

export function getMediaProxyUrl(mediaId: string): string {
  return `${API_BASE_URL}/api/media/proxy?mediaId=${encodeURIComponent(mediaId)}`;
}
