import { useRpc, useTranslation, type PluginHostProps } from '@getpaseo/plugin/client';
import { Icon, Modal, TextInput, useToast } from '@getpaseo/plugin/client/ui';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Pressable, Text, View, type TextStyle, type ViewStyle } from 'react-native';
import {
  rejectSecretRpc,
  requiresRiskConfirmation,
  submitSecretRpc,
  type PendingRequest,
  type PreviewAction,
  type SensitivePathKind,
  type WriteMode,
} from '../shared/contracts';
import { messages } from './messages';
import type { ModalHostKind, SecureWriteClientStore } from './store';

function formatCountdown(expiresAt: number, now: number): string {
  const remainingSec = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  const minutes = Math.floor(remainingSec / 60);
  const seconds = remainingSec % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

function modeLabelKey(mode: WriteMode) {
  switch (mode) {
    case 'dotenv':
      return 'modeDotenv' as const;
    case 'json':
      return 'modeJson' as const;
    case 'template':
      return 'modeTemplate' as const;
    case 'raw':
      return 'modeRaw' as const;
  }
}

function previewActionKey(action: PreviewAction) {
  switch (action) {
    case 'add':
      return 'previewActionAdd' as const;
    case 'update':
      return 'previewActionUpdate' as const;
    case 'replace':
      return 'previewActionReplace' as const;
    case 'write':
      return 'previewActionWrite' as const;
  }
}

function sensitiveWarningKey(kind: Exclude<SensitivePathKind, null>) {
  switch (kind) {
    case 'git-internal':
      return 'warnSensitiveGit' as const;
    case 'ssh':
      return 'warnSensitiveSsh' as const;
    case 'shell-profile':
      return 'warnSensitiveShell' as const;
    case 'system-dir':
      return 'warnSensitiveSystem' as const;
  }
}

export interface SecureWriteFormProps {
  request: PendingRequest;
  theme: PluginHostProps['theme'];
  layout: PluginHostProps['layout'];
  inModal?: boolean;
  onResolved?: () => void;
}

export function SecureWriteForm({
  request,
  theme,
  layout,
  inModal = false,
  onResolved,
}: SecureWriteFormProps) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const submitSecret = useRpc(submitSecretRpc);
  const rejectSecret = useRpc(rejectSecretRpc);

  const [values, setValues] = useState<Record<string, string>>({});
  const [revealed, setRevealed] = useState<Record<string, boolean>>({});
  const [confirmRisk, setConfirmRisk] = useState(false);
  const [showTemplate, setShowTemplate] = useState(true);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [declining, setDeclining] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const needsRiskConfirm = requiresRiskConfirmation(request);
  const busy = submitting || declining;

  // Clear local secret input values when unmounting or switching requests.
  useEffect(() => {
    setValues({});
    setRevealed({});
    setConfirmRisk(false);
    setFieldErrors({});
    setFormError(null);
    return () => {
      setValues({});
    };
  }, [request.requestId]);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const styles = useMemo(() => {
    const c = theme.colors;
    const monoFont = layout.platform === 'ios' ? 'Menlo' : 'monospace';
    const inputBg = inModal ? c.surface0 : c.surface1;
    const controlHeight = layout.compact ? 42 : 36;
    return {
      container: {
        gap: 14,
      } satisfies ViewStyle,
      targetHeader: {
        gap: 6,
      } satisfies ViewStyle,
      targetTopRow: {
        flexDirection: layout.compact ? 'column' : 'row',
        alignItems: layout.compact ? 'flex-start' : 'flex-start',
        justifyContent: 'space-between',
        gap: layout.compact ? 6 : 10,
      } satisfies ViewStyle,
      pathGroup: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        gap: 6,
        ...(layout.compact ? { alignSelf: 'stretch' } : { flex: 1 }),
        minWidth: 0,
      } satisfies ViewStyle,
      pathIconWrap: {
        marginTop: 2,
        flexShrink: 0,
      } satisfies ViewStyle,
      pathText: {
        color: c.foreground,
        fontSize: 13,
        lineHeight: 19,
        fontWeight: '600',
        fontFamily: monoFont,
        flex: 1,
        minWidth: 0,
      } satisfies TextStyle,
      subPathText: {
        color: c.foregroundMuted,
        fontSize: 11,
        lineHeight: 16,
        fontFamily: monoFont,
      } satisfies TextStyle,
      metaBadge: {
        paddingHorizontal: 7,
        paddingVertical: 3,
        borderRadius: 6,
        backgroundColor: c.surface2,
        borderWidth: 1,
        borderColor: c.border,
        flexShrink: 0,
        alignSelf: 'flex-start',
      } satisfies ViewStyle,
      metaBadgeText: {
        color: c.foregroundMuted,
        fontSize: 11,
        fontWeight: '500',
      } satisfies TextStyle,
      reasonText: {
        color: c.foregroundMuted,
        fontSize: 13,
        lineHeight: 18,
      } satisfies TextStyle,
      bypassRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
      } satisfies ViewStyle,
      bypassText: {
        color: c.foregroundMuted,
        fontSize: 11,
        lineHeight: 16,
        flex: 1,
      } satisfies TextStyle,
      alertsGroup: {
        gap: 6,
      } satisfies ViewStyle,
      dangerBanner: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        gap: 7,
        paddingHorizontal: 10,
        paddingVertical: 8,
        borderRadius: 8,
        backgroundColor: c.surface1,
        borderWidth: 1,
        borderColor: c.statusDanger,
      } satisfies ViewStyle,
      dangerText: {
        flex: 1,
        color: c.statusDanger,
        fontSize: 12,
        lineHeight: 16,
      } satisfies TextStyle,
      warningBanner: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        gap: 7,
        paddingHorizontal: 10,
        paddingVertical: 8,
        borderRadius: 8,
        backgroundColor: c.surface1,
        borderWidth: 1,
        borderColor: c.statusWarning,
      } satisfies ViewStyle,
      warningText: {
        flex: 1,
        color: c.statusWarning,
        fontSize: 12,
        lineHeight: 16,
      } satisfies TextStyle,
      subtleWarnRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
      } satisfies ViewStyle,
      fieldsList: {
        gap: 12,
      } satisfies ViewStyle,
      fieldGroup: {
        gap: 5,
      } satisfies ViewStyle,
      fieldHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
      } satisfies ViewStyle,
      fieldTitleRow: {
        flexDirection: 'row',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: 6,
        flex: 1,
        minWidth: 0,
      } satisfies ViewStyle,
      fieldLabel: {
        color: c.foreground,
        fontSize: 13,
        fontWeight: '600',
      } satisfies TextStyle,
      fieldKeyTag: {
        color: c.foregroundMuted,
        fontSize: 11,
        fontFamily: monoFont,
        flexShrink: 1,
      } satisfies TextStyle,
      fieldActionTag: {
        color: c.foregroundMuted,
        fontSize: 11,
        flexShrink: 0,
      } satisfies TextStyle,
      fieldDescription: {
        color: c.foregroundMuted,
        fontSize: 12,
        lineHeight: 16,
      } satisfies TextStyle,
      inputRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
      } satisfies ViewStyle,
      input: {
        flex: 1,
        minWidth: 0,
        minHeight: controlHeight,
        color: c.foreground,
        backgroundColor: inputBg,
        borderWidth: 1,
        borderColor: c.border,
        borderRadius: 8,
        paddingHorizontal: 10,
        paddingVertical: layout.compact ? 10 : 8,
        fontSize: 13,
        fontFamily: monoFont,
      } satisfies TextStyle,
      multilineInput: {
        color: c.foreground,
        backgroundColor: inputBg,
        borderWidth: 1,
        borderColor: c.border,
        borderRadius: 8,
        paddingHorizontal: 10,
        paddingVertical: 10,
        fontSize: 12,
        fontFamily: monoFont,
        minHeight: 88,
        textAlignVertical: 'top',
      } satisfies TextStyle,
      revealBtn: {
        width: controlHeight,
        height: controlHeight,
        borderRadius: 8,
        backgroundColor: c.surface1,
        borderWidth: 1,
        borderColor: c.border,
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
      } satisfies ViewStyle,
      templateToggle: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 5,
        minHeight: layout.compact ? 36 : 28,
        paddingVertical: 4,
      } satisfies ViewStyle,
      templateBox: {
        padding: 10,
        borderRadius: 8,
        backgroundColor: inputBg,
        borderWidth: 1,
        borderColor: c.border,
      } satisfies ViewStyle,
      templateText: {
        color: c.foreground,
        fontSize: 12,
        fontFamily: monoFont,
        lineHeight: 18,
      } satisfies TextStyle,
      checkboxRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 9,
        minHeight: layout.compact ? 44 : 38,
        paddingHorizontal: 10,
        paddingVertical: 9,
        borderRadius: 8,
        backgroundColor: c.surface1,
        borderWidth: 1,
        borderColor: c.statusDanger,
      } satisfies ViewStyle,
      checkboxBox: {
        width: 18,
        height: 18,
        borderRadius: 4,
        borderWidth: 1.5,
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
      } satisfies ViewStyle,
      checkboxLabel: {
        flex: 1,
        color: c.foreground,
        fontSize: 12,
        lineHeight: 17,
      } satisfies TextStyle,
      errorText: {
        color: c.statusDanger,
        fontSize: 12,
        lineHeight: 16,
      } satisfies TextStyle,
      footer: {
        flexDirection: layout.compact ? 'column' : 'row',
        alignItems: layout.compact ? 'stretch' : 'center',
        justifyContent: 'space-between',
        gap: 10,
        paddingTop: layout.compact ? 6 : 4,
      } satisfies ViewStyle,
      countdownRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 5,
      } satisfies ViewStyle,
      countdownText: {
        color: c.foregroundMuted,
        fontSize: 12,
      } satisfies TextStyle,
      actionRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
      } satisfies ViewStyle,
      declineBtn: {
        paddingHorizontal: 13,
        paddingVertical: layout.compact ? 10 : 8,
        minHeight: layout.compact ? 44 : 36,
        borderRadius: 8,
        backgroundColor: c.surface2,
        borderWidth: 1,
        borderColor: c.border,
        alignItems: 'center',
        justifyContent: 'center',
        ...(layout.compact ? { flex: 1 } : {}),
      } satisfies ViewStyle,
      declineBtnText: {
        color: c.foreground,
        fontSize: 13,
        fontWeight: '500',
      } satisfies TextStyle,
      submitBtn: {
        paddingHorizontal: 14,
        paddingVertical: layout.compact ? 10 : 8,
        minHeight: layout.compact ? 44 : 36,
        borderRadius: 8,
        backgroundColor: c.accent,
        alignItems: 'center',
        justifyContent: 'center',
        flexDirection: 'row',
        gap: 6,
        ...(layout.compact ? { flex: 1 } : {}),
      } satisfies ViewStyle,
      submitBtnText: {
        color: c.accentForeground,
        fontSize: 13,
        fontWeight: '600',
      } satisfies TextStyle,
    };
  }, [theme, layout.compact, layout.platform, inModal]);

  const actionLabel = !request.fileExists
    ? t('actionCreate')
    : request.willOverwrite
      ? t('actionOverwrite')
      : t('actionUpdate');
  const modeActionBadge = `${actionLabel} · ${t(modeLabelKey(request.mode))}`;
  const showFullPath =
    (request.outsideWorkspace || request.sensitivePathKind !== null) &&
    request.resolvedPath !== request.displayPath;

  const hasAlerts =
    request.outsideWorkspace ||
    request.sensitivePathKind !== null ||
    request.gitWarning !== null ||
    request.willOverwrite;

  const handleSubmit = async () => {
    if (busy) return;
    setFormError(null);

    if (needsRiskConfirm && !confirmRisk) {
      setFormError(t('confirmRiskError'));
      return;
    }

    const nextFieldErrors: Record<string, string> = {};
    for (const field of request.fields) {
      const value = values[field.id] ?? '';
      if (field.required !== false && value.length === 0) {
        nextFieldErrors[field.id] = t('fieldRequiredError');
      }
    }
    if (Object.keys(nextFieldErrors).length > 0) {
      setFieldErrors(nextFieldErrors);
      return;
    }

    setFieldErrors({});
    setSubmitting(true);
    try {
      const result = await submitSecret({
        requestId: request.requestId,
        values,
        confirmRisk: needsRiskConfirm ? confirmRisk : undefined,
      });

      if (result.status === 'written') {
        setValues({});
        setRevealed({});
        toast.show(t('toastWritten', { path: result.path }), { variant: 'success' });
        onResolved?.();
        return;
      }

      if (result.status === 'validation_error') {
        if (result.fieldErrors) {
          const mapped: Record<string, string> = {};
          for (const key of Object.keys(result.fieldErrors)) {
            mapped[key] = t('fieldRequiredError');
          }
          setFieldErrors(mapped);
        }
        setFormError(result.error);
        return;
      }

      setFormError(result.error);
    } catch (error) {
      setFormError(error instanceof Error ? error.message : 'Write failed');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDecline = async () => {
    if (busy) return;
    setFormError(null);
    setDeclining(true);
    try {
      await rejectSecret({ requestId: request.requestId });
      setValues({});
      toast.show(t('toastDeclined'), { variant: 'info' });
      onResolved?.();
    } catch (error) {
      setFormError(error instanceof Error ? error.message : 'Could not decline request');
    } finally {
      setDeclining(false);
    }
  };

  const canSubmit =
    !busy &&
    (!needsRiskConfirm || confirmRisk) &&
    request.fields.every(
      (field) => field.required === false || (values[field.id]?.length ?? 0) > 0,
    );

  return (
    <View style={styles.container}>
      <View style={styles.targetHeader}>
        <View style={styles.targetTopRow}>
          <View style={styles.pathGroup}>
            <View style={styles.pathIconWrap}>
              <Icon name="FileText" size={15} color={theme.colors.foregroundMuted} />
            </View>
            <Text selectable numberOfLines={layout.compact ? 3 : 2} style={styles.pathText}>
              {request.displayPath}
            </Text>
          </View>
          <View style={styles.metaBadge}>
            <Text style={styles.metaBadgeText}>{modeActionBadge}</Text>
          </View>
        </View>

        {showFullPath ? (
          <Text selectable style={styles.subPathText}>
            {t('resolvedPathLabel')}: {request.resolvedPath}
          </Text>
        ) : null}

        {request.symlinkTarget ? (
          <Text selectable style={styles.subPathText}>
            {t('symlinkLabel')} {request.symlinkTarget}
          </Text>
        ) : null}

        <Text style={styles.reasonText}>{request.reason}</Text>

        <View style={styles.bypassRow}>
          <Icon name="ShieldCheck" size={13} color={theme.colors.statusSuccess} />
          <Text style={styles.bypassText}>{t('bypassNotice')}</Text>
        </View>
      </View>

      {hasAlerts ? (
        <View style={styles.alertsGroup}>
          {request.outsideWorkspace ? (
            <View style={styles.dangerBanner}>
              <Icon name="AlertTriangle" size={14} color={theme.colors.statusDanger} />
              <Text style={styles.dangerText}>{t('warnOutsideWorkspace')}</Text>
            </View>
          ) : null}

          {request.sensitivePathKind ? (
            <View style={styles.dangerBanner}>
              <Icon name="AlertTriangle" size={14} color={theme.colors.statusDanger} />
              <Text style={styles.dangerText}>
                {t(sensitiveWarningKey(request.sensitivePathKind))}
              </Text>
            </View>
          ) : null}

          {request.gitWarning === 'tracked' ? (
            <View style={styles.dangerBanner}>
              <Icon name="AlertTriangle" size={14} color={theme.colors.statusDanger} />
              <Text style={styles.dangerText}>{t('warnGitTracked')}</Text>
            </View>
          ) : null}

          {request.willOverwrite ? (
            <View style={styles.warningBanner}>
              <Icon name="AlertTriangle" size={14} color={theme.colors.statusWarning} />
              <Text style={styles.warningText}>{t('warnOverwrite')}</Text>
            </View>
          ) : null}

          {request.gitWarning === 'not-ignored' ? (
            <View style={styles.subtleWarnRow}>
              <Icon name="AlertTriangle" size={13} color={theme.colors.statusWarning} />
              <Text style={styles.warningText}>{t('warnGitNotIgnored')}</Text>
            </View>
          ) : null}
        </View>
      ) : null}

      <View style={styles.fieldsList}>
        {request.fields.map((field) => {
          const isOptional = field.required === false;
          const isRevealed = Boolean(revealed[field.id]);
          const value = values[field.id] ?? '';
          const err = fieldErrors[field.id];
          const preview = request.previewEntries.find((e) => e.fieldId === field.id);
          const showKeyTag =
            preview &&
            request.mode !== 'raw' &&
            preview.key !== field.label &&
            preview.key !== '(file content)';
          const actionHint = preview ? t(previewActionKey(preview.action)) : null;

          const actionTagText = isOptional
            ? t('fieldOptional')
            : request.mode === 'dotenv' || request.mode === 'json'
              ? (actionHint ?? '')
              : '';

          return (
            <View key={field.id} style={styles.fieldGroup}>
              <View style={styles.fieldHeader}>
                <View style={styles.fieldTitleRow}>
                  <Text style={styles.fieldLabel}>{field.label}</Text>
                  {showKeyTag ? <Text style={styles.fieldKeyTag}>{preview.key}</Text> : null}
                </View>
                {actionTagText ? <Text style={styles.fieldActionTag}>{actionTagText}</Text> : null}
              </View>

              {field.description ? (
                <Text style={styles.fieldDescription}>{field.description}</Text>
              ) : null}

              {field.multiline ? (
                <TextInput
                  accessibilityLabel={field.label}
                  value={value}
                  onChangeText={(next) => {
                    setValues((prev) => ({ ...prev, [field.id]: next }));
                    if (err) setFieldErrors((prev) => ({ ...prev, [field.id]: '' }));
                  }}
                  placeholder={field.placeholder ?? t('fieldMultilineHint')}
                  placeholderTextColor={theme.colors.foregroundMuted}
                  multiline
                  editable={!busy}
                  autoCapitalize="none"
                  autoCorrect={false}
                  spellCheck={false}
                  style={{
                    ...styles.multilineInput,
                    borderColor: err ? theme.colors.statusDanger : theme.colors.border,
                  }}
                />
              ) : (
                <View style={styles.inputRow}>
                  <TextInput
                    accessibilityLabel={field.label}
                    value={value}
                    onChangeText={(next) => {
                      setValues((prev) => ({ ...prev, [field.id]: next }));
                      if (err) setFieldErrors((prev) => ({ ...prev, [field.id]: '' }));
                    }}
                    placeholder={field.placeholder}
                    placeholderTextColor={theme.colors.foregroundMuted}
                    secureTextEntry={!isRevealed}
                    editable={!busy}
                    autoCapitalize="none"
                    autoCorrect={false}
                    spellCheck={false}
                    style={{
                      ...styles.input,
                      borderColor: err ? theme.colors.statusDanger : theme.colors.border,
                    }}
                  />
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={isRevealed ? t('fieldHide') : t('fieldShow')}
                    onPress={() =>
                      setRevealed((prev) => ({ ...prev, [field.id]: !prev[field.id] }))
                    }
                    style={styles.revealBtn}
                  >
                    <Icon
                      name={isRevealed ? 'EyeOff' : 'Eye'}
                      size={15}
                      color={theme.colors.foregroundMuted}
                    />
                  </Pressable>
                </View>
              )}

              {err ? <Text style={styles.errorText}>{err}</Text> : null}
            </View>
          );
        })}
      </View>

      {request.templatePreview !== null ? (
        <View style={{ gap: 6 }}>
          <Pressable
            accessibilityRole="button"
            onPress={() => setShowTemplate((v) => !v)}
            style={styles.templateToggle}
          >
            <Icon
              name={showTemplate ? 'ChevronDown' : 'ChevronRight'}
              size={14}
              color={theme.colors.foregroundMuted}
            />
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: '500' }}>
              {showTemplate ? t('previewHideTemplate') : t('previewShowTemplate')}
            </Text>
          </Pressable>
          {showTemplate ? (
            <View style={styles.templateBox}>
              <Text selectable style={styles.templateText}>
                {request.templatePreview}
              </Text>
            </View>
          ) : null}
        </View>
      ) : null}

      {needsRiskConfirm ? (
        <Pressable
          accessibilityRole="checkbox"
          accessibilityState={{ checked: confirmRisk }}
          onPress={() => {
            if (!busy) {
              setConfirmRisk((prev) => !prev);
              setFormError(null);
            }
          }}
          style={styles.checkboxRow}
        >
          <View
            style={{
              ...styles.checkboxBox,
              borderColor: confirmRisk ? theme.colors.accent : theme.colors.foregroundMuted,
              backgroundColor: confirmRisk ? theme.colors.accent : 'transparent',
            }}
          >
            {confirmRisk ? (
              <Icon name="Check" size={13} color={theme.colors.accentForeground} />
            ) : null}
          </View>
          <Text style={styles.checkboxLabel}>{t('confirmRiskCheckbox')}</Text>
        </Pressable>
      ) : null}

      {formError ? (
        <Text accessibilityLiveRegion="polite" style={styles.errorText}>
          {formError}
        </Text>
      ) : null}

      <View style={styles.footer}>
        <View style={styles.countdownRow}>
          <Icon name="Clock" size={13} color={theme.colors.foregroundMuted} />
          <Text style={styles.countdownText}>
            {t('countdown', { remaining: formatCountdown(request.expiresAt, now) })}
          </Text>
        </View>

        <View style={styles.actionRow}>
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={() => void handleDecline()}
            style={{
              ...styles.declineBtn,
              opacity: busy ? 0.5 : 1,
            }}
          >
            <Text style={styles.declineBtnText}>
              {declining ? t('decliningButton') : t('declineButton')}
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            disabled={!canSubmit}
            onPress={() => void handleSubmit()}
            style={{
              ...styles.submitBtn,
              opacity: canSubmit ? 1 : 0.45,
            }}
          >
            <Icon name="Lock" size={13} color={theme.colors.accentForeground} />
            <Text style={styles.submitBtnText}>
              {submitting ? t('submittingButton') : t('submitButton')}
            </Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}

export interface SecureWriteModalHostProps {
  store: SecureWriteClientStore;
  kind: Exclude<ModalHostKind, 'screen'>;
  agentId?: string;
  theme: PluginHostProps['theme'];
  layout: PluginHostProps['layout'];
}

export function SecureWriteModalHost({
  store,
  kind,
  agentId,
  theme,
  layout,
}: SecureWriteModalHostProps) {
  const { t } = useTranslation(messages);
  const hostIdRef = useRef<string | null>(null);
  if (hostIdRef.current === null) {
    hostIdRef.current = store.allocateHostId(kind);
  }
  const hostId = hostIdRef.current;

  useEffect(() => store.registerHost(kind, agentId, hostId), [store, kind, agentId, hostId]);

  const snap = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);

  if (snap.winningHostId !== hostId || !snap.activeModalRequestId) {
    return null;
  }

  const request = snap.requests.find((r) => r.requestId === snap.activeModalRequestId);
  if (!request) return null;

  return (
    <Modal
      title={t('modalTitle')}
      icon={<Icon name="ShieldCheck" size={18} color={theme.colors.accent} />}
      open
      onOpenChange={(open) => {
        if (!open) {
          store.dismissModal(request.requestId);
        }
      }}
    >
      <Modal.Content
        contentContainerStyle={{
          padding: layout.compact ? 16 : 24,
          gap: 14,
        }}
      >
        <SecureWriteForm
          key={request.requestId}
          request={request}
          theme={theme}
          layout={layout}
          inModal
        />
      </Modal.Content>
    </Modal>
  );
}
