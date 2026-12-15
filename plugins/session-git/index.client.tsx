import {
  defineTranslations,
  useAgent,
  useWorkspace,
  useRpc,
  useTranslation,
  type PluginClientContext,
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
} from '@getpaseo/plugin/client';
import { ComposerPill, ScrollView } from '@getpaseo/plugin/client/ui';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { TextInput } from '@getpaseo/plugin/client/ui';
import { Pressable, Text, View } from 'react-native';
import { inspect, branches, switchBranch } from './shared/contract';

const messages = defineTranslations({
  resources: {
    en: {
      title: 'Session Git',
      choose: 'Switch local branch',
      search: 'Filter branches',
      occupied: 'In use',
      busy: 'Switching is disabled while an agent is working.',
      dirty: 'Commit or stash your changes first.',
      changed: 'The checkout changed. Check the current branch.',
      blocked: 'Unable to switch. Check Git status and try again.',
      empty: 'No other local branches',
      pending: 'Switching…',
      branch: 'Branch',
      head: 'Detached HEAD',
      main: 'Main worktree',
      linked: 'Linked worktree',
      cwd: 'Session directory',
      workspace: 'Workspace',
      directory: 'No Git repository',
      error: 'Git unavailable',
      loading: 'Checking Git…',
    },
    'zh-CN': {
      title: '会话 Git',
      choose: '切换本地分支',
      search: '筛选分支',
      occupied: '已占用',
      busy: 'Agent 工作中，暂时不能切换分支',
      dirty: '请先提交或暂存到 stash，再切换分支',
      changed: '工作树已变化，请确认当前分支',
      blocked: '无法切换，请检查 Git 状态后重试',
      empty: '没有其他本地分支',
      pending: '正在切换…',
      branch: '当前分支',
      head: '分离的 HEAD',
      main: '主工作树',
      linked: '关联工作树',
      cwd: '会话目录',
      workspace: '工作区',
      directory: '非 Git 仓库',
      error: '无法读取 Git 状态',
      loading: '正在读取 Git…',
    },
  },
});

function useCheckout({
  host,
  agentId,
  workspaceId,
}: PluginComposerPillItemProps | PluginComposerPillPopoverProps) {
  const rpc = useRpc(inspect);
  const cwd = useAgent(agentId ?? '', (agent) => agent.cwd);
  const query = useQuery({
    queryKey: ['session-git', host.id, workspaceId, agentId, cwd],
    enabled: !!agentId && !!workspaceId,
    queryFn: () => rpc({ agentId: agentId!, workspaceId: workspaceId! }),
    retry: false,
    refetchInterval: 10000,
    gcTime: 0,
  });
  const { t } = useTranslation(messages);
  return {
    t,
    refetch: query.refetch,
    cwd,
    data: query.isError ? undefined : query.data,
    status: query.isError ? t('error') : t('loading'),
  };
}

function Details(props: PluginComposerPillPopoverProps) {
  const { data, cwd, t, status, refetch } = useCheckout(props);
  const workspace = useWorkspace(props.workspaceId ?? '', (w) => w.directory);
  const colors = props.theme.colors;
  const { agentId, workspaceId } = props;
  const session = { agentId: agentId!, workspaceId: workspaceId! };
  const list = useRpc(branches);
  const change = useRpc(switchBranch);
  const inactive = useAgent(
    agentId ?? '',
    (a) => a.status === 'idle' && !a.backgroundWork?.count && a.attentionReason !== 'permission',
  );
  const checkout = data?.kind === 'directory' ? undefined : data;
  const head = checkout?.branch ?? checkout?.commit;
  const options = useQuery({
    queryKey: [
      'session-git-branches',
      props.host.id,
      workspaceId,
      agentId,
      checkout?.root,
      head,
      inactive,
    ],
    enabled: !!checkout && !!agentId && !!workspaceId,
    queryFn: () => list(session),
    refetchInterval: 5000,
    retry: false,
    gcTime: 0,
  });
  const [filter, setFilter] = useState('');
  const [notice, setNotice] = useState('');
  const [pending, setPending] = useState(false);
  const busy = !inactive || options.data?.busy;
  const disabled = busy || pending || options.isError || !head;
  const items =
    options.data?.items.filter(
      (b) => b.name !== checkout?.branch && b.name.toLowerCase().includes(filter.toLowerCase()),
    ) ?? [];
  async function select(target: string) {
    if (!checkout || !head || disabled) return;
    setPending(true);
    setNotice('');
    try {
      const result = await change({
        ...session,
        target,
        head,
        root: checkout.root,
        cwd: checkout.cwd,
      });
      if (result === 'ok') {
        await refetch();
        props.close();
        return;
      }
      setNotice(t(result));
    } catch {
      setNotice(t('blocked'));
    } finally {
      setPending(false);
      void refetch();
      void options.refetch();
    }
  }
  const rows: [string, string][] = [];
  if (data && data.kind !== 'directory') {
    rows.push(
      [data.branch ? t('branch') : t('head'), data.branch ?? data.commit ?? '—'],
      [t(data.kind), data.root],
    );
  } else rows.push([t('title'), data ? t('directory') : status]);
  const path = data?.cwd ?? cwd;
  if (path && path !== checkout?.root) rows.push([t('cwd'), path]);
  if (workspace && workspace !== path) rows.push([t('workspace'), workspace]);
  return (
    <ScrollView
      style={{ flexShrink: 1 }}
      contentContainerStyle={{
        padding: 16,
        gap: 14,
        paddingBottom: props.layout.compact ? 28 : 16,
      }}
    >
      {rows.map(([label, value]) => (
        <View key={label} style={{ gap: 3 }}>
          <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{label}</Text>
          <Text selectable style={{ fontSize: 14, lineHeight: 20, color: colors.foreground }}>
            {value}
          </Text>
        </View>
      ))}
      {checkout && (
        <View style={{ gap: 6, borderTopWidth: 1, borderColor: colors.border, paddingTop: 12 }}>
          <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{t('choose')}</Text>
          {options.isError || pending || busy || notice ? (
            <Text style={{ fontSize: 13, color: colors.statusWarning }}>
              {pending ? t('pending') : busy ? t('busy') : options.isError ? t('error') : notice}
            </Text>
          ) : null}
          {(options.data?.items.length ?? 0) > 8 && (
            <TextInput
              value={filter}
              onChangeText={setFilter}
              autoCapitalize="none"
              autoCorrect={false}
              placeholder={t('search')}
              placeholderTextColor={colors.foregroundMuted}
              style={{
                padding: 8,
                borderWidth: 1,
                borderRadius: 7,
                borderColor: colors.border,
                color: colors.foreground,
              }}
            />
          )}
          {options.data && !items.length && (
            <Text style={{ color: colors.foregroundMuted, fontSize: 13 }}>{t('empty')}</Text>
          )}
          {items.map(({ name, occupied }) => (
            <Pressable
              key={name}
              accessibilityRole="button"
              disabled={disabled || occupied}
              onPress={() => void select(name)}
              style={({ pressed }) => ({
                paddingVertical: props.layout.compact ? 12 : 8,
                flexDirection: 'row',
                gap: 8,
                opacity: pressed ? 0.5 : 1,
              })}
            >
              <Text
                style={{
                  flex: 1,
                  fontSize: 14,
                  color: disabled || occupied ? colors.foregroundMuted : colors.accent,
                }}
              >
                {name}
              </Text>
              {occupied && (
                <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{t('occupied')}</Text>
              )}
            </Pressable>
          ))}
        </View>
      )}
    </ScrollView>
  );
}

function shorten(text: string, max: number) {
  const chars = Array.from(text);
  const front = Math.floor(max / 2);
  return chars.length <= max
    ? text
    : chars.slice(0, front).join('') + '…' + chars.slice(front + 1 - max).join('');
}

function Pill(props: PluginComposerPillItemProps) {
  const { data, t, status } = useCheckout(props);
  const compact = props.layout.compact;
  const ref = !data
    ? status
    : data.kind === 'directory'
      ? t('directory')
      : (data.branch ?? 'HEAD @ ' + data.commit);
  const label = shorten(ref, compact ? 26 : 46);
  return (
    <ComposerPill
      icon="GitBranch"
      label={label}
      title={ref}
      onPress={() => props.openPopover(Details)}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  return client.addComposerPillItem({
    id: 'checkout',
    title: messages.message('title'),
    Component: Pill,
  });
}
