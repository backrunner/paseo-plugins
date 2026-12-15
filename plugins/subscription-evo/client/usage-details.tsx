import { useState, type ReactNode } from 'react';
import { Pressable, Text, View, type TextStyle } from 'react-native';
import type { PluginHostProps } from '@getpaseo/plugin/client';
import { Icon, ProviderIcon } from '@getpaseo/plugin/client/ui';
import type {
  CalibratedWindowCard,
  UsageDashboardOutput,
  UsageModelBreakdown,
} from '../shared/usage-model';
import { statusColors, useCopy } from './messages';
import {
  formatTokensCompact as tokens,
  formatUsdCompact as usd,
  estimate,
  type UsageMetric,
} from './usage-chart';

type Theme = PluginHostProps['theme'];
type Copy = ReturnType<typeof useCopy>;

export function usageStyles({ colors, fontSize }: Theme) {
  const number: TextStyle = { fontVariant: ['tabular-nums'] };
  const body: TextStyle = { color: colors.foreground, fontSize: fontSize?.base ?? 14 };
  const muted: TextStyle = { color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 12 };
  const title: TextStyle = { ...body, fontWeight: '600', fontSize: fontSize?.lg ?? 16 };
  return { body, muted, title, number };
}

function Disclosure({
  theme,
  heading,
  children,
}: {
  theme: Theme;
  heading: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [hover, setHover] = useState(false);
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen(!open)}
        onHoverIn={() => setHover(true)}
        onHoverOut={() => setHover(false)}
        style={({ pressed }) => ({
          flexDirection: 'row',
          alignItems: 'center',
          gap: 10,
          paddingVertical: 12,
          paddingHorizontal: 10,
          minHeight: 46,
          borderRadius: 8,
          backgroundColor: pressed
            ? theme.colors.surface2
            : hover
              ? theme.colors.surface1
              : 'transparent',
        })}
      >
        <View style={{ flex: 1, minWidth: 0 }}>{heading}</View>
        <Icon
          name={open ? 'ChevronUp' : 'ChevronDown'}
          color={theme.colors.foregroundMuted}
          size={15}
        />
      </Pressable>
      {open ? (
        <View style={{ gap: 8, paddingHorizontal: 10, paddingTop: 2, paddingBottom: 14 }}>
          {children}
        </View>
      ) : null}
    </View>
  );
}

function Detail({ theme, label, value }: { theme: Theme; label: string; value: string }) {
  const { body, muted, number } = usageStyles(theme);
  return (
    <View
      style={{
        flexDirection: 'row',
        gap: 12,
        alignItems: 'baseline',
        justifyContent: 'space-between',
        flexWrap: 'wrap',
        rowGap: 2,
      }}
    >
      <Text style={[muted, { flexShrink: 1 }]}>{label}</Text>
      <Text style={[body, number, { fontSize: muted.fontSize }]}>{value}</Text>
    </View>
  );
}

function TokenDetails({
  theme,
  row,
}: {
  theme: Theme;
  row: UsageDashboardOutput['summary'] | UsageModelBreakdown;
}) {
  const c = useCopy();
  return (
    <>
      <Detail
        theme={theme}
        label={c('未缓存输入', 'Uncached input')}
        value={row.uncachedInputTokens.toLocaleString()}
      />
      <Detail
        theme={theme}
        label={c('缓存读取', 'Cached input')}
        value={row.cachedInputTokens.toLocaleString()}
      />
      <Detail theme={theme} label={c('输出', 'Output')} value={row.outputTokens.toLocaleString()} />
      {row.reportedCostUsd > 0 ? (
        <Detail
          theme={theme}
          label={c('服务商报告费用', 'Provider-reported cost')}
          value={usd(row.reportedCostUsd)}
        />
      ) : null}
      {row.unpricedTokens ? (
        <Detail
          theme={theme}
          label={c('未计价 Token', 'Unpriced tokens')}
          value={row.unpricedTokens.toLocaleString()}
        />
      ) : null}
    </>
  );
}

function hitRate(row: UsageDashboardOutput['summary'] | UsageModelBreakdown) {
  return row.uncachedInputTokens + row.cachedInputTokens
    ? Math.round(row.cacheHitRate * 100) + '%'
    : '—';
}

export function UsageSummary({
  theme,
  compact,
  summary,
}: {
  theme: Theme;
  compact: boolean;
  summary: UsageDashboardOutput['summary'];
}) {
  const c = useCopy();
  const { muted, title, number } = usageStyles(theme);
  const items = [
    [c('Token 总量', 'Total tokens'), tokens(summary.totalTokens)],
    [
      summary.unpricedTokens && summary.unpricedTokens < summary.totalTokens
        ? c('已计价部分', 'Partial est. cost')
        : c('预估 API 费用', 'Est. API cost'),
      estimate(summary, c('未计价', 'Unpriced')),
    ],
    [c('缓存命中率', 'Cache hit rate'), hitRate(summary)],
    [c('对话轮次', 'Turns'), summary.turns.toLocaleString()],
  ];
  return (
    <View
      style={{
        backgroundColor: theme.colors.surface1,
        borderRadius: 10,
        paddingHorizontal: compact ? 4 : 10,
      }}
    >
      <Disclosure
        theme={theme}
        heading={
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', rowGap: 14 }}>
            {items.map(([label, value]) => (
              <View key={label} style={{ width: compact ? '50%' : '25%', gap: 4, paddingRight: 4 }}>
                <Text style={muted}>{label}</Text>
                <Text
                  style={[
                    title,
                    number,
                    {
                      fontSize: compact
                        ? (theme.fontSize?.xl ?? 18)
                        : (theme.fontSize?.['2xl'] ?? 22),
                    },
                  ]}
                >
                  {value}
                </Text>
              </View>
            ))}
          </View>
        }
      >
        <TokenDetails theme={theme} row={summary} />
        <Detail
          theme={theme}
          label={c('服务商 / 模型', 'Providers / models')}
          value={summary.activeProviders + ' / ' + summary.activeModels}
        />
      </Disclosure>
    </View>
  );
}

function Meter({ theme, pct, color }: { theme: Theme; pct: number; color: string }) {
  return (
    <View
      style={{
        height: 5,
        borderRadius: 3,
        backgroundColor: theme.colors.surface2,
        overflow: 'hidden',
      }}
    >
      <View
        style={{
          height: '100%',
          width: `${Math.max(0, Math.min(100, pct))}%`,
          borderRadius: 3,
          backgroundColor: color,
        }}
      />
    </View>
  );
}

function percent(value: number) {
  return value > 0 && value < 0.1 ? '<0.1%' : Number(value.toFixed(1)) + '%';
}

export function ModelUsage({
  theme,
  data,
  metric,
}: {
  theme: Theme;
  data: UsageDashboardOutput;
  metric: UsageMetric;
}) {
  const c = useCopy();
  const [all, setAll] = useState(false);
  const { title, muted, body, number } = usageStyles(theme);
  const amount = (v: UsageModelBreakdown | UsageDashboardOutput['summary']) =>
    metric === 'tokens' ? v.totalTokens : v.costUsd;
  const sorted = [...data.byModel].sort((a, b) => amount(b) - amount(a));
  const total = amount(data.summary);
  const limit = 5;
  return (
    <View style={{ gap: 6 }}>
      <View
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
        }}
      >
        <Text style={title}>{c('模型用量', 'Models')}</Text>
        <Text style={muted}>
          {metric === 'tokens'
            ? c('按 Token 占比', 'Share of tokens')
            : c('按费用占比', 'Share of cost')}
        </Text>
      </View>
      <View style={{ marginHorizontal: -10 }}>
        {sorted.slice(0, all ? undefined : limit).map((row) => {
          const pct = total ? (amount(row) / total) * 100 : 0;
          return (
            <Disclosure
              key={JSON.stringify([row.provider, row.model])}
              theme={theme}
              heading={
                <View style={{ gap: 8 }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                    <ProviderIcon
                      provider={row.provider}
                      size={16}
                      color={theme.colors.foreground}
                    />
                    <Text numberOfLines={1} style={[body, { flex: 1, fontWeight: '500' }]}>
                      {row.model}
                    </Text>
                    <Text style={[body, number]}>
                      {metric === 'tokens'
                        ? tokens(row.totalTokens)
                        : estimate(row, c('未计价', 'Unpriced'))}
                    </Text>
                    <Text style={[muted, number, { minWidth: 48, textAlign: 'right' }]}>
                      {total && !(metric === 'cost' && row.unpricedTokens === row.totalTokens)
                        ? percent(pct)
                        : '—'}
                    </Text>
                  </View>
                  <Meter theme={theme} pct={pct} color={theme.colors.accent} />
                </View>
              }
            >
              <Text selectable style={muted}>
                {row.provider} / {row.model}
              </Text>
              <Detail
                theme={theme}
                label={c('Token 总量', 'Total tokens')}
                value={row.totalTokens.toLocaleString()}
              />
              <TokenDetails theme={theme} row={row} />
              <Detail
                theme={theme}
                label={c('缓存命中率', 'Cache hit rate')}
                value={hitRate(row)}
              />
              <Detail
                theme={theme}
                label={c('对话轮次', 'Turns')}
                value={row.turns.toLocaleString()}
              />
              <Detail
                theme={theme}
                label={c('预估 API 费用', 'Est. API cost')}
                value={estimate(row, c('未计价', 'Unpriced'))}
              />
            </Disclosure>
          );
        })}
      </View>
      {sorted.length > limit ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: all }}
          onPress={() => setAll(!all)}
          style={({ pressed }) => ({
            minHeight: 40,
            alignItems: 'center',
            justifyContent: 'center',
            borderRadius: 6,
            backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1,
          })}
        >
          <Text style={body}>
            {all
              ? c('收起', 'Show less')
              : c(`查看全部 ${sorted.length} 个模型`, `Show all ${sorted.length} models`)}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function duration(ms: number, c: Copy) {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  const hours = Math.floor(minutes / 60);
  if (hours >= 24)
    return (
      c(`${Math.floor(hours / 24)} 天`, `${Math.floor(hours / 24)}d`) +
      (hours % 24 ? c(` ${hours % 24} 小时`, ` ${hours % 24}h`) : '')
    );
  return [
    hours ? c(`${hours} 小时`, `${hours}h`) : '',
    minutes % 60 ? c(`${minutes % 60} 分钟`, `${minutes % 60}m`) : '',
  ]
    .filter(Boolean)
    .join(' ');
}

const windowLabels = new Map([
  ['session', '会话'],
  ['5 hours', '5 小时'],
  ['weekly', '每周'],
  ['daily', '每日'],
  ['monthly', '每月'],
]);

function QuotaRow({ theme, card, now }: { theme: Theme; card: CalibratedWindowCard; now: number }) {
  const c = useCopy();
  const windowLabel = card.windowLabel
    .split(' · ')
    .map((part) => c(windowLabels.get(part.toLowerCase()) ?? part, part))
    .join(' · ');
  const { body, muted, number } = usageStyles(theme);
  const colors = statusColors(theme);
  const tone =
    card.usedPct >= 90 ? colors.danger : card.usedPct >= 70 ? colors.warning : theme.colors.accent;
  const reset = card.resetsAt ? Date.parse(card.resetsAt) : NaN;
  const expired = reset <= now;
  const resetText = expired
    ? c('等待更新', 'Awaiting update')
    : Number.isFinite(reset)
      ? c(`${duration(reset - now, c)}后重置`, `Resets in ${duration(reset - now, c)}`)
      : c('重置时间未知', 'Reset time unknown');
  const confidence = {
    none: '',
    low: c('低', 'Low'),
    medium: c('中', 'Medium'),
    high: c('高', 'High'),
  }[card.confidence];
  const atLimit = card.remainingPct <= 0;
  const eta = card.etaToLimitMs;
  const risk = !expired && !atLimit && eta !== null && eta > 0 && eta < reset - now;
  return (
    <Disclosure
      theme={theme}
      heading={
        <View style={{ gap: 7 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <ProviderIcon provider={card.sourceId} size={16} color={theme.colors.foreground} />
            <Text style={[body, { flex: 1, fontWeight: '500' }]} numberOfLines={1}>
              {card.sourceLabel} · {windowLabel}
            </Text>
            <Text style={[body, number, { fontWeight: '500' }]}>
              {expired ? c('上次', 'Last') : c('已用', 'Used')} {percent(card.usedPct)}
            </Text>
          </View>
          <Meter theme={theme} pct={card.usedPct} color={expired ? colors.muted : tone} />
          <View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              gap: 8,
              flexWrap: 'wrap',
              rowGap: 2,
            }}
          >
            <Text style={muted}>{resetText}</Text>
            {risk ? (
              <Text style={[muted, { color: colors.warning }]}>
                {c(`预计 ${duration(eta, c)}后用尽`, `Limit in ~${duration(eta, c)}`)}
              </Text>
            ) : null}
            {!risk && (card.accountLabel || card.planLabel) ? (
              <Text style={[muted, { flex: 1, textAlign: 'right' }]} numberOfLines={1}>
                {card.accountLabel || card.planLabel}
              </Text>
            ) : null}
          </View>
        </View>
      }
    >
      {card.accountLabel || card.planLabel ? (
        <Text selectable style={muted}>
          {[card.planLabel, card.accountLabel].filter(Boolean).join(' · ')}
        </Text>
      ) : null}
      <Detail
        theme={theme}
        label={c('报告时间', 'Reported')}
        value={new Date(card.fetchedAt).toLocaleString()}
      />
      {!expired ? (
        <>
          <Detail
            theme={theme}
            label={c('剩余额度', 'Remaining')}
            value={percent(card.remainingPct)}
          />
          {card.estimatedBudgetUsd !== null && card.estimatedRemainingUsd !== null ? (
            <>
              <Detail
                theme={theme}
                label={c('预估剩余 / 总额度', 'Est. left / budget')}
                value={usd(card.estimatedRemainingUsd) + ' / ' + usd(card.estimatedBudgetUsd)}
              />
              <Detail
                theme={theme}
                label={c('估算可信度', 'Confidence')}
                value={c(
                  `${confidence} · ${card.sampleCount} 个样本`,
                  `${confidence} · ${card.sampleCount} ${card.sampleCount === 1 ? 'sample' : 'samples'}`,
                )}
              />
            </>
          ) : (
            <Text style={muted}>
              {c('样本不足，暂无法估算额度。', 'More samples needed to estimate the budget.')}
            </Text>
          )}
          <Detail
            theme={theme}
            label={c('本期 Paseo 用量', 'Paseo this window')}
            value={tokens(card.windowLocalTokens) + ' tokens · ' + usd(card.windowLocalCostUsd)}
          />
          {card.burnRatePctPerHour !== null ? (
            <Detail
              theme={theme}
              label={c('每小时用量', 'Hourly usage')}
              value={
                percent(card.burnRatePctPerHour) +
                (card.burnRateUsdPerHour !== null ? ' · ' + usd(card.burnRateUsdPerHour) : '')
              }
            />
          ) : null}
          {card.projectedPctAtReset !== null && !atLimit && !risk ? (
            <Detail
              theme={theme}
              label={c('重置前预计用量', 'Projected at reset')}
              value={percent(card.projectedPctAtReset)}
            />
          ) : null}
          {card.externalDriftDetected ? (
            <Text style={muted}>
              {c('部分用量可能来自 Paseo 之外。', 'Some usage may be from outside Paseo.')}
            </Text>
          ) : null}
          {card.modelShares.length > 0 ? (
            <Text style={[body, { marginTop: 4, fontWeight: '500' }]}>
              {c('模型用量与预估额度占比', 'Model usage and estimated quota share')}
            </Text>
          ) : null}
          {card.modelShares.map((m) => (
            <Detail
              key={m.model}
              theme={theme}
              label={m.model}
              value={
                tokens(m.tokens) +
                ' · ' +
                usd(m.costUsd) +
                (m.estimatedQuotaPct !== null ? ' · ' + percent(m.estimatedQuotaPct) : '')
              }
            />
          ))}
        </>
      ) : null}
    </Disclosure>
  );
}

export function QuotaUsage({ theme, quotas }: { theme: Theme; quotas: CalibratedWindowCard[] }) {
  const c = useCopy();
  const { title, muted } = usageStyles(theme);
  const now = Date.now();
  return (
    <View style={{ gap: 6 }}>
      <Text style={title}>{c('当前订阅额度', 'Current subscription limits')}</Text>
      <View style={{ marginHorizontal: -10 }}>
        {quotas.map((card) => (
          <QuotaRow key={card.windowKey} theme={theme} card={card} now={now} />
        ))}
      </View>
      {!quotas.length ? (
        <Text style={muted}>{c('暂无订阅额度报告', 'No quota reports yet')}</Text>
      ) : null}
    </View>
  );
}
