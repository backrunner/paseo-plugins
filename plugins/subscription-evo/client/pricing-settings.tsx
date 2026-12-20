import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRpc, type PluginSurfaceProps } from '@getpaseo/plugin/client';
import {
  Modal,
  SettingsAction,
  SettingsCard,
  SettingsSection,
  SettingsSwitch,
  TextInput,
  copyText,
  useToast,
} from '@getpaseo/plugin/client/ui';
import * as rpc from '../shared/contracts';
import type { ModelPriceRule } from '../shared/pricing';
import { useOnHostOnline } from './connection';
import { useCopy } from './messages';
import { Button } from './panel';
import { PriceCatalog } from './price-catalog';

type Editor = { rule?: ModelPriceRule };
type DataAction = 'reset-calibration' | 'clear-history';
type Confirm = { action: DataAction } | { action: 'remove'; rule: ModelPriceRule };

export function UsagePricingSettings(props: PluginSurfaceProps) {
  return <Pricing key={props.host.id} {...props} />;
}

function Pricing({ theme, layout, host }: PluginSurfaceProps) {
  const c = useCopy();
  const toast = useToast();
  const queryClient = useQueryClient();
  const fetchDashboard = useRpc(rpc.usageDashboard);
  const savePricing = useRpc(rpc.usagePricingSave);
  const verification = useRpc(rpc.usageVerification);
  const manage = useRpc(rpc.usageManage);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [defaults, setDefaults] = useState(false);
  const [error, setError] = useState('');
  const queryKey = ['evo-usage-pricing', host.id];
  const query = useQuery({
    queryKey,
    queryFn: () => fetchDashboard({ period: 'day', offset: 0 }),
    retry: false,
  });
  useOnHostOnline(host.id, () => void query.refetch());
  const overrides = query.data?.pricingOverrides ?? [];
  const close = () => {
    setEditor(null);
    setConfirm(null);
    setError('');
  };
  const save = useMutation({
    mutationFn: async (rules: ModelPriceRule[]) => {
      const result = await savePricing({ rules });
      if (!result.ok) throw new Error();
      return result.rules;
    },
    onSuccess: async (rules) => {
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData<typeof query.data>(queryKey, (data) =>
        data ? { ...data, pricingOverrides: rules } : data,
      );
      close();
      void queryClient.invalidateQueries({ queryKey: ['evo-usage-dashboard', host.id] });
      toast.show(c('已保存单价', 'Pricing saved'), { variant: 'success' });
    },
    onError: () => setError(c('未能保存，请重试。', 'Couldn’t save. Try again.')),
  });
  const changeData = useMutation({
    mutationFn: async (action: DataAction | 'export') => {
      const result = await manage({ action });
      if (!result.ok) throw new Error();
      if (action === 'export') {
        if (!result.exportedJson) throw new Error();
        await copyText(result.exportedJson);
      }
    },
    onSuccess: (_, action) => {
      close();
      if (action !== 'export') {
        for (const key of ['evo-usage-dashboard', 'evo-usage-summary'])
          void queryClient.invalidateQueries({ queryKey: [key, host.id] });
      }
      toast.show(
        {
          export: c('已复制用量数据', 'Usage data copied'),
          'reset-calibration': c('已重置额度估算', 'Quota estimates reset'),
          'clear-history': c('已清空用量记录', 'Usage history cleared'),
        }[action],
        { variant: 'success' },
      );
    },
    onError: (_, action) => {
      if (action === 'export') toast.error(c('无法复制用量数据', 'Couldn’t copy usage data'));
      else setError(c('操作失败，请重试。', 'Action failed. Try again.'));
    },
  });
  const verify = useMutation({
    mutationFn: (enabled: boolean) => verification({ enabled }),
    onSuccess: async ({ enabled }) => {
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData<typeof query.data>(queryKey, (data) =>
        data ? { ...data, verifyClaudeUsage: enabled } : data,
      );
    },
    onError: () => toast.error(c('未能保存设置', 'Could not save setting')),
  });
  const busy = save.isPending || changeData.isPending || verify.isPending;
  const disabled = busy || !query.data?.connected || query.isError;
  const controls = { theme, compact: layout.compact, busy };
  const body = { color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 14 };
  const muted = { color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 };
  const action = confirm?.action;
  const confirmTitle =
    action === 'remove'
      ? c('删除单价', 'Delete price')
      : action === 'reset-calibration'
        ? c('重置额度估算', 'Reset quota estimates')
        : c('清空用量记录', 'Clear usage history');
  return (
    <View style={{ gap: 16 }}>
      {query.isPending ? (
        <Text style={muted}>{c('正在加载…', 'Loading…')}</Text>
      ) : query.isError || !query.data?.connected ? (
        <SettingsCard>
          <SettingsAction
            label={
              query.isError
                ? c('未能加载单价', 'Couldn’t load prices')
                : c('主机未连接', 'Host disconnected')
            }
            actionLabel={c('重试', 'Retry')}
            onPress={() => void query.refetch()}
            disabled={query.isFetching}
          />
        </SettingsCard>
      ) : null}
      <SettingsSection
        title={c('模型单价（美元/百万 Token）', 'Model pricing (USD per 1M tokens)')}
        info={
          <Text style={muted}>
            {c(
              '优先使用服务商报告的费用。自定义单价只用于估算新用量。',
              'Reported costs take priority. Custom prices apply to new usage only.',
            )}
          </Text>
        }
      >
        <SettingsCard>
          {overrides.map((rule) => (
            <SettingsAction
              key={rule.id}
              label={[rule.provider, rule.match].filter(Boolean).join(' / ')}
              hint={c(
                `输入 $${rule.inputPerMillion}，缓存 $${rule.cachedInputPerMillion}，输出 $${rule.outputPerMillion}`,
                `Input $${rule.inputPerMillion}, cached $${rule.cachedInputPerMillion}, output $${rule.outputPerMillion}`,
              )}
              actionLabel={c('编辑', 'Edit')}
              disabled={disabled}
              onPress={() => setEditor({ rule })}
            />
          ))}
          <SettingsAction
            label={c('自定义单价', 'Custom pricing')}
            actionLabel={c('添加', 'Add')}
            disabled={disabled || overrides.length >= 200}
            onPress={() => setEditor({})}
          />
          <SettingsAction
            label={c('内置单价', 'Built-in prices')}
            actionLabel={c('查看', 'View')}
            onPress={() => setDefaults(true)}
          />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title={c('用量数据', 'Usage data')}>
        <SettingsCard>
          <SettingsSwitch
            label={c('核对 Claude 本地用量', 'Verify local Claude usage')}
            hint={c(
              '新回合结束时读取主机上对应的 Claude Code 会话文件，核对模型和缓存写入。仅保存用量数据，不保存聊天内容。',
              'Read the matching Claude Code session file on the host after new turns to verify the model and cache writes. Only usage data is saved.',
            )}
            value={!!query.data?.verifyClaudeUsage}
            disabled={disabled}
            onValueChange={(enabled) => verify.mutate(enabled)}
          />
          <SettingsAction
            label={c('导出用量', 'Export usage')}
            hint={c('包含账户标识和会话 ID', 'Includes account labels and conversation IDs')}
            actionLabel={c('复制 JSON', 'Copy JSON')}
            disabled={disabled}
            onPress={() => changeData.mutate('export')}
          />
          <SettingsAction
            label={c('额度估算', 'Quota estimates')}
            actionLabel={c('重置', 'Reset')}
            disabled={disabled}
            onPress={() => setConfirm({ action: 'reset-calibration' })}
          />
          <SettingsAction
            label={c('用量记录', 'Usage history')}
            actionLabel={c('清空', 'Clear')}
            disabled={disabled}
            onPress={() => setConfirm({ action: 'clear-history' })}
          />
        </SettingsCard>
      </SettingsSection>
      {defaults ? (
        <PriceCatalog theme={theme} compact={layout.compact} onClose={() => setDefaults(false)} />
      ) : null}
      {editor ? (
        <Modal
          open
          title={editor.rule ? c('编辑单价', 'Edit price') : c('添加单价', 'Add price')}
          onOpenChange={(open) => {
            if (!open && !busy) close();
          }}
        >
          <Modal.Content>
            <PriceEditor
              {...controls}
              rule={editor.rule}
              rules={overrides}
              error={error}
              disabled={disabled}
              onCancel={close}
              onDelete={(rule) => {
                setError('');
                setEditor(null);
                setConfirm({ action: 'remove', rule });
              }}
              onSave={(rules) => {
                setError('');
                save.mutate(rules);
              }}
            />
          </Modal.Content>
        </Modal>
      ) : null}
      {confirm ? (
        <Modal
          open
          title={confirmTitle}
          onOpenChange={(open) => {
            if (!open && !busy) close();
          }}
        >
          <Modal.Content>
            <Text style={body}>
              {confirm.action === 'remove'
                ? c(
                    `删除「${confirm.rule.match}」的自定义单价？`,
                    `Delete custom pricing for “${confirm.rule.match}”?`,
                  )
                : confirm.action === 'reset-calibration'
                  ? c(
                      '删除估算样本，保留用量记录和单价。',
                      'Delete calibration samples? Usage history and prices will be kept.',
                    )
                  : c(
                      '永久删除用量记录和估算样本。自定义单价将保留。',
                      'Permanently delete usage history and calibration samples? Custom prices will be kept.',
                    )}
            </Text>
            {error ? (
              <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger }}>
                {error}
              </Text>
            ) : null}
            <View
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'flex-end',
                flexWrap: 'wrap',
                gap: 10,
              }}
            >
              <Button {...controls} title={c('取消', 'Cancel')} action={close} />
              <Pressable
                accessibilityRole="button"
                disabled={disabled}
                onPress={() => {
                  setError('');
                  if (confirm.action === 'remove')
                    save.mutate(overrides.filter((r) => r.id !== confirm.rule.id));
                  else changeData.mutate(confirm.action);
                }}
                style={({ pressed }) => ({
                  opacity: disabled || pressed ? 0.5 : 1,
                  minHeight: 42,
                  paddingHorizontal: 10,
                  justifyContent: 'center',
                })}
              >
                <Text style={[body, { color: theme.colors.statusDanger, fontWeight: '600' }]}>
                  {confirmTitle}
                </Text>
              </Pressable>
            </View>
          </Modal.Content>
        </Modal>
      ) : null}
    </View>
  );
}

function PriceEditor({
  theme,
  compact,
  busy,
  rule,
  rules,
  error,
  disabled,
  onCancel,
  onDelete,
  onSave,
}: {
  theme: PluginSurfaceProps['theme'];
  compact: boolean;
  busy: boolean;
  rule?: ModelPriceRule;
  rules: ModelPriceRule[];
  error: string;
  disabled: boolean;
  onCancel(): void;
  onDelete(rule: ModelPriceRule): void;
  onSave(rules: ModelPriceRule[]): void;
}) {
  const c = useCopy();
  const [fields, setFields] = useState({
    model: rule?.match ?? '',
    provider: rule?.provider ?? '',
    input: String(rule?.inputPerMillion ?? ''),
    cached: String(rule?.cachedInputPerMillion ?? ''),
    output: String(rule?.outputPerMillion ?? ''),
  });
  const [validation, setValidation] = useState('');
  const labelStyle = { color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 };
  const renderField = (
    key: keyof typeof fields,
    label: string,
    placeholder: string,
    price = false,
  ) => (
    <View style={{ gap: 6, flex: 1, minWidth: price ? 72 : 135 }}>
      <Text style={labelStyle}>{label}</Text>
      <TextInput
        value={fields[key]}
        accessibilityLabel={label}
        placeholder={placeholder}
        placeholderTextColor={theme.colors.foregroundMuted}
        editable={!busy}
        maxLength={key === 'model' ? 120 : key === 'provider' ? 80 : 16}
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType={price ? 'decimal-pad' : 'default'}
        onChangeText={(v) => {
          setValidation('');
          setFields((prev) => ({ ...prev, [key]: v }));
        }}
        style={{
          minHeight: compact ? 42 : 36,
          fontSize: theme.fontSize?.base ?? 14,
          color: theme.colors.foreground,
          borderWidth: 1,
          borderColor: theme.colors.border,
          borderRadius: 6,
          paddingHorizontal: 9,
          paddingVertical: 6,
          backgroundColor: theme.colors.surface0,
        }}
      />
    </View>
  );
  function submit() {
    const match = fields.model.trim(),
      provider = fields.provider.trim().toLowerCase();
    if (!match) {
      setValidation(c('请填写模型关键词', 'Enter a model keyword'));
      return;
    }
    const prices = [fields.input, fields.cached, fields.output].map((s) =>
      s.trim().replace(',', '.'),
    );
    if (prices.some((v) => !/^(?:\d+\.?\d*|\.\d+)$/.test(v) || Number(v) > 100000)) {
      setValidation(
        c('请填写三项单价，范围为 0 到 100,000。', 'Enter all three prices from 0 to 100,000.'),
      );
      return;
    }
    if (
      rules.some(
        (r) =>
          r.id !== rule?.id &&
          r.match.toLowerCase() === match.toLowerCase() &&
          (r.provider ?? '').toLowerCase() === provider,
      )
    ) {
      setValidation(
        c('该单价已存在，请编辑原有单价。', 'This price already exists. Edit the existing price.'),
      );
      return;
    }
    const [inputPerMillion, cachedInputPerMillion, outputPerMillion] = prices.map(Number);
    const updated: ModelPriceRule = {
      id: rule?.id ?? 'custom:' + Date.now(),
      match,
      label: match,
      ...(provider ? { provider } : {}),
      inputPerMillion,
      cachedInputPerMillion,
      outputPerMillion,
      builtin: false,
    };
    onSave(rule ? rules.map((r) => (r.id === rule.id ? updated : r)) : [...rules, updated]);
  }
  const controls = { theme, compact, busy };
  return (
    <>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 10 }}>
        {renderField('model', c('模型关键词', 'Model keyword'), 'gpt-5')}
        {renderField('provider', c('服务商（可选）', 'Provider (optional)'), 'codex')}
      </View>
      <View style={{ gap: 10 }}>
        <Text
          style={{
            color: theme.colors.foreground,
            fontSize: theme.fontSize?.base ?? 14,
            fontWeight: '500',
          }}
        >
          {c('每百万 Token 单价（美元）', 'USD per 1M tokens')}
        </Text>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
          {renderField('input', c('输入', 'Input'), '0.00', true)}
          {renderField('cached', c('缓存读取', 'Cached'), '0.00', true)}
          {renderField('output', c('输出', 'Output'), '0.00', true)}
        </View>
      </View>
      <Text style={labelStyle}>
        {c(
          '仅影响新用量，优先使用服务商报告的费用。',
          'Applies to new usage only. Reported costs take priority.',
        )}
      </Text>
      {validation || error ? (
        <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger }}>
          {validation || error}
        </Text>
      ) : null}
      <View
        style={{
          flexDirection: 'row',
          flexWrap: 'wrap',
          justifyContent: 'flex-end',
          alignItems: 'center',
          gap: 8,
        }}
      >
        {rule ? (
          <View style={{ marginRight: 'auto' }}>
            <Button {...controls} quiet title={c('删除', 'Delete')} action={() => onDelete(rule)} />
          </View>
        ) : null}
        <Button {...controls} title={c('取消', 'Cancel')} action={onCancel} />
        <Button
          {...controls}
          primary
          disabled={disabled}
          title={c('保存', 'Save')}
          action={submit}
        />
      </View>
    </>
  );
}
