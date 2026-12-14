import type { PluginTheme } from '@getpaseo/plugin';
import type { PluginSvgIcon } from '@getpaseo/plugin/client';
import type { GoalLifecycleState } from '../shared/contracts';

export type VisualGoalTone =
  | 'idle'
  | 'handoff'
  | 'active'
  | 'paused'
  | 'interrupted'
  | 'blocked'
  | 'usage_limited'
  | 'budget_limited'
  | 'complete'
  | 'warning';

// Clean, CSP-compliant inline SVGs (<svg> only, no <style>/<script>, currentColor strokes)
export const GOAL_STATUS_ICONS: Record<VisualGoalTone, PluginSvgIcon> = {
  idle: {
    svg: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2.8"/></svg>',
  },
  handoff: {
    svg: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h13"/><path d="m13 7 5 5-5 5"/></svg>',
  },
  active: {
    svg: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><polygon points="10.2 8.6 15.8 12 10.2 15.4 10.2 8.6"/></svg>',
  },
  paused: {
    svg: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><line x1="10.2" y1="9" x2="10.2" y2="15"/><line x1="13.8" y1="9" x2="13.8" y2="15"/></svg>',
  },
  interrupted: {
    svg: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3.5 21 9 15.5 9"/><line x1="12" y1="8.2" x2="12" y2="12.2"/><circle cx="12" cy="15.5" r="0.7"/></svg>',
  },
  blocked: {
    svg: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polygon points="7.86 2 16.14 2 22 7.86 22 16.14 16.14 22 7.86 22 2 16.14 2 7.86 7.86 2"/><line x1="14.6" y1="9.4" x2="9.4" y2="14.6"/><line x1="9.4" y1="9.4" x2="14.6" y2="14.6"/></svg>',
  },
  usage_limited: {
    svg: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><polyline points="12 7.5 12 12 15.2 13.8"/></svg>',
  },
  budget_limited: {
    svg: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M14.5 9.5a2.5 2.5 0 0 0-5 0c0 2.5 5 2 5 4.5a2.5 2.5 0 0 1-5 0"/><line x1="12" y1="6.5" x2="12" y2="17.5"/></svg>',
  },
  complete: {
    svg: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><polyline points="8.6 12.4 11 14.8 15.8 9.6"/></svg>',
  },
  warning: {
    svg: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="m10.29 3.86-8.1 13.8A2 2 0 0 0 3.9 20.6h16.2a2 2 0 0 0 1.71-2.94l-8.1-13.8a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9.2" x2="12" y2="13.2"/><circle cx="12" cy="16.8" r="0.7"/></svg>',
  },
};

export function resolveVisualGoalTone(params: {
  state: GoalLifecycleState | null;
  interrupted?: boolean;
  hasHandoff?: boolean;
  hasWarning?: boolean;
}): VisualGoalTone {
  if (params.hasWarning) return 'warning';
  if (!params.state) {
    return params.hasHandoff ? 'handoff' : 'idle';
  }
  if (params.state === 'paused' && params.interrupted) {
    return 'interrupted';
  }
  return params.state;
}

export function resolveToneColor(tone: VisualGoalTone, theme: PluginTheme): string {
  const c = theme.colors;
  switch (tone) {
    case 'active':
      return c.statusSuccess;
    case 'complete':
      return c.accent;
    case 'blocked':
    case 'budget_limited':
      return c.statusDanger;
    case 'usage_limited':
    case 'warning':
    case 'interrupted':
    case 'paused':
      return c.statusWarning;
    case 'handoff':
      return c.accent;
    case 'idle':
    default:
      return c.foregroundMuted;
  }
}
