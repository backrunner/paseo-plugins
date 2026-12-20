import { Platform } from 'react-native';

// Draft composers have no agent yet. On web and desktop the current workspace
// is part of Paseo's host route. Never reuse a previous route after navigation.
export function workspaceFromRoute(hostId: string): string | undefined {
  if (Platform?.OS !== 'web' || !hostId) return;
  const { location, atob } = globalThis as {
    location?: { pathname: string };
    atob?: (value: string) => string;
  };
  const match = location?.pathname?.match(/^\/h\/([^/]+)\/workspace\/([^/]+)\/?$/);
  if (!match) return;
  try {
    if (decodeURIComponent(match[1]!) !== hostId) return;
    let id = decodeURIComponent(match[2]!);
    if (id.startsWith('b64_')) {
      if (!atob) return;
      const bytes = atob(id.slice(4).replace(/-/g, '+').replace(/_/g, '/'));
      id = decodeURIComponent(
        Array.from(bytes, (ch) => '%' + ch.charCodeAt(0).toString(16).padStart(2, '0')).join(''),
      );
    }
    return id && id.length <= 200 ? id : undefined;
  } catch {
    return;
  }
}
