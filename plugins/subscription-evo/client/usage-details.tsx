import { useState, type ReactNode } from 'react';
import { Pressable, Text, View, type TextStyle } from 'react-native';
import type { PluginHostProps } from '@getpaseo/plugin/client';
import { Icon, ProviderIcon, TextInput } from '@getpaseo/plugin/client/ui';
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
  dense = false,
  accessibilityLabel,
  children,
}: {
  theme: Theme;
  heading: ReactNode;
  dense?: boolean;
  accessibilityLabel?: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [hover, setHover] = useState(false);
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen(!open)}
        onHoverIn={() => setHover(true)}
        onHoverOut={() => setHover(false)}
        style={({ pressed }) => ({
          flexDirection: 'row',
          alignItems: 'center',
          gap: 10,
          paddingVertical: dense ? 8 : 12,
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
      {row.cacheWriteTokens || row.incompleteCache ? (
        <Detail
          theme={theme}
          label={c('缓存写入', 'Cache writes')}
          value={
            row.incompleteCache
              ? row.cacheWriteTokens
                ? c(
                    `至少 ${row.cacheWriteTokens.toLocaleString()}`,
                    `At least ${row.cacheWriteTokens.toLocaleString()}`,
                  )
                : c('未提供', 'Unavailable')
              : (row.cacheWriteTokens ?? 0).toLocaleString()
          }
        />
      ) : null}
      {row.incompleteCache ? (
        <Text style={usageStyles(theme).muted}>
          {c(
            '缺少部分缓存写入量，无法计算命中率。可在「单价与数据」中核对新回合的 Claude 用量。',
            'Some cache writes are missing, so the hit rate is unavailable. To verify future Claude turns, open Pricing & data.',
          )}
        </Text>
      ) : null}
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
  return row.cacheHitRate != null &&
    row.uncachedInputTokens + row.cachedInputTokens + (row.cacheWriteTokens ?? 0)
    ? Math.round(row.cacheHitRate * 1000) / 10 + '%'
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
    [
      summary.incompleteCache ? c('已知 Token', 'Known tokens') : c('Token 总量', 'Total tokens'),
      tokens(summary.totalTokens),
    ],
    [
      summary.partialCost ||
      (summary.unpricedTokens && summary.unpricedTokens < summary.totalTokens)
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

function ShowAll({
  theme,
  expanded,
  label,
  onPress,
}: {
  theme: Theme;
  expanded: boolean;
  label: string;
  onPress(): void;
}) {
  const [hover, setHover] = useState(false);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ expanded }}
      onPress={onPress}
      onHoverIn={() => setHover(true)}
      onHoverOut={() => setHover(false)}
      style={({ pressed }) => ({
        minHeight: 44,
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: 6,
        backgroundColor: pressed || hover ? theme.colors.surface2 : theme.colors.surface1,
      })}
    >
      <Text style={usageStyles(theme).body}>{label}</Text>
    </Pressable>
  );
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
                label={
                  row.incompleteCache
                    ? c('已知 Token', 'Known tokens')
                    : c('Token 总量', 'Total tokens')
                }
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
                label={
                  row.partialCost
                    ? c('已计价部分', 'Partial est. cost')
                    : c('预估 API 费用', 'Est. API cost')
                }
                value={estimate(row, c('未计价', 'Unpriced'))}
              />
            </Disclosure>
          );
        })}
      </View>
      {sorted.length > limit ? (
        <ShowAll
          theme={theme}
          expanded={all}
          onPress={() => setAll(!all)}
          label={
            all
              ? c('收起', 'Show less')
              : c(`查看全部 ${sorted.length} 个模型`, `Show all ${sorted.length} models`)
          }
        />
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

function labelParts(label: string) {
  return label.split(/\s*[·•]\s*/).filter(Boolean);
}

function quotaStatus(card: CalibratedWindowCard, now: number) {
  const reset = card.resetsAt ? Date.parse(card.resetsAt) : NaN;
  const expired = reset <= now;
  const atLimit = card.remainingPct <= 0;
  const eta = card.etaToLimitMs;
  const limitIn = !expired && !atLimit && eta !== null && eta > 0 && eta < reset - now ? eta : null;
  // Keep the server's order within each urgency level across background refreshes.
  const usageLevel = card.usedPct >= 90 ? 2 : card.usedPct >= 70 ? 1 : 0;
  const priority = expired ? -1 : atLimit ? 4 : limitIn ? 3 : usageLevel;
  return { reset, expired, atLimit, limitIn, priority, usageLevel };
}

function QuotaBreakdown({ theme, card }: { theme: Theme; card: CalibratedWindowCard }) {
  const c = useCopy();
  const { muted, number } = usageStyles(theme);
  const showShare = card.modelShares.some((m) => m.estimatedQuotaPct !== null);
  const [width, setWidth] = useState(0);
  const cost = estimate(
    {
      costUsd: card.windowLocalCostUsd,
      totalTokens: card.windowLocalTokens,
      unpricedTokens: card.windowUnpricedTokens,
      partialCost: card.windowPartialCost,
    },
    c('未计价', 'Unpriced'),
  );
  if (!card.modelShares.length) {
    return (
      <Detail
        theme={theme}
        label={c('本期 Paseo 用量', 'Paseo usage')}
        value={`${tokens(card.windowLocalTokens)} tokens (${cost})`}
      />
    );
  }
  const stacked = width > 0 && width < (muted.fontSize ?? 12) * (showShare ? 28 : 24);
  const values = (token: string, cost: string, share: string, header = false) => (
    <View
      style={{
        flexDirection: 'row',
        gap: 8,
        ...(stacked ? {} : { width: showShare ? '56%' : '40%' }),
      }}
    >
      {(showShare ? [token, cost, share] : [token, cost]).map((value, i) => (
        <Text
          key={i}
          style={[
            muted,
            number,
            {
              flex: 1,
              textAlign: stacked && i === 0 ? 'left' : 'right',
              color: header ? theme.colors.foregroundMuted : theme.colors.foreground,
            },
          ]}
        >
          {value}
        </Text>
      ))}
    </View>
  );
  const rowStyle = stacked
    ? { gap: 3 }
    : { flexDirection: 'row' as const, alignItems: 'baseline' as const, gap: 6 };
  const name = [muted, stacked ? { color: theme.colors.foreground } : { flex: 1, minWidth: 0 }];
  return (
    <View
      onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
      style={{
        gap: stacked ? 10 : 6,
        paddingTop: 10,
        borderTopWidth: 1,
        borderColor: theme.colors.border,
      }}
    >
      <View style={rowStyle}>
        <Text style={name}>{c('本期 Paseo 用量', 'Paseo usage')}</Text>
        {values('Tokens', c('费用', 'Cost'), c('预估占比', 'Est. share'), true)}
      </View>
      {card.modelShares.map((m) => (
        <View key={JSON.stringify([m.provider, m.model])} style={rowStyle}>
          <Text selectable style={name}>
            {m.model}
          </Text>
          {values(
            tokens(m.tokens),
            estimate({ ...m, totalTokens: m.tokens }, c('未计价', 'Unpriced')),
            m.estimatedQuotaPct === null ? '—' : percent(m.estimatedQuotaPct),
          )}
        </View>
      ))}
      <View style={rowStyle}>
        <Text style={name}>{c('合计', 'Total')}</Text>
        {values(tokens(card.windowLocalTokens), cost, '')}
      </View>
    </View>
  );
}

type QuotaWindow = { card: CalibratedWindowCard; status: ReturnType<typeof quotaStatus> };

function QuotaRow({ theme, card, now, status }: QuotaWindow & { theme: Theme; now: number }) {
  const c = useCopy();
  const windowLabel = labelParts(card.windowLabel)
    .map((part) => c(windowLabels.get(part.toLowerCase()) ?? part, part))
    .join(' ');
  const { body, muted, number } = usageStyles(theme);
  const colors = statusColors(theme);
  const { reset, expired, atLimit, limitIn, usageLevel } = status;
  const tone = expired
    ? colors.muted
    : atLimit || usageLevel === 2
      ? colors.danger
      : usageLevel === 1
        ? colors.warning
        : theme.colors.accent;
  const resetText = expired
    ? c('等待更新', 'Awaiting update')
    : Number.isFinite(reset)
      ? c(`${duration(reset - now, c)}后重置`, `Resets in ${duration(reset - now, c)}`)
      : c('重置时间未知', 'Reset time unknown');
  const usage = (expired ? c('上次', 'Last') : c('已用', 'Used')) + ' ' + percent(card.usedPct);
  const warning = limitIn
    ? c(`预计 ${duration(limitIn, c)}后用尽`, `Limit in ~${duration(limitIn, c)}`)
    : null;
  const confidence = {
    none: '—',
    low: c('低', 'Low'),
    medium: c('中', 'Medium'),
    high: c('高', 'High'),
  }[card.confidence];
  return (
    <Disclosure
      theme={theme}
      dense
      accessibilityLabel={[
        card.sourceLabel,
        card.accountLabel,
        card.planLabel,
        windowLabel,
        usage,
        resetText,
        warning,
      ]
        .flatMap((part) => (part ? labelParts(part) : []))
        .join(c('，', ', '))}
      heading={
        <View style={{ gap: 4 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
            <Text style={[body, { minWidth: '20%', maxWidth: '45%', flexShrink: 1 }]}>
              {windowLabel}
            </Text>
            <View style={{ flex: 1 }}>
              <Meter theme={theme} pct={card.usedPct} color={tone} />
            </View>
            <Text
              style={[
                body,
                number,
                { fontWeight: '500', textAlign: 'right', minWidth: (body.fontSize ?? 14) * 5 },
              ]}
            >
              {usage}
            </Text>
          </View>
          <View
            style={{
              flexDirection: 'row',
              flexWrap: 'wrap',
              justifyContent: 'space-between',
              columnGap: 8,
              rowGap: 2,
            }}
          >
            <Text style={muted}>{resetText}</Text>
            {warning ? <Text style={[muted, { color: colors.warning }]}>{warning}</Text> : null}
          </View>
        </View>
      }
    >
      {!expired ? (
        <>
          <Detail
            theme={theme}
            label={c('剩余额度', 'Remaining')}
            value={percent(card.remainingPct)}
          />
          {card.burnRatePctPerHour !== null ? (
            <Detail
              theme={theme}
              label={c('每小时用量', 'Hourly usage')}
              value={
                percent(card.burnRatePctPerHour) +
                (card.burnRateUsdPerHour !== null ? ` (${usd(card.burnRateUsdPerHour)})` : '')
              }
            />
          ) : null}
          {card.projectedPctAtReset !== null && !atLimit && !limitIn ? (
            <Detail
              theme={theme}
              label={c('重置前预计用量', 'Projected at reset')}
              value={percent(card.projectedPctAtReset)}
            />
          ) : null}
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
                  `${confidence}（${card.sampleCount} 个样本）`,
                  `${confidence} (${card.sampleCount} ${card.sampleCount === 1 ? 'sample' : 'samples'})`,
                )}
              />
            </>
          ) : (
            <Text style={muted}>
              {c('样本不足，暂无法估算额度。', 'More samples needed to estimate the budget.')}
            </Text>
          )}
          <QuotaBreakdown theme={theme} card={card} />
          {card.externalDriftDetected ? (
            <Text style={muted}>
              {c('部分用量可能来自 Paseo 之外。', 'Some usage may be from outside Paseo.')}
            </Text>
          ) : null}
        </>
      ) : null}
      <Text style={[muted, number, { marginTop: expired ? 0 : 6 }]}>
        {c('报告时间', 'Reported')} {new Date(card.fetchedAt).toLocaleString()}
      </Text>
    </Disclosure>
  );
}

function quotaGroups(quotas: CalibratedWindowCard[], now: number) {
  const groups = new Map<
    string,
    { key: string; first: CalibratedWindowCard; windows: QuotaWindow[]; priority: number }
  >();
  for (const card of quotas) {
    const key = JSON.stringify([card.sourceId, card.reportId, card.accountLabel, card.planLabel]);
    const group = groups.get(key) ?? { key, first: card, windows: [], priority: -1 };
    const status = quotaStatus(card, now);
    group.windows.push({ card, status });
    group.priority = Math.max(group.priority, status.priority);
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => b.priority - a.priority);
}

const previewLimit = 3;

export function QuotaUsage({ theme, quotas }: { theme: Theme; quotas: CalibratedWindowCard[] }) {
  const c = useCopy();
  const { title, body, muted } = usageStyles(theme);
  const [search, setSearch] = useState('');
  const [all, setAll] = useState(false);
  const now = Date.now();
  const groups = quotaGroups(quotas, now);
  const many = groups.length > previewLimit;
  const query = many ? search.trim().toLowerCase() : '';
  const visible = query
    ? groups.filter(({ first }) =>
        [first.sourceLabel, first.sourceId, first.accountLabel, first.planLabel].some(
          (v) => v && labelParts(v).join(' ').toLowerCase().includes(query),
        ),
      )
    : groups.slice(0, all ? undefined : previewLimit);
  const searchLabel = c('搜索服务商或账号', 'Search providers or accounts');
  const toggle = all
    ? c('收起订阅', 'Show fewer subscriptions')
    : c(`查看全部 ${groups.length} 个订阅`, `Show all ${groups.length} subscriptions`);
  return (
    <View style={{ gap: 10 }}>
      <Text style={title}>{c('当前订阅额度', 'Current subscription limits')}</Text>
      {many ? (
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            borderRadius: 7,
            backgroundColor: theme.colors.surface1,
            paddingLeft: 10,
            gap: 8,
          }}
        >
          <Icon name="Search" size={15} color={theme.colors.foregroundMuted} />
          <TextInput
            accessibilityLabel={searchLabel}
            placeholder={searchLabel}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[body, { flex: 1, minWidth: 0, minHeight: 44, paddingVertical: 6 }]}
            value={search}
            onChangeText={setSearch}
            autoCorrect={false}
            autoCapitalize="none"
          />
          {search ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={c('清空搜索', 'Clear search')}
              onPress={() => setSearch('')}
              style={{ width: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' }}
            >
              <Icon name="X" size={15} color={theme.colors.foregroundMuted} />
            </Pressable>
          ) : null}
        </View>
      ) : null}
      {visible.map(({ key, first, windows }, i) => (
        <View
          key={key}
          style={{
            borderTopColor: theme.colors.border,
            borderTopWidth: i ? 1 : 0,
            paddingTop: i ? 14 : 4,
            gap: 3,
          }}
        >
          <View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              gap: 8,
              flexWrap: 'wrap',
              rowGap: 4,
            }}
          >
            <ProviderIcon provider={first.sourceId} size={16} color={theme.colors.foreground} />
            <Text style={[body, { fontWeight: '600', flexShrink: 1 }]}>
              {labelParts(first.sourceLabel).join(' ')}
            </Text>
            {first.planLabel ? (
              <Text style={[muted, { flexShrink: 1 }]}>
                {labelParts(first.planLabel).join(' ')}
              </Text>
            ) : null}
            {first.accountLabel ? (
              <Text selectable style={[muted, { marginLeft: 'auto', flexShrink: 1 }]}>
                {labelParts(first.accountLabel).join(' ')}
              </Text>
            ) : null}
          </View>
          <View style={{ marginHorizontal: -10 }}>
            {windows.map((item) => (
              <QuotaRow key={item.card.windowKey} theme={theme} {...item} now={now} />
            ))}
          </View>
        </View>
      ))}
      {!visible.length ? (
        <Text style={muted}>
          {query
            ? c('没有匹配的订阅', 'No matching subscriptions')
            : c('暂无订阅额度报告', 'No quota reports yet')}
        </Text>
      ) : null}
      {many && !query ? (
        <ShowAll theme={theme} expanded={all} onPress={() => setAll(!all)} label={toggle} />
      ) : null}
    </View>
  );
}
