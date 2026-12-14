import { useSettings, useTranslation, type PluginSurfaceProps } from '@getpaseo/plugin/client';
import {
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
} from '@getpaseo/plugin/client/ui';
import { Text, View } from 'react-native';
import { goalPluginSettings, type GoalPluginConfig } from '../shared/contracts';
import { messages } from './messages';

export function GoalSettingsScreen({ theme }: PluginSurfaceProps) {
  const { t, locale } = useTranslation(messages);
  const settings = useSettings(goalPluginSettings);

  if (settings.status === 'loading') {
    return (
      <View style={{ padding: 16 }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.base ?? 14 }}>
          {t('settingsLoading')}
        </Text>
      </View>
    );
  }

  if (settings.status === 'error' || settings.status === 'invalid') {
    return (
      <View style={{ padding: 16, gap: 8 }}>
        <Text style={{ color: theme.colors.statusDanger, fontSize: theme.fontSize?.base ?? 14 }}>
          {settings.error}
        </Text>
      </View>
    );
  }

  const { values, revision, saving, saveError, save } = settings;

  const updateField = <K extends keyof GoalPluginConfig>(key: K, value: GoalPluginConfig[K]) => {
    void save({ ...values, [key]: value }, revision);
  };

  return (
    <View accessibilityLanguage={locale} style={{ gap: 20 }}>
      {saveError ? (
        <Text style={{ color: theme.colors.statusDanger, fontSize: theme.fontSize?.sm ?? 12 }}>
          {t('settingsSaveError')}: {saveError}
        </Text>
      ) : null}

      <SettingsSection title={t('settingsSurfacesSection')}>
        <SettingsCard>
          <SettingsSwitch
            label={t('settingsPillLabel')}
            hint={t('settingsPillHint')}
            value={values.showComposerPill}
            disabled={saving}
            onValueChange={(next) => updateField('showComposerPill', next)}
          />
          <SettingsSwitch
            label={t('settingsFooterLabel')}
            hint={t('settingsFooterHint')}
            value={values.showChatFooter}
            disabled={saving}
            onValueChange={(next) => updateField('showChatFooter', next)}
          />
          <SettingsSwitch
            label={t('settingsBadgeLabel')}
            hint={t('settingsBadgeHint')}
            value={values.showWorkspaceBadge}
            disabled={saving}
            onValueChange={(next) => updateField('showWorkspaceBadge', next)}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t('settingsEngineSection')}>
        <SettingsCard>
          <SettingsSwitch
            label={t('settingsFallbackLabel')}
            hint={t('settingsFallbackHint')}
            value={values.autoFallbackToPluginGoal}
            disabled={saving}
            onValueChange={(next) => updateField('autoFallbackToPluginGoal', next)}
          />
          <SettingsSwitch
            label={t('settingsNotifyLabel')}
            hint={t('settingsNotifyHint')}
            value={values.notifyOnGoalBlockedOrDone}
            disabled={saving}
            onValueChange={(next) => updateField('notifyOnGoalBlockedOrDone', next)}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t('settingsShortcutsSection')}>
        <SettingsCard>
          <SettingsRow label={t('pluginTitle')} hint={t('settingsShortcutsBody')} />
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}
