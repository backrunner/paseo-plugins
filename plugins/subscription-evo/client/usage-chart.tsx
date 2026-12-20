import { useEffect, useMemo, useRef, useState } from 'react';
import { Text, View } from 'react-native';
import type { PluginHostProps } from '@getpaseo/plugin/client';
import { HtmlFrame, type HtmlFrameHandle } from '@getpaseo/plugin/client/ui';
import type { UsageDashboardOutput } from '../shared/usage-model';
import { usageChartHtml } from './web';
import { useCopy } from './messages';

export type UsageMetric = 'tokens' | 'cost';

export function formatTokensCompact(n: number): string {
  for (const [base, suffix] of [
    [1e9, 'B'],
    [1e6, 'M'],
    [1e3, 'K'],
  ] as const) {
    if (n >= base) return Number((n / base).toFixed(base === 1e3 ? 1 : 2)) + suffix;
  }
  return String(n);
}

export function formatUsdCompact(n: number): string {
  if (n > 0 && n < 0.0001) return '<$0.0001';
  if (n > 0 && n < 0.01) return '$' + n.toFixed(4);
  return '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function estimate(
  row: { costUsd: number; totalTokens: number; unpricedTokens?: number; partialCost?: boolean },
  unpricedLabel: string,
) {
  if (!row.unpricedTokens && !row.partialCost) return formatUsdCompact(row.costUsd);
  if (row.unpricedTokens && row.unpricedTokens === row.totalTokens) return unpricedLabel;
  return formatUsdCompact(row.costUsd) + '+';
}

export function UsageChartCard({
  theme,
  compact,
  locale,
  metric,
  dashboard,
}: {
  theme: PluginHostProps['theme'];
  compact: boolean;
  locale: string;
  metric: UsageMetric;
  dashboard: UsageDashboardOutput;
}) {
  const c = useCopy();
  const frame = useRef<HtmlFrameHandle>(null);
  const [ready, setReady] = useState(0);
  const [failed, setFailed] = useState(false);
  const cost = metric === 'cost';
  const { series } = dashboard;
  const unpricedLabel = c('未计价', 'Unpriced');
  const payload = useMemo(() => {
    const totals = new Map<string, number>();
    const value = (entry: { tokens: number; costUsd: number }) =>
      cost ? entry.costUsd : entry.tokens;
    for (const point of series) {
      for (const [name, entry] of Object.entries(point.byProvider)) {
        if (value(entry) > 0) totals.set(name, (totals.get(name) ?? 0) + value(entry));
      }
    }
    // Keep every provider in the totals without repeating legend colors.
    const names = [...totals].sort((a, b) => b[1] - a[1]).map(([name]) => name);
    const groups =
      names.length > 5
        ? [...names.slice(0, 4).map((n) => [n]), names.slice(4)]
        : names.map((n) => [n]);
    const points = series.map((pt) => ({
      label: pt.label,
      tokens: pt.totalTokens,
      costUsd: pt.costUsd,
      totalLabel: formatTokensCompact(pt.totalTokens),
      costLabel: estimate(pt, unpricedLabel),
      input: formatTokensCompact(pt.uncachedInputTokens),
      cached: formatTokensCompact(pt.cachedInputTokens),
      writes: pt.cacheWriteTokens ? formatTokensCompact(pt.cacheWriteTokens) : null,
      output: formatTokensCompact(pt.outputTokens),
      segments: groups.map((group) => {
        const amount = group.reduce((sum, name) => {
          const entry = pt.byProvider[name];
          return sum + (entry ? value(entry) : 0);
        }, 0);
        return { amount, label: cost ? formatUsdCompact(amount) : formatTokensCompact(amount) };
      }),
    }));
    return {
      type: 'chart',
      series: points,
      providers: groups.map((group) =>
        group.length === 1 ? group[0] : locale.startsWith('zh') ? '其他' : 'Other',
      ),
      cost,
      zh: locale.startsWith('zh'),
      colors: theme.colors,
      font: theme.fontSize?.sm ?? 12,
    };
  }, [series, cost, locale, unpricedLabel, theme.colors, theme.fontSize?.sm]);

  useEffect(() => {
    if (ready) frame.current?.postMessage(payload);
  }, [ready, payload]);
  const max = Math.max(0, ...payload.series.map((pt) => (cost ? pt.costUsd : pt.tokens)));
  if (!max)
    return (
      <Text
        style={{
          fontSize: theme.fontSize?.base ?? 14,
          color: theme.colors.foregroundMuted,
          paddingVertical: 22,
          textAlign: 'center',
        }}
      >
        {cost
          ? c('这段时间没有可显示的费用', 'No cost recorded for this period')
          : c('暂无 Token 记录', 'No tokens recorded')}
      </Text>
    );
  if (HtmlFrame && !failed)
    return (
      <HtmlFrame
        ref={frame}
        html={usageChartHtml}
        height={compact ? 220 : 260}
        autoHeight={{ min: 160, max: 520 }}
        testID="evo-usage-chart-frame"
        onMessage={(msg) => {
          if (msg && typeof msg === 'object' && 'type' in msg && msg.type === 'frame-ready')
            setReady((n) => n + 1);
        }}
        onError={(event) => {
          if (event.type === 'script' && event.message.includes('ResizeObserver loop')) return;
          setFailed(true);
        }}
      />
    );

  const muted = { color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 };
  return (
    <View style={{ gap: 6 }}>
      <View style={{ height: 130, flexDirection: 'row', gap: 3, alignItems: 'flex-end' }}>
        {payload.series.map((pt, i) => (
          <View
            key={i}
            accessible
            accessibilityLabel={pt.label + ' ' + (cost ? pt.costLabel : pt.totalLabel)}
            style={{
              flex: 1,
              height: `${((cost ? pt.costUsd : pt.tokens) / max) * 100}%`,
              backgroundColor: theme.colors.accent,
              borderRadius: 2,
            }}
          />
        ))}
      </View>
      <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
        <Text style={muted}>{series[0]?.label}</Text>
        <Text style={muted}>{series.at(-1)?.label}</Text>
      </View>
    </View>
  );
}
