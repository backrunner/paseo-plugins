import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import {
  SettingsAction,
  SettingsCard,
  TextInput,
  Icon,
  SettingsSection,
  SettingsSwitch,
} from '@getpaseo/plugin/client/ui';
import type { PluginSurfaceProps } from '@getpaseo/plugin/client';
import { Delay, type Policy } from '../shared/model';
import { statusColors, useCopy } from './messages';
import { QueueAction } from './queue';

export function hasContinuation(policy: Policy) {
  return policy.automatic && (policy.retry || policy.quotaResume);
}

export function continuationDraft(base: Policy) {
  const { min, max } = base.delay;
  return {
    base,
    // Older settings could have a trigger selected while delivery was disabled.
    retry: base.automatic && base.retry,
    quotaResume: base.automatic && base.quotaResume,
    nativeGoalOff: hasContinuation(base) && base.nativeGoalOff,
    continueText: base.continueText,
    maxRetries: base.maxRetries,
    delay: min === max ? String(min) : `${min}-${max}`,
  };
}
export type ContinuationDraft = ReturnType<typeof continuationDraft>;

export function validateContinuation(draft: ContinuationDraft, codex: boolean) {
  const { base, retry, quotaResume } = draft;
  const automatic = retry || quotaResume;
  const nativeGoalOff = automatic && codex && draft.nativeGoalOff;
  const range = /^(\d+)\s*(?:[-–~～]\s*(\d+))?$/.exec(draft.delay.trim());
  const delay = quotaResume
    ? Delay.safeParse(
        range && {
          min: Number(range[1]),
          max: Number(range[2] ?? range[1]),
        },
      ).data
    : base.delay;
  const maxRetries = automatic ? draft.maxRetries : base.maxRetries;
  const continueText = automatic ? draft.continueText.trim() : base.continueText;
  const invalidText = !continueText || continueText.length > 4000;
  const needsConfirmation = automatic && codex && !nativeGoalOff;
  // Saving edits never resumes a paused policy. A stale pause recorded while
  // automation was off must not prevent a new explicit opt-in either.
  const paused = automatic && hasContinuation(base) && base.paused;
  return {
    automatic,
    paused,
    invalidText,
    invalidDelay: !delay,
    values:
      delay && !invalidText && !needsConfirmation
        ? { automatic, paused, nativeGoalOff, retry, quotaResume, continueText, maxRetries, delay }
        : null,
  };
}

export function ContinuationFields({
  theme,
  compact,
  draft,
  validation,
  codex,
  disabled,
  changed,
  onChange,
}: {
  theme: PluginSurfaceProps['theme'];
  compact: boolean;
  draft: ContinuationDraft;
  validation: ReturnType<typeof validateContinuation>;
  codex: boolean;
  disabled: boolean;
  changed: boolean;
  onChange: (change: Partial<Omit<ContinuationDraft, 'base'>>) => void;
}) {
  const c = useCopy();
  const { colors } = theme;
  const tones = statusColors(theme);
  const hint = {
    color: colors.foregroundMuted,
    fontSize: theme.fontSize?.sm ?? 12,
    lineHeight: 18,
  };
  const label = { color: colors.foreground, fontSize: theme.fontSize?.base ?? 14, lineHeight: 20 };
  const field = {
    ...label,
    backgroundColor: colors.surface0,
    borderRadius: 7,
    borderWidth: 1,
    borderColor: colors.border,
    paddingHorizontal: 10,
    paddingVertical: 8,
    minHeight: compact ? 44 : 36,
  };
  const [expanded, setExpanded] = useState(
    () =>
      draft.continueText !== draft.base.continueText || draft.maxRetries !== draft.base.maxRetries,
  );
  const [hovered, setHovered] = useState(false);
  const showOptions = expanded || validation.invalidText;
  const [custom, setCustom] = useState(() => !['0', '2-5'].includes(draft.delay));
  const status = changed
    ? c('未保存', 'Unsaved')
    : !validation.automatic
      ? c('已关闭', 'Off')
      : validation.paused
        ? ''
        : c('已开启', 'On');
  const limit = c('连续尝试上限', 'Consecutive attempt limit');
  const count = c(
    `最多 ${draft.maxRetries} 次`,
    `Up to ${draft.maxRetries} ${draft.maxRetries === 1 ? 'attempt' : 'attempts'}`,
  );
  const options = c('继续消息与次数', 'Message and attempts');
  const delayLabel = c('恢复后等待（分钟）', 'Delay after recovery (minutes)');
  const messageLabel = c('继续消息', 'Continuation message');
  return (
    <SettingsSection
      title={c('触发条件', 'Triggers')}
      trailing={
        status ? (
          <Text
            style={{
              ...hint,
              color: changed ? tones.warning : validation.automatic ? tones.success : hint.color,
            }}
          >
            {status}
          </Text>
        ) : undefined
      }
    >
      <SettingsCard>
        <SettingsSwitch
          label={c('临时错误后重试', 'Retry temporary errors')}
          hint={c(
            '超时或服务繁忙时逐次延长间隔。',
            'Back off between retries after timeouts or service errors.',
          )}
          value={draft.retry}
          disabled={disabled}
          onValueChange={(retry) => onChange({ retry })}
        />
        <SettingsSwitch
          label={c('额度恢复后继续', 'Continue after quota recovery')}
          hint={c(
            '等本会话的所有额度窗口都有余量。',
            'Wait until all quota windows have capacity.',
          )}
          value={draft.quotaResume}
          disabled={disabled}
          onValueChange={(quotaResume) => onChange({ quotaResume })}
        />
        {draft.quotaResume ? (
          <View style={{ gap: 8, paddingHorizontal: 16, paddingVertical: 12 }}>
            <View
              style={{
                flexDirection: compact ? 'column' : 'row',
                gap: 8,
                alignItems: compact ? 'stretch' : 'center',
                justifyContent: 'space-between',
                flexWrap: compact ? 'nowrap' : 'wrap',
              }}
            >
              <Text style={label}>{c('恢复后等待', 'Delay after recovery')}</Text>
              <View
                style={{
                  flexDirection: 'row',
                  width: compact ? '100%' : undefined,
                  backgroundColor: colors.surface2,
                  borderRadius: 8,
                  padding: 3,
                  gap: 2,
                }}
              >
                {[
                  ['0', c('不等待', 'None')],
                  ['2-5', c('2–5 分钟', '2–5 min')],
                  ['custom', c('自定义', 'Custom')],
                ].map(([value, title]) => {
                  const selected = custom ? value === 'custom' : draft.delay === value;
                  return (
                    <Pressable
                      key={value}
                      accessibilityRole="button"
                      accessibilityLabel={title}
                      accessibilityState={{ selected, disabled }}
                      disabled={disabled}
                      onPress={() => {
                        setCustom(value === 'custom');
                        if (value !== 'custom') onChange({ delay: value });
                      }}
                      style={({ pressed }) => ({
                        ...(compact ? { flex: 1 } : { minWidth: 74 }),
                        minHeight: compact ? 36 : 28,
                        paddingHorizontal: compact ? 4 : 10,
                        justifyContent: 'center',
                        alignItems: 'center',
                        borderRadius: 6,
                        backgroundColor: selected ? colors.surface0 : 'transparent',
                        opacity: pressed || disabled ? 0.6 : 1,
                      })}
                    >
                      <Text
                        style={{
                          ...hint,
                          color: selected ? colors.foreground : colors.foregroundMuted,
                          fontWeight: selected ? '600' : '400',
                        }}
                      >
                        {title}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
            {custom ? (
              <View style={{ gap: 4 }}>
                <TextInput
                  accessibilityLabel={delayLabel}
                  selectTextOnFocus
                  placeholder={c('分钟数或范围', 'Minutes or range')}
                  placeholderTextColor={hint.color}
                  style={[field, validation.invalidDelay && { borderColor: tones.danger }]}
                  value={draft.delay}
                  autoCorrect={false}
                  editable={!disabled}
                  onChangeText={(delay) => onChange({ delay })}
                />
                <Text style={[hint, validation.invalidDelay && { color: tones.danger }]}>
                  {validation.invalidDelay
                    ? c(
                        '请输入 0–1440 的整数或递增范围。',
                        'Use whole minutes from 0 to 1440 or an ascending range.',
                      )
                    : c(
                        '填 3 等待 3 分钟，填 5-10 随机等待 5 到 10 分钟。',
                        'Use 3 for a fixed delay or 5-10 for a random delay in minutes.',
                      )}
                </Text>
              </View>
            ) : null}
          </View>
        ) : null}
        {validation.automatic ? (
          <View>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: showOptions }}
              accessibilityLabel={options}
              accessibilityValue={{ text: count }}
              onPress={() => setExpanded(!showOptions)}
              onHoverIn={() => setHovered(true)}
              onHoverOut={() => setHovered(false)}
              style={({ pressed }) => ({
                paddingHorizontal: 16,
                paddingVertical: 12,
                flexDirection: 'row',
                alignItems: 'center',
                gap: 10,
                minHeight: 48,
                backgroundColor: pressed || hovered ? colors.surface2 : 'transparent',
              })}
            >
              <View
                style={{
                  flex: 1,
                  minWidth: 0,
                  gap: 3,
                  flexDirection: compact ? 'column' : 'row',
                  alignItems: compact ? 'stretch' : 'center',
                  justifyContent: 'space-between',
                }}
              >
                <Text style={label}>{options}</Text>
                {!showOptions ? (
                  <View
                    style={{
                      flexDirection: 'row',
                      flexShrink: 1,
                      minWidth: 0,
                      alignItems: 'center',
                      gap: 6,
                    }}
                  >
                    <Text numberOfLines={1} style={{ ...hint, flexShrink: 1 }}>
                      {draft.continueText.trim().replace(/\s+/g, ' ')}
                    </Text>
                    <Text style={hint}>· {count}</Text>
                  </View>
                ) : null}
              </View>
              <Icon name={showOptions ? 'ChevronUp' : 'ChevronDown'} size={16} color={hint.color} />
            </Pressable>
            {showOptions ? (
              <View style={{ paddingHorizontal: 16, paddingBottom: 12, gap: 8 }}>
                <TextInput
                  accessibilityLabel={messageLabel}
                  multiline
                  value={draft.continueText}
                  autoCorrect={false}
                  editable={!disabled}
                  placeholder={messageLabel}
                  placeholderTextColor={hint.color}
                  style={[
                    field,
                    { minHeight: 64, maxHeight: 140, textAlignVertical: 'top' },
                    validation.invalidText && { borderColor: tones.danger },
                  ]}
                  onChangeText={(continueText) => onChange({ continueText })}
                />
                <Text style={[hint, validation.invalidText && { color: tones.danger }]}>
                  {validation.invalidText
                    ? c('请输入 1–4000 个字符。', 'Enter 1–4000 characters.')
                    : c(
                        '空闲时发送，已有排队消息时跳过。',
                        'Sent when idle unless a message is already queued.',
                      )}
                </Text>
                <View
                  style={{
                    flexDirection: 'row',
                    gap: 10,
                    alignItems: 'center',
                    justifyContent: 'space-between',
                  }}
                >
                  <View style={{ flex: 1 }}>
                    <Text style={label}>{limit}</Text>
                    <Text style={hint}>
                      {c('两项共用，成功后清零。', 'Shared by both triggers. Resets on success.')}
                    </Text>
                  </View>
                  <View
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      padding: 2,
                      gap: 4,
                      borderWidth: 1,
                      borderColor: colors.border,
                      borderRadius: 8,
                      backgroundColor: colors.surface0,
                    }}
                  >
                    <QueueAction
                      theme={theme}
                      compact={compact}
                      title={c('减少次数', 'Decrease limit')}
                      icon="Minus"
                      disabled={disabled || draft.maxRetries <= 1}
                      onPress={() => onChange({ maxRetries: draft.maxRetries - 1 })}
                    />
                    <Text
                      accessibilityLabel={limit}
                      style={{
                        ...label,
                        minWidth: 22,
                        textAlign: 'center',
                        fontVariant: ['tabular-nums'],
                      }}
                    >
                      {draft.maxRetries}
                    </Text>
                    <QueueAction
                      theme={theme}
                      compact={compact}
                      title={c('增加次数', 'Increase limit')}
                      icon="Plus"
                      disabled={disabled || draft.maxRetries >= 10}
                      onPress={() => onChange({ maxRetries: draft.maxRetries + 1 })}
                    />
                  </View>
                </View>
              </View>
            ) : null}
          </View>
        ) : null}
        {validation.automatic &&
        codex &&
        !(hasContinuation(draft.base) && draft.base.nativeGoalOff) ? (
          <SettingsAction
            label={c('Codex 原生 /goal', 'Native Codex /goal')}
            hint={
              draft.nativeGoalOff
                ? c('已确认关闭。', 'Confirmed off. Save to apply.')
                : c('请先在 Codex 中关闭。', 'Turn it off in Codex before enabling auto-resume.')
            }
            actionLabel={
              draft.nativeGoalOff ? c('撤销确认', 'Undo') : c('确认已关闭', 'Confirm it’s off')
            }
            disabled={disabled}
            onPress={() => onChange({ nativeGoalOff: !draft.nativeGoalOff })}
          />
        ) : null}
      </SettingsCard>
      <Text style={hint}>
        {validation.automatic
          ? c(
              '手动发消息或取消回合会暂停自动继续。',
              'A manual message or canceled turn pauses auto-resume.',
            )
          : c(
              '发出任务后再启用。正常完成不会续跑，定时消息独立发送。',
              'Enable after sending your task. Successful turns stop normally. Scheduled messages work independently.',
            )}
      </Text>
    </SettingsSection>
  );
}
