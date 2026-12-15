import { useSettings, useTranslation, type PluginSurfaceProps } from '@getpaseo/plugin/client';
import {
  SettingsCard,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  useToast,
} from '@getpaseo/plugin/client/ui';
import { Text, View } from 'react-native';
import {
  secureWriteSettings,
  type NewFileMode,
  type PathPolicy,
  type SecureWriteConfig,
} from '../shared/contracts';
import { typography } from './typography';
import { messages } from './messages';
import type { SecureWriteClientStore } from './store';

export function createSettingsScreen(store: SecureWriteClientStore) {
  return function SecureWriteSettings({ theme }: PluginSurfaceProps) {
    const { t } = useTranslation(messages);
    const toast = useToast();
    const settings = useSettings(secureWriteSettings);

    if (settings.status === 'loading') {
      return (
        <View style={{ padding: 16 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: typography(theme).base }}>
            {t('settingsLoading')}
          </Text>
        </View>
      );
    }

    if (settings.status === 'error' || settings.status === 'invalid') {
      return (
        <View style={{ padding: 16 }}>
          <Text style={{ color: theme.colors.statusDanger, fontSize: typography(theme).base }}>
            {settings.error}
          </Text>
        </View>
      );
    }

    const current = settings.values;
    const revision = settings.revision;

    const patch = async (partial: Partial<SecureWriteConfig>) => {
      const next: SecureWriteConfig = { ...current, ...partial };
      const ok = await settings.save(next, revision);
      if (ok) {
        store.setAutoPopup(next.autoPopup);
      } else {
        toast.error(t('settingsSaveError'));
      }
    };

    const timeoutValue = String(
      [120, 300, 540].includes(current.timeoutSeconds) ? current.timeoutSeconds : 300,
    );

    const securityControls = (
      <>
        <SettingsSelect<PathPolicy>
          label={t('settingsPathPolicyLabel')}
          value={current.pathPolicy}
          disabled={settings.saving}
          options={[
            { value: 'warn-outside', label: t('settingsPathWarnOutside') },
            { value: 'workspace-only', label: t('settingsPathWorkspaceOnly') },
          ]}
          onValueChange={(value) => void patch({ pathPolicy: value })}
        />
        <SettingsSelect<NewFileMode>
          label={t('settingsFileModeLabel')}
          value={current.newFileMode}
          disabled={settings.saving}
          options={[
            { value: '0600', label: t('settingsFileMode0600') },
            { value: '0644', label: t('settingsFileMode0644') },
          ]}
          onValueChange={(value) => void patch({ newFileMode: value })}
        />
      </>
    );

    const behaviorControls = (
      <>
        <SettingsSwitch
          label={t('settingsAutoPopupLabel')}
          value={current.autoPopup}
          disabled={settings.saving}
          onValueChange={(value) => void patch({ autoPopup: value })}
        />
        <SettingsSwitch
          label={t('settingsNotifyLabel')}
          value={current.notifyOnRequest}
          disabled={settings.saving}
          onValueChange={(value) => void patch({ notifyOnRequest: value })}
        />
        <SettingsSwitch
          label={t('settingsBackgroundLabel')}
          value={current.allowBackgroundAgents}
          disabled={settings.saving}
          onValueChange={(value) => void patch({ allowBackgroundAgents: value })}
        />
        <SettingsSelect<string>
          label={t('settingsTimeoutLabel')}
          value={timeoutValue}
          disabled={settings.saving}
          options={[
            { value: '120', label: t('settingsTimeout120') },
            { value: '300', label: t('settingsTimeout300') },
            { value: '540', label: t('settingsTimeout540') },
          ]}
          onValueChange={(value) => void patch({ timeoutSeconds: Number.parseInt(value, 10) })}
        />
      </>
    );

    return (
      <View style={{ gap: 20 }}>
        <SettingsSection title={t('settingsSecuritySection')}>
          {typeof SettingsCard === 'function' ? (
            <SettingsCard>{securityControls}</SettingsCard>
          ) : (
            securityControls
          )}
        </SettingsSection>

        <SettingsSection title={t('settingsBehaviorSection')}>
          {typeof SettingsCard === 'function' ? (
            <SettingsCard>{behaviorControls}</SettingsCard>
          ) : (
            behaviorControls
          )}
        </SettingsSection>
      </View>
    );
  };
}
