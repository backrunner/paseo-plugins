import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { useQuery } from '@tanstack/react-query';
import {
  useRpc,
  useTranslation,
  type PluginClientContext,
  type PluginHostProps,
  type PluginScreenProps,
  type PluginSidebarItemProps,
} from '@getpaseo/plugin/client';
import {
  Icon,
  ScrollView,
  SettingsCard,
  SettingsSelect,
  SidebarRow,
} from '@getpaseo/plugin/client/ui';
import * as rpc from '../shared/contracts';
import type { UsagePeriod } from '../shared/usage-model';
import { useOnHostOnline } from './connection';
import { messages, useCopy } from './messages';
import { Button } from './panel';
import { formatUsdCompact, UsageChartCard, type UsageMetric } from './usage-chart';
import { ModelUsage, QuotaUsage, UsageSummary, usageStyles } from './usage-details';

const SCREEN_ID = 'usage';
export function registerUsage(client: PluginClientContext) {
  const remove = [
    client.addScreen({
      id: SCREEN_ID,
      title: messages.message('usage'),
      Component: function UsageDashboardScreen(props: PluginScreenProps) {
        return <UsageScreen key={props.host.id} {...props} openSettings={client.openSettings} />;
      },
    }),
    client.addCommandCenterItem({
      id: SCREEN_ID,
      icon: 'BarChart3',
      title: messages.message('usage'),
      context: 'global',
      onSelect: ({ openScreen }) => openScreen({ screenId: SCREEN_ID }),
    }),
  ];

  if (typeof client.addSidebarFooterItem === 'function' && typeof SidebarRow === 'function') {
    remove.push(
      client.addSidebarFooterItem({
        id: SCREEN_ID,
        title: messages.message('usage'),
        Component: function UsageSidebarItem({
          host,
          theme,
          layout,
          currentScreen,
          openScreen,
        }: PluginSidebarItemProps) {
          const { t } = useTranslation(messages);
          const [hovered, setHovered] = useState(false);
          const readSummary = useRpc(rpc.usageSummary);
          const tzOffsetMinutes = new Date().getTimezoneOffset();
          const summaryQuery = useQuery({
            queryKey: ['evo-usage-summary', host.id, tzOffsetMinutes],
            queryFn: () => readSummary({ tzOffsetMinutes }),
            refetchInterval: 30_000,
            retry: false,
          });
          useOnHostOnline(host.id, () => {
            void summaryQuery.refetch();
          });
          const cost = summaryQuery.data?.todayCostUsd ?? 0;
          const label = t('usage');
          const active = currentScreen?.screenId === SCREEN_ID;
          const onPress = () => openScreen({ screenId: SCREEN_ID });
          const size = theme.fontSize?.sm ?? 12;
          const { colors } = theme;
          const trailing =
            cost > 0 ? (
              <Text
                style={{
                  color: colors.foregroundMuted,
                  fontSize: size,
                  fontVariant: ['tabular-nums'],
                }}
              >
                {`≈${formatUsdCompact(cost)}`}
              </Text>
            ) : undefined;
          // The compact More sheet uses standard menu rows. On desktop the
          // adjacent quota strip uses the small interface type scale.
          if (layout.compact)
            return (
              <SidebarRow
                icon="BarChart3"
                label={label}
                active={active}
                trailing={trailing}
                onPress={onPress}
              />
            );
          return (
            <Pressable
              testID="plugin-sidebar-footer-subscription-evo-usage"
              accessibilityRole="button"
              accessibilityLabel={label}
              aria-selected={active}
              onPress={onPress}
              onHoverIn={() => setHovered(true)}
              onHoverOut={() => setHovered(false)}
              style={({ pressed }) => ({
                flexDirection: 'row',
                alignItems: 'center',
                minHeight: 28,
                paddingVertical: 4,
                paddingLeft: 7,
                paddingRight: 8,
                gap: 7,
                borderRadius: 8,
                backgroundColor: active || hovered || pressed ? colors.border : 'transparent',
              })}
            >
              <Icon
                name="BarChart3"
                size={16}
                color={active ? colors.foreground : colors.foregroundMuted}
              />
              <Text
                numberOfLines={1}
                style={{ flex: 1, fontSize: size, lineHeight: size + 4, color: colors.foreground }}
              >
                {label}
              </Text>
              {trailing}
            </Pressable>
          );
        },
      }),
    );
  }

  return () => {
    remove.forEach((off) => off());
  };
}

type ControlProps = Pick<PluginHostProps, 'theme'> & { compact: boolean };

function Tool({
  theme,
  compact,
  icon,
  title,
  onPress,
  disabled = false,
  active,
  label,
}: ControlProps & {
  icon: string;
  title: string;
  onPress(): void;
  disabled?: boolean;
  active?: boolean;
  label?: string;
}) {
  const [hover, setHover] = useState(false);
  const { colors } = theme;
  const color = active ? colors.accent : colors.foreground;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={title}
      disabled={disabled}
      accessibilityState={{ disabled, expanded: active }}
      onPress={onPress}
      onHoverIn={() => setHover(true)}
      onHoverOut={() => setHover(false)}
      style={({ pressed }) => ({
        minWidth: compact ? 44 : 32,
        minHeight: compact ? 44 : 32,
        paddingHorizontal: label ? 8 : 0,
        alignItems: 'center',
        justifyContent: 'center',
        flexDirection: 'row',
        gap: 6,
        borderRadius: 7,
        opacity: disabled ? 0.35 : 1,
        backgroundColor:
          !disabled && (pressed || active || hover) ? colors.surface2 : 'transparent',
      })}
    >
      <Icon name={icon} color={color} size={compact ? 18 : 16} />
      {label ? (
        <Text style={{ fontSize: theme.fontSize?.sm ?? 12, fontWeight: '500', color }}>
          {label}
        </Text>
      ) : null}
    </Pressable>
  );
}

function Segments<T extends string>({
  theme,
  compact,
  options,
  value,
  onSelect,
}: ControlProps & {
  options: readonly [T, string][];
  value: T;
  onSelect: (key: T) => void;
}) {
  const { colors } = theme;
  const [hover, setHover] = useState('');
  return (
    <View
      style={{
        flexDirection: 'row',
        borderRadius: 8,
        padding: 3,
        gap: 2,
        backgroundColor: colors.surface2,
      }}
    >
      {options.map(([key, label]) => {
        const selected = value === key;
        return (
          <Pressable
            key={key}
            accessibilityRole="button"
            accessibilityLabel={label}
            accessibilityState={{ selected }}
            onPress={() => onSelect(key)}
            onHoverIn={() => setHover(key)}
            onHoverOut={() => setHover('')}
            style={({ pressed }) => ({
              minHeight: compact ? 34 : 26,
              minWidth: compact ? 38 : 36,
              justifyContent: 'center',
              alignItems: 'center',
              paddingHorizontal: compact ? 6 : 12,
              borderRadius: 6,
              backgroundColor: selected
                ? colors.surface0
                : hover === key || pressed
                  ? colors.surface1
                  : 'transparent',
            })}
          >
            <Text
              style={{
                color: selected ? colors.foreground : colors.foregroundMuted,
                fontWeight: '600',
                fontSize: theme.fontSize?.sm ?? 12,
              }}
            >
              {label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

function options(values: string[], selected: string, all: string) {
  return [
    { value: '', label: all },
    ...Array.from(new Set([...values, selected]))
      .filter(Boolean)
      .map((value) => ({ value, label: value })),
  ];
}

function UsageScreen({
  theme,
  layout,
  host,
  openScreen,
  openSettings,
}: PluginScreenProps & { openSettings(id: string): void }) {
  const c = useCopy();
  const { locale, t } = useTranslation(messages);
  const fetchDashboard = useRpc(rpc.usageDashboard);
  const [width, setWidth] = useState(0);
  const compact = layout.compact || (width > 0 && width < 730);
  const columns = width >= 852;
  const [period, setPeriod] = useState<UsagePeriod>('day');
  const [offset, setOffset] = useState(0);
  const [metric, setMetric] = useState<UsageMetric>('tokens');
  const [showFilters, setShowFilters] = useState(false);
  const [provider, setProvider] = useState('');
  const [model, setModel] = useState('');
  const tzOffsetMinutes = new Date().getTimezoneOffset();
  const query = useQuery({
    queryKey: ['evo-usage-dashboard', host.id, period, offset, provider, model, tzOffsetMinutes],
    queryFn: () =>
      fetchDashboard({
        period,
        offset,
        ...(provider ? { provider } : {}),
        ...(model ? { model } : {}),
        tzOffsetMinutes,
      }),
    refetchInterval: 15_000,
    retry: false,
  });
  useOnHostOnline(host.id, () => {
    void query.refetch();
  });
  const data = query.data;
  const controls = { theme, compact };
  const { title, body, muted } = usageStyles(theme);
  const filtered = !!(provider || model);
  const hasUsage = !!data?.byModel.length;
  const resetFilters = () => {
    setProvider('');
    setModel('');
  };
  const periodTitle = {
    day: c('今天', 'Today'),
    week: c('本周', 'This week'),
    month: c('本月', 'This month'),
  }[period];
  const dateNav = (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
      <Tool
        {...controls}
        icon="ChevronLeft"
        title={c('上个周期', 'Previous period')}
        disabled={offset <= -24}
        onPress={() => setOffset((o) => Math.max(-24, o - 1))}
      />
      <Text
        style={[
          body,
          { flexShrink: 1, textAlign: 'center', fontWeight: '500', fontVariant: ['tabular-nums'] },
        ]}
      >
        {data?.rangeLabel.replace(' ~ ', ' – ') ?? (offset ? '…' : periodTitle)}
      </Text>
      <Tool
        {...controls}
        icon="ChevronRight"
        title={c('下个周期', 'Next period')}
        disabled={offset >= 0}
        onPress={() => setOffset((o) => Math.min(0, o + 1))}
      />
      {offset !== 0 ? (
        <Tool
          {...controls}
          title={periodTitle}
          icon="CalendarDays"
          label={compact ? undefined : periodTitle}
          onPress={() => setOffset(0)}
        />
      ) : null}
    </View>
  );

  return (
    <ScrollView
      onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{
        paddingHorizontal: compact ? 16 : 26,
        paddingTop: compact ? 12 : 20,
        paddingBottom: 36,
        maxWidth: 1150,
        width: '100%',
        alignSelf: 'center',
      }}
    >
      <View style={{ gap: compact ? 16 : 22 }}>
        <View style={{ gap: 8 }}>
          <View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              flexWrap: 'wrap',
              justifyContent: 'space-between',
              gap: 8,
            }}
          >
            <Segments<UsagePeriod>
              {...controls}
              options={[
                ['day', c('日', 'Day')],
                ['week', c('周', 'Week')],
                ['month', c('月', 'Month')],
              ]}
              value={period}
              onSelect={(p) => {
                if (period !== p) {
                  setPeriod(p);
                  setOffset(0);
                }
              }}
            />
            {!compact ? dateNav : null}
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 2 }}>
              <Tool
                {...controls}
                icon="ListFilter"
                title={c('筛选', 'Filter')}
                label={compact ? undefined : c('筛选', 'Filter')}
                active={showFilters}
                onPress={() => setShowFilters(!showFilters)}
              />
              <Tool
                {...controls}
                icon="RefreshCw"
                title={c('刷新', 'Refresh')}
                disabled={query.isFetching}
                onPress={() => void query.refetch()}
              />
              <Tool
                {...controls}
                icon="Settings"
                title={t('pricing')}
                label={!compact && width >= 840 ? t('pricing') : undefined}
                onPress={() => openSettings('pricing')}
              />
            </View>
          </View>
          {compact ? <View style={{ alignItems: 'center' }}>{dateNav}</View> : null}
          {showFilters ? (
            <SettingsCard>
              <SettingsSelect
                label={c('服务商', 'Provider')}
                options={options(
                  data?.availableProviders ?? [],
                  provider,
                  c('所有服务商', 'All providers'),
                )}
                value={provider}
                onValueChange={(v) => {
                  if (v !== provider) {
                    setProvider(v);
                    setModel('');
                  }
                }}
              />
              <SettingsSelect
                label={c('模型', 'Model')}
                options={options(data?.availableModels ?? [], model, c('所有模型', 'All models'))}
                value={model}
                onValueChange={setModel}
              />
            </SettingsCard>
          ) : null}
          {filtered ? (
            <View
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'flex-end',
                gap: 8,
              }}
            >
              {!showFilters ? (
                <Text style={[muted, { flexShrink: 1 }]} numberOfLines={2}>
                  {[provider, model].filter(Boolean).join(' / ')}
                </Text>
              ) : null}
              <Button
                {...controls}
                dense
                quiet
                busy={false}
                title={c('清除筛选', 'Clear filters')}
                action={resetFilters}
              />
            </View>
          ) : null}
        </View>
        {query.isError || !data || !data.connected ? (
          <View style={{ alignItems: 'center', gap: 10, paddingVertical: hasUsage ? 4 : 30 }}>
            <Text style={[body, { textAlign: 'center' }]} accessibilityLiveRegion="polite">
              {query.isError
                ? data
                  ? c('刷新失败，显示上次结果', 'Refresh failed. Showing previous results.')
                  : c('无法加载用量', 'Couldn’t load usage')
                : !data
                  ? c('正在加载用量…', 'Loading usage…')
                  : c('连接主机后开始记录用量', 'Connect to the host to start tracking usage.')}
            </Text>
            {query.isError ? (
              <Button
                {...controls}
                dense
                busy={query.isFetching}
                title={c('重试', 'Retry')}
                action={() => void query.refetch()}
              />
            ) : data && !data.connected ? (
              <Button
                {...controls}
                dense
                busy={false}
                title={c('连接主机', 'Connect to host')}
                action={() => openScreen({ screenId: 'launches' })}
              />
            ) : null}
          </View>
        ) : null}
        {data?.connected && data.pendingModels?.length ? (
          <View
            style={{ flexDirection: 'row', gap: 6, alignItems: 'center' }}
            accessibilityLiveRegion="polite"
          >
            <Icon name="Clock" size={14} color={theme.colors.foregroundMuted} />
            <Text style={[muted, { flex: 1 }]}>
              {data.pendingModels.join(', ')} ·{' '}
              {c('进行中，回合结束后结算用量', 'In progress. Usage settles after the turn.')}
            </Text>
          </View>
        ) : null}
        {data && hasUsage ? (
          <>
            <UsageSummary {...controls} summary={data.summary} />
            <View style={{ gap: 12 }}>
              <View
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  flexWrap: 'wrap',
                }}
              >
                <Text style={title}>{c('用量趋势', 'Usage trend')}</Text>
                <Segments<UsageMetric>
                  {...controls}
                  options={[
                    ['tokens', 'Tokens'],
                    ['cost', c('费用', 'Cost')],
                  ]}
                  value={metric}
                  onSelect={setMetric}
                />
              </View>
              <UsageChartCard {...controls} metric={metric} locale={locale} dashboard={data} />
            </View>
          </>
        ) : data?.connected && !data.pendingModels?.length ? (
          <View style={{ alignItems: 'center', gap: 10, paddingVertical: 40 }}>
            <Icon name="ChartColumn" color={theme.colors.foregroundMuted} size={26} />
            <Text style={body}>
              {filtered
                ? c('没有符合条件的用量', 'No matching usage')
                : c('这段时间暂无用量', 'No usage in this period')}
            </Text>
            {offset !== 0 ? (
              <Button
                {...controls}
                busy={false}
                dense
                title={c('回到当前', 'Back to current period')}
                action={() => setOffset(0)}
              />
            ) : null}
          </View>
        ) : null}
        {data && (hasUsage || data.quotas.length) ? (
          <View
            style={{
              flexDirection: columns ? 'row' : 'column',
              alignItems: 'stretch',
              gap: columns ? 40 : 24,
              paddingTop: 20,
              borderTopWidth: 1,
              borderTopColor: theme.colors.border,
            }}
          >
            {hasUsage ? (
              <View style={columns ? { flex: 1, minWidth: 0 } : undefined}>
                <ModelUsage theme={theme} data={data} metric={metric} />
              </View>
            ) : null}
            <View style={columns ? { flex: 1, minWidth: 0 } : undefined}>
              {model ? (
                <Text style={[muted, { marginBottom: 8 }]}>
                  {c(
                    '额度与预估余额覆盖整个窗口，明细仅显示所选模型。',
                    'Limits and estimates apply to the full subscription period. Local usage shows the selected model.',
                  )}
                </Text>
              ) : null}
              <QuotaUsage theme={theme} quotas={data.quotas} />
            </View>
          </View>
        ) : null}
      </View>
    </ScrollView>
  );
}
