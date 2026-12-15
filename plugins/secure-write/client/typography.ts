import type { PluginHostProps } from '@getpaseo/plugin/client';

// Older hosts expose only the palette.
export function typography(theme: PluginHostProps['theme']) {
  const { fontSize } = theme as { fontSize?: { sm?: number; base?: number; code?: number } };
  return {
    small: fontSize?.sm ?? 12,
    base: fontSize?.base ?? 14,
    code: fontSize?.code ?? 13,
  };
}
