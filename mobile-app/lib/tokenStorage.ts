import * as SecureStore from 'expo-secure-store';

const TOKEN_KEY = 'atwassup-mobile-auth-token';

export const getAuthToken = () => SecureStore.getItemAsync(TOKEN_KEY);
export const saveAuthToken = (token: string) => SecureStore.setItemAsync(TOKEN_KEY, token);
export const clearAuthToken = () => SecureStore.deleteItemAsync(TOKEN_KEY);
