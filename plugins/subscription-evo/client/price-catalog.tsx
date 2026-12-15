import { useState } from 'react';
import { Text, View } from 'react-native';
import type { PluginSurfaceProps } from '@getpaseo/plugin/client';
import { ExternalLink, FlatList, Modal, TextInput } from '@getpaseo/plugin/client/ui';
import { DEFAULT_MODEL_PRICES, pricingProvider } from '../shared/pricing';
import { PRICE_DATE, PRICE_SOURCE } from '../shared/prices.generated';
import { useCopy } from './messages';

const names: Record<string, string> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  gemini: 'Google Gemini',
  github_copilot: 'GitHub Copilot',
  cognition: 'Cognition',
  deepseek: 'DeepSeek',
  meta: 'Meta',
  minimax: 'MiniMax',
  mistral: 'Mistral',
  moonshot: 'Moonshot',
  xai: 'xAI',
  zai: 'Z.ai',
};

type Price = (typeof DEFAULT_MODEL_PRICES)[number];

function groupsFor(search: string) {
  const terms = search
    .trim()
    .toLowerCase()
    .split(/[\s/]+/)
    .filter(Boolean);
  const groups = new Map<string, Price[]>();
  for (const price of DEFAULT_MODEL_PRICES) {
    const { provider, match } = price;
    const text = (names[provider] ?? provider).toLowerCase() + ' ' + match;
    if (
      !terms.every(
        (term) =>
          text.includes(term) || provider.includes(term) || pricingProvider(term) === provider,
      )
    )
      continue;
    const group = groups.get(provider) ?? [];
    if (terms.includes(match)) group.unshift(price);
    else group.push(price);
    groups.set(provider, group);
  }
  const rows: (Price | string)[] = [];
  const headers: number[] = [];
  for (const [provider, prices] of groups) {
    headers.push(rows.length);
    rows.push(provider, ...prices);
  }
  return { rows, headers };
}

export function PriceCatalog({
  theme,
  compact,
  onClose,
}: {
  theme: PluginSurfaceProps['theme'];
  compact: boolean;
  onClose(): void;
}) {
  const c = useCopy();
  const [search, setSearch] = useState('');
  const { rows, headers } = groupsFor(search);
  const { colors } = theme;
  const muted = { color: colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 };
  const body = { color: colors.foreground, fontSize: compact ? 12 : 13 };
  const searchLabel = c('搜索模型或服务商', 'Search models or providers');
  const row = (item?: Price) => (
    <View
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        paddingVertical: item ? 10 : 7,
        borderBottomWidth: 1,
        borderBottomColor: colors.border,
      }}
    >
      <View style={{ flex: compact ? 2.5 : 3.4, minWidth: 0, gap: 2 }}>
        <Text selectable={!!item} style={item ? [body, { fontWeight: '500' }] : muted}>
          {item?.match ?? c('模型', 'Model')}
        </Text>
      </View>
      {[
        item ? item.inputPerMillion : c('输入', 'Input'),
        item ? (item.cachedInputPerMillion ?? '—') : c('缓存', 'Cached'),
        item ? item.outputPerMillion : c('输出', 'Output'),
      ].map((v, i) => (
        <Text
          key={i}
          style={[
            item ? body : muted,
            {
              flex: 1,
              textAlign: 'right',
              fontVariant: ['tabular-nums'],
            },
          ]}
        >
          {v}
        </Text>
      ))}
    </View>
  );

  return (
    <Modal
      open
      title={c('内置单价', 'Built-in prices')}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Modal.Content
        scrollable={false}
        contentContainerStyle={{ padding: compact ? 16 : 22, gap: 10, flex: 1 }}
      >
        <TextInput
          accessibilityLabel={searchLabel}
          placeholder={searchLabel}
          placeholderTextColor={colors.foregroundMuted}
          value={search}
          onChangeText={setSearch}
          autoCorrect={false}
          autoCapitalize="none"
          maxLength={160}
          style={{
            minHeight: compact ? 44 : 36,
            fontSize: theme.fontSize?.base ?? 14,
            color: colors.foreground,
            borderWidth: 1,
            borderColor: colors.border,
            borderRadius: 7,
            paddingHorizontal: 10,
            paddingVertical: 6,
            backgroundColor: colors.surface0,
          }}
        />
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 4,
            flexWrap: 'wrap',
          }}
        >
          <Text style={muted}>{c('基础价 · 美元/百万 Token', 'Base USD / 1M tokens')}</Text>
          <ExternalLink
            href={PRICE_SOURCE}
            accessibilityLabel={c('查看 LiteLLM 价格来源', 'View LiteLLM price source')}
          >
            <Text style={[muted, { color: colors.foreground }]}>LiteLLM · {PRICE_DATE}</Text>
          </ExternalLink>
        </View>
        <View style={{ flex: 1, minHeight: 0 }}>
          {row()}
          <FlatList
            key={search}
            style={{ flex: 1 }}
            data={rows}
            stickyHeaderIndices={headers}
            keyExtractor={(item) => (typeof item === 'string' ? item : item.id)}
            renderItem={({ item }) =>
              typeof item === 'string' ? (
                <Text
                  style={[
                    muted,
                    {
                      fontWeight: '600',
                      backgroundColor: colors.surface2,
                      paddingHorizontal: 8,
                      paddingVertical: 6,
                    },
                  ]}
                >
                  {names[item] ?? item}
                </Text>
              ) : (
                row(item)
              )
            }
            keyboardDismissMode="on-drag"
            keyboardShouldPersistTaps="handled"
            ListEmptyComponent={
              <Text style={[muted, { textAlign: 'center', paddingVertical: 28 }]}>
                {c('没有匹配的模型', 'No matching models')}
              </Text>
            }
          />
        </View>
      </Modal.Content>
    </Modal>
  );
}
