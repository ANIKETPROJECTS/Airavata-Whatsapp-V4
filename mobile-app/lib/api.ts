import { clearAuthToken, getAuthToken } from './tokenStorage';
import { API_BASE_URL } from './apiConfig';

type RequestOptions = RequestInit & { json?: unknown };
let unauthorizedHandler: (() => void) | null = null;

export function setUnauthorizedHandler(handler: (() => void) | null) {
  unauthorizedHandler = handler;
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { json, headers: requestHeaders, ...rest } = options;
  const headers = new Headers(requestHeaders);
  const token = await getAuthToken();
  if (token) headers.set('Authorization', `Bearer ${token}`);
  if (json !== undefined) headers.set('Content-Type', 'application/json');

  const response = await fetch(`${API_BASE_URL}${path}`, {
    ...rest,
    headers,
    credentials: 'omit',
    ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
  });

  if (response.status === 401) {
    await clearAuthToken();
    unauthorizedHandler?.();
  }
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { error?: string };
    throw new Error(payload.error || `Request failed (${response.status})`);
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

export const loginTenantUser = (input: { email: string; password: string }) =>
  request<{ token: string; user: unknown }>('/api/auth/login', { method: 'POST', json: input });

export const getAuthenticatedTenantUser = (options?: RequestInit) =>
  request<{ user: unknown }>('/api/auth/me', options);

export const listTenantConversations = (options?: RequestInit) =>
  request<{ conversations: any[] }>('/api/conversations', options);
export const listTenantConversationMessages = (contactId: string, options?: RequestInit) =>
  request<{ messages: any[] }>(`/api/conversations/${encodeURIComponent(contactId)}/messages`, options);
export const sendTenantConversationMessage = (contactId: string, input: { body: string }) =>
  request(`/api/conversations/${encodeURIComponent(contactId)}/messages`, { method: 'POST', json: input });
export const markTenantConversationRead = (contactId: string) =>
  request(`/api/conversations/${encodeURIComponent(contactId)}/read`, { method: 'POST' });

export async function sendTenantConversationMedia(
  contactId: string,
  input: { file: Blob; caption: string },
) {
  const body = new FormData();
  body.append('file', input.file);
  body.append('caption', input.caption);
  return request(`/api/conversations/${encodeURIComponent(contactId)}/media`, { method: 'POST', body });
}

export const listTenantCannedMessages = (options?: RequestInit) =>
  request<{ messages: any[] }>('/api/canned-messages', options);
export const listTenantTemplates = (options?: RequestInit) =>
  request<{ templates: any[] }>('/api/templates', options);
export const sendTenantTemplateMessage = (input: {
  templateId: string; to: string; variables: string[];
}) => request('/api/templates/send-test', { method: 'POST', json: input });

export const getTenantNotificationSummary = (options?: RequestInit) =>
  request<{ notifications: any[]; unreadCount: number }>('/api/notifications', options);
export const markTenantNotificationRead = (id: string) =>
  request(`/api/notifications/${encodeURIComponent(id)}/read`, { method: 'PATCH' });
export const markAllTenantNotificationsRead = () =>
  request('/api/notifications/read-all', { method: 'POST' });
