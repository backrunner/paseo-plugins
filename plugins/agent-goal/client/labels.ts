import type { GoalEngineKind, GoalFaultCode } from '../shared/contracts';
import type { VisualGoalTone } from './icons';

export function stateLabelKey(tone: VisualGoalTone) {
  switch (tone) {
    case 'active':
      return 'stateActive' as const;
    case 'paused':
      return 'statePaused' as const;
    case 'interrupted':
      return 'stateInterrupted' as const;
    case 'blocked':
      return 'stateBlocked' as const;
    case 'usage_limited':
      return 'stateUsageLimited' as const;
    case 'budget_limited':
      return 'stateBudgetLimited' as const;
    case 'complete':
      return 'stateComplete' as const;
    case 'handoff':
      return 'stateHandoff' as const;
    case 'warning':
      return 'stateWarning' as const;
    case 'idle':
    default:
      return 'stateIdle' as const;
  }
}

export function engineLabelKey(engine: GoalEngineKind) {
  switch (engine) {
    case 'codex-native':
      return 'engineCodexNative' as const;
    case 'claude-native':
      return 'engineClaudeNative' as const;
    case 'antigravity-native':
      return 'engineAntigravityNative' as const;
    case 'opencode-native':
      return 'engineOpenCodeNative' as const;
    case 'plugin-managed':
    default:
      return 'enginePluginManaged' as const;
  }
}

export function faultMessageKey(fault: GoalFaultCode) {
  switch (fault) {
    case 'agent_unavailable':
      return 'faultAgentUnavailable' as const;
    case 'session_changed':
      return 'faultSessionChanged' as const;
    case 'goal_conflict':
      return 'faultGoalConflict' as const;
    case 'no_active_goal':
      return 'faultNoActiveGoal' as const;
    case 'operation_busy':
      return 'faultOperationBusy' as const;
    case 'turn_active':
      return 'faultTurnActive' as const;
    case 'native_unsupported':
      return 'faultNativeUnsupported' as const;
    case 'invalid_objective':
      return 'faultInvalidObjective' as const;
    case 'invalid_addition':
      return 'faultInvalidAddition' as const;
    case 'invalid_checklist':
      return 'faultInvalidChecklist' as const;
    case 'delivery_unconfirmed':
      return 'faultDeliveryUnconfirmed' as const;
    case 'read_failed':
      return 'faultReadFailed' as const;
    case 'write_failed':
      return 'faultWriteFailed' as const;
    case 'handoff_unavailable':
      return 'faultHandoffUnavailable' as const;
  }
}

export function formatProviderName(provider: string): string {
  switch (provider) {
    case 'codex':
      return 'Codex';
    case 'claude':
      return 'Claude Code';
    case 'antigravity':
      return 'Antigravity';
    case 'opencode':
      return 'OpenCode';
    case 'copilot':
    case 'github-copilot':
      return 'GitHub Copilot';
    case 'muse':
    case 'muse-code':
      return 'Muse Code';
    case 'omp':
      return 'Oh My Pi';
    case 'pi':
      return 'Pi';
    case 'hoplite':
      return 'Hoplite';
    default:
      return provider.charAt(0).toUpperCase() + provider.slice(1);
  }
}
