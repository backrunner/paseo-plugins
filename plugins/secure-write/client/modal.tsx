import { useRpc, useTranslation, type PluginHostProps } from '@getpaseo/plugin/client';
import { Icon, Modal, TextInput, useToast } from '@getpaseo/plugin/client/ui';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Pressable, Text, View, type TextStyle, type ViewStyle } from 'react-native';
import {
  rejectSecretRpc,
  requiresRiskConfirmation,
  submitSecretRpc,
  type PendingRequest,
  type SecretFieldSpec,
  type PreviewEntry,
} from '../shared/contracts';
import { messages } from './messages';
import type { ModalHostKind, SecureWriteClientStore } from './store';
import { typography } from './typography';

const modeLabels = {
  dotenv: 'modeDotenv',
  json: 'modeJson',
  template: 'modeTemplate',
  raw: 'modeRaw',
} as const;

const sensitiveLabels = {
  'git-internal': 'warnSensitiveGit',
  ssh: 'warnSensitiveSsh',
  'shell-profile': 'warnSensitiveShell',
  'system-dir': 'warnSensitiveSystem',
} as const;

function formatCountdown(expiresAt: number, now: number): string {
  const seconds = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
}

const row: ViewStyle = { flexDirection: 'row', alignItems: 'center', gap: 6 };

interface FieldProps extends Pick<PluginHostProps, 'theme' | 'layout'> {
  field: SecretFieldSpec;
  preview?: PreviewEntry;
  showAction: boolean;
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
}

function SecretField({
  field,
  preview,
  showAction,
  value,
  onChange,
  disabled,
  theme,
  layout,
}: FieldProps) {
  const { t } = useTranslation(messages);
  const [help, setHelp] = useState(false);
  const [revealed, setRevealed] = useState(false);
  const [focused, setFocused] = useState(false);
  const c = theme.colors;
  const font = typography(theme);
  const mono = layout.platform === 'ios' ? 'Menlo' : 'monospace';
  const height = layout.compact ? 44 : 38;
  const muted: TextStyle = { fontSize: font.small, color: c.foregroundMuted };
  const key = preview?.key;
  const action =
    field.required === false
      ? t('fieldOptional')
      : !showAction
        ? null
        : preview?.action === 'update'
          ? t('previewActionUpdate')
          : preview?.action === 'add'
            ? t('previewActionAdd')
            : null;
  const multiline = field.multiline === true;
  const visible = revealed && !disabled;
  useEffect(() => {
    if (disabled) setRevealed(false);
  }, [disabled]);

  return (
    <View style={{ gap: 6 }}>
      <View style={{ ...row, justifyContent: 'space-between' }}>
        <View style={{ ...row, flex: 1, minWidth: 0, flexWrap: 'wrap' }}>
          <Text
            style={{ color: c.foreground, fontWeight: '600', fontSize: font.base, flexShrink: 1 }}
          >
            {field.label}
          </Text>
          {key && key !== field.label ? (
            <Text selectable style={{ ...muted, flexShrink: 1, fontFamily: mono }}>
              {key}
            </Text>
          ) : null}
          {field.description ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('fieldHelp', { label: field.label })}
              accessibilityState={{ expanded: help }}
              hitSlop={8}
              onPress={() => setHelp(!help)}
            >
              <Icon name="Info" size={15} color={help ? c.foreground : c.foregroundMuted} />
            </Pressable>
          ) : null}
        </View>
        {action ? <Text style={muted}>{action}</Text> : null}
      </View>
      {help && field.description ? <Text style={muted}>{field.description}</Text> : null}
      <View
        style={{
          ...row,
          gap: 0,
          alignItems: 'flex-start',
          borderRadius: 8,
          borderWidth: 1,
          borderColor: focused ? c.accent : c.border,
          backgroundColor: c.surface0,
        }}
      >
        {/* Native multiline inputs do not support secureTextEntry. Only mount the
            editor after an explicit reveal, then remove it when focus leaves. */}
        {multiline && !visible ? (
          <Pressable
            accessibilityRole="button"
            disabled={disabled}
            accessibilityLabel={t('fieldMultilineEdit')}
            onPress={() => setRevealed(true)}
            style={{ ...row, flex: 1, minHeight: height, paddingHorizontal: 11 }}
          >
            <Text style={{ ...muted, flex: 1, color: value ? c.foreground : c.foregroundMuted }}>
              {value ? '••••••••' : t('fieldMultilineEdit')}
            </Text>
            <Icon name="Eye" size={16} color={c.foregroundMuted} />
          </Pressable>
        ) : (
          <>
            <TextInput
              accessibilityLabel={field.label}
              value={value}
              onChangeText={onChange}
              onFocus={() => setFocused(true)}
              onBlur={() => {
                setFocused(false);
                if (multiline) setRevealed(false);
              }}
              placeholder={field.placeholder || (multiline ? t('fieldMultilineHint') : undefined)}
              placeholderTextColor={c.foregroundMuted}
              autoFocus={multiline}
              multiline={multiline}
              secureTextEntry={!multiline && !visible}
              editable={!disabled}
              autoCapitalize="none"
              autoCorrect={false}
              spellCheck={false}
              autoComplete="off"
              textContentType="none"
              importantForAutofill="no"
              style={{
                flex: 1,
                minWidth: 0,
                outlineWidth: 0,
                minHeight: multiline ? 92 : height,
                ...(multiline ? { maxHeight: 168, textAlignVertical: 'top' } : {}),
                paddingHorizontal: 11,
                paddingVertical: 9,
                color: c.foreground,
                fontFamily: mono,
                fontSize: font.code,
              }}
            />
            <Pressable
              accessibilityRole="button"
              disabled={disabled}
              accessibilityLabel={visible ? t('fieldHide') : t('fieldShow')}
              onPress={() => setRevealed(!visible)}
              style={({ pressed }) => ({
                width: height,
                height,
                justifyContent: 'center',
                alignItems: 'center',
                opacity: pressed ? 0.55 : 1,
              })}
            >
              <Icon
                name={visible ? 'EyeOff' : 'Eye'}
                size={16}
                color={visible ? c.foreground : c.foregroundMuted}
              />
            </Pressable>
          </>
        )}
      </View>
    </View>
  );
}

interface FormProps extends PluginHostProps {
  request: PendingRequest;
  store: SecureWriteClientStore;
}

export function SecureWriteForm({ request, store, theme, layout, host }: FormProps) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const submitSecret = useRpc(submitSecretRpc);
  const rejectSecret = useRpc(rejectSecretRpc);
  const [values, setValues] = useState<Record<string, string>>({});
  const [confirmRisk, setConfirmRisk] = useState(false);
  const [details, setDetails] = useState(false);
  const [showTemplate, setShowTemplate] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [pending, setPending] = useState<'write' | 'decline' | null>(null);
  const lock = useRef(false);
  const [now, setNow] = useState(() => Date.now());
  const { requestId, expiresAt } = request;
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const busy = pending !== null;
  const expired = now >= expiresAt;
  const needsConfirm = requiresRiskConfirmation(request);
  const canSubmit =
    !busy &&
    !expired &&
    (!needsConfirm || confirmRisk) &&
    request.fields.every((f) => f.required === false || values[f.id]) &&
    request.fields.some((f) => values[f.id]);
  const handleAction = async (action: 'write' | 'decline') => {
    if (lock.current || expired || (action === 'write' && !canSubmit)) return;
    lock.current = true;
    setPending(action);
    setFormError(null);
    const finish = () => {
      setValues({});
      store.removeRequest(requestId);
    };
    try {
      if (action === 'decline') {
        const result = await rejectSecret({ requestId });
        if (result.status === 'busy') {
          setFormError(t('requestBusy'));
          return;
        }
        finish();
        toast.show(result.ok ? t('toastDeclined') : t('requestEnded'), { variant: 'info' });
        return;
      }
      const result = await submitSecret({
        requestId,
        values,
        confirmRisk: needsConfirm && confirmRisk,
      });
      if (result.status === 'written') {
        finish();
        toast.show(t('toastWritten', { path: result.path }), { variant: 'success' });
      } else if (result.status === 'not_found') {
        finish();
        toast.show(t('requestEnded'), { variant: 'info' });
      } else if (result.status === 'validation_error') {
        setFormError(t('checkFields'));
      } else if (result.code === 'target_changed') {
        finish();
        toast.error(t('targetChanged'));
      } else {
        setFormError(t(result.code === 'busy' ? 'requestBusy' : 'writeFailed'));
      }
    } catch {
      // RPC errors can include payloads. Never display or log the raw exception.
      setFormError(t('connectionError'));
    } finally {
      lock.current = false;
      setPending(null);
    }
  };

  const c = theme.colors;
  const font = typography(theme);
  const mono = layout.platform === 'ios' ? 'Menlo' : 'monospace';
  const height = layout.compact ? 44 : 36;
  const muted: TextStyle = { color: c.foregroundMuted, fontSize: font.small };
  const action = !request.fileExists
    ? 'actionCreate'
    : request.willOverwrite
      ? 'actionOverwrite'
      : 'actionUpdate';
  const path = needsConfirm || request.symlinkTarget ? request.resolvedPath : request.displayPath;
  const workspace = request.cwd.split(/[\\/]/).filter(Boolean).pop() ?? request.cwd;
  const warnings = [
    request.outsideWorkspace && t('warnOutsideWorkspace'),
    request.sensitivePathKind && t(sensitiveLabels[request.sensitivePathKind]),
    request.willOverwrite && t('warnOverwrite'),
    request.gitWarning &&
      t(request.gitWarning === 'tracked' ? 'warnGitTracked' : 'warnGitNotIgnored'),
    request.sharedRead && t('warnSharedRead'),
  ].filter(Boolean);
  const warningColor =
    needsConfirm || request.gitWarning === 'tracked' ? c.statusDanger : c.statusWarning;

  return (
    <View style={{ gap: 16 }}>
      <View style={{ gap: 6 }}>
        <View style={{ ...row, gap: 8 }}>
          <Icon name="FileText" size={16} color={c.foregroundMuted} />
          <Text
            selectable
            style={{
              flex: 1,
              minWidth: 0,
              color: c.foreground,
              fontSize: font.code,
              fontWeight: '600',
              fontFamily: mono,
            }}
          >
            {path}
          </Text>
          <Text style={{ ...muted, flexShrink: 0 }} numberOfLines={1}>
            {t(action)} · {t(modeLabels[request.mode])}
          </Text>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('details')}
          accessibilityState={{ expanded: details }}
          onPress={() => setDetails(!details)}
          style={{ gap: 5, paddingVertical: 2 }}
        >
          <View style={row}>
            <Text style={{ ...muted, flex: 1 }} numberOfLines={details ? undefined : 1}>
              {[host.label, workspace, request.agentTitle || request.agentProvider]
                .filter(Boolean)
                .join(' · ')}
            </Text>
            <Icon
              name={details ? 'ChevronUp' : 'ChevronDown'}
              size={15}
              color={c.foregroundMuted}
            />
          </View>
          <Text
            style={{ color: c.foreground, fontSize: font.base }}
            numberOfLines={details ? undefined : 2}
          >
            {request.reason}
          </Text>
        </Pressable>
        {details ? (
          <View style={{ gap: 5 }}>
            {path !== request.resolvedPath ? (
              <Text selectable style={{ ...muted, fontFamily: mono }}>
                {request.resolvedPath}
              </Text>
            ) : null}
            {request.symlinkTarget ? (
              <Text selectable style={muted}>
                {t('symlinkLabel', { path: request.requestedPath })}
              </Text>
            ) : null}
            <Text style={muted}>{t('bypassNotice')}</Text>
          </View>
        ) : null}
        {warnings.length ? (
          <View style={{ ...row, gap: 7, paddingVertical: 4 }}>
            <Icon name="AlertTriangle" size={15} color={warningColor} />
            <Text style={{ flex: 1, color: c.foreground, fontSize: font.small }}>
              {warnings.join(' · ')}
            </Text>
          </View>
        ) : null}
      </View>

      {request.fields.map((field) => (
        <SecretField
          key={field.id}
          field={field}
          layout={layout}
          theme={theme}
          showAction={
            request.fileExists &&
            (request.fields.length > 1 || request.previewEntries[0]?.action === 'add')
          }
          preview={
            request.mode === 'raw'
              ? undefined
              : request.previewEntries.find((e) => e.fieldId === field.id)
          }
          value={values[field.id] ?? ''}
          disabled={busy || expired}
          onChange={(value) => {
            setValues((previous) => ({ ...previous, [field.id]: value }));
            setFormError(null);
          }}
        />
      ))}

      {request.templatePreview !== null ? (
        <View style={{ gap: 6 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: showTemplate }}
            onPress={() => setShowTemplate(!showTemplate)}
            style={{ ...row, minHeight: layout.compact ? 36 : 24 }}
          >
            <Icon
              name={showTemplate ? 'ChevronDown' : 'ChevronRight'}
              size={14}
              color={c.foregroundMuted}
            />
            <Text style={{ ...muted, fontWeight: '500' }}>
              {t(showTemplate ? 'previewHideTemplate' : 'previewShowTemplate')}
            </Text>
          </Pressable>
          {showTemplate ? (
            <Text
              selectable
              style={{
                backgroundColor: c.surface0,
                padding: 10,
                borderRadius: 8,
                color: c.foreground,
                fontFamily: mono,
                fontSize: font.code,
              }}
            >
              {request.templatePreview}
            </Text>
          ) : null}
        </View>
      ) : null}

      {needsConfirm ? (
        <Pressable
          accessibilityRole="checkbox"
          accessibilityState={{ checked: confirmRisk }}
          disabled={busy || expired}
          onPress={() => setConfirmRisk(!confirmRisk)}
          style={{ ...row, minHeight: height, gap: 9 }}
        >
          <View
            style={{
              width: 18,
              height: 18,
              borderRadius: 5,
              borderWidth: 1,
              alignItems: 'center',
              justifyContent: 'center',
              borderColor: confirmRisk ? c.accent : c.foregroundMuted,
              backgroundColor: confirmRisk ? c.accent : c.surface0,
            }}
          >
            {confirmRisk ? <Icon name="Check" size={13} color={c.accentForeground} /> : null}
          </View>
          <Text style={{ flex: 1, color: c.foreground, fontSize: font.base }}>
            {t('confirmRiskCheckbox')}
          </Text>
        </Pressable>
      ) : null}
      {formError ? (
        <Text accessibilityLiveRegion="polite" style={{ ...muted, color: c.statusDanger }}>
          {formError}
        </Text>
      ) : null}

      <View style={{ ...row, flexWrap: 'wrap', gap: 8, justifyContent: 'space-between' }}>
        <View style={row}>
          <Icon name="Clock" size={13} color={c.foregroundMuted} />
          <Text
            style={{
              ...muted,
              color: expiresAt - now <= 30000 ? c.statusDanger : c.foregroundMuted,
              fontVariant: ['tabular-nums'],
            }}
          >
            {expired
              ? t('timelineExpired')
              : t('countdown', { remaining: formatCountdown(expiresAt, now) })}
          </Text>
        </View>
        <View style={{ ...row, marginLeft: 'auto' }}>
          <Pressable
            accessibilityRole="button"
            disabled={busy || expired}
            onPress={() => void handleAction('decline')}
            style={({ pressed }) => ({
              minHeight: height,
              paddingHorizontal: 10,
              justifyContent: 'center',
              opacity: busy || expired || pressed ? 0.5 : 1,
            })}
          >
            <Text style={{ color: c.foreground, fontSize: font.base }}>
              {t(pending === 'decline' ? 'decliningButton' : 'declineButton')}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            disabled={!canSubmit}
            onPress={() => void handleAction('write')}
            style={({ pressed }) => ({
              ...row,
              minHeight: height,
              paddingHorizontal: 14,
              borderRadius: 8,
              justifyContent: 'center',
              backgroundColor: c.accent,
              opacity: !canSubmit ? 0.45 : pressed ? 0.8 : 1,
            })}
          >
            <Icon name="Lock" size={14} color={c.accentForeground} />
            <Text style={{ color: c.accentForeground, fontWeight: '600', fontSize: font.base }}>
              {t(pending === 'write' ? 'submittingButton' : 'submitButton')}
            </Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}

interface ModalHostProps extends PluginHostProps {
  store: SecureWriteClientStore;
  kind: Exclude<ModalHostKind, 'screen'>;
  agentId?: string;
}

export function SecureWriteModalHost({
  store,
  kind,
  agentId,
  theme,
  layout,
  host,
}: ModalHostProps) {
  const { t } = useTranslation(messages);
  const [hostId] = useState(() => store.allocateHostId(kind));
  useEffect(() => store.registerHost(kind, agentId, hostId), [store, kind, agentId, hostId]);
  const snap = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  if (snap.winningHostId !== hostId || !snap.activeModalRequestId) return null;
  const request = store.getRequest(snap.activeModalRequestId);
  if (!request) return null;

  return (
    <Modal
      title={t('modalTitle')}
      icon={<Icon name="ShieldCheck" size={18} color={theme.colors.foreground} />}
      open
      onOpenChange={(open) => {
        if (!open) store.dismissModal(request.requestId);
      }}
    >
      <Modal.Content contentContainerStyle={{ padding: layout.compact ? 16 : 20 }}>
        <SecureWriteForm
          key={request.requestId}
          request={request}
          store={store}
          theme={theme}
          layout={layout}
          host={host}
        />
      </Modal.Content>
    </Modal>
  );
}
