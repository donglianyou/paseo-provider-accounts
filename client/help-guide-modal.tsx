import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Icon, Modal } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { messages } from "./messages";
import { accountModalLayout, ActionButton, StatusPill, type PillTone } from "./ui-kit";

export type HelpGuideTab = "hosts" | "accounts" | "network" | "workflow";

export interface HelpGuideModalProps {
  open: boolean;
  initialTab?: HelpGuideTab;
  pluginHostLabel: string;
  activeHostLabel: string;
  isLocalPluginHost: boolean;
  hostCount: number;
  theme: PluginTheme;
  onClose: () => void;
}

const styles = StyleSheet.create({
  container: {
    gap: 14,
  },
  tabBar: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  tabButton: {
    minHeight: 44,
    maxWidth: "100%",
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 11,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: 1,
  },
  tabText: {
    flexShrink: 1,
    fontSize: 12,
    fontWeight: "600",
  },
  section: {
    gap: 10,
  },
  sectionLead: {
    fontSize: 12,
    lineHeight: 18,
  },
  card: {
    borderRadius: 10,
    borderWidth: 1,
    padding: 12,
    gap: 8,
  },
  cardHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  cardTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
    flexShrink: 1,
  },
  cardTitle: {
    fontSize: 13,
    fontWeight: "600",
    flexShrink: 1,
  },
  cardBody: {
    fontSize: 12,
    lineHeight: 18,
  },
  bulletList: {
    gap: 6,
  },
  bulletRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 7,
  },
  bulletDot: {
    width: 5,
    height: 5,
    borderRadius: 999,
    marginTop: 7,
  },
  bulletText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 18,
  },
  kvList: {
    gap: 6,
  },
  kvRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 6,
  },
  kvLabel: {
    fontSize: 12,
  },
  kvValue: {
    fontSize: 12,
    fontWeight: "600",
  },
  callout: {
    borderRadius: 10,
    borderWidth: 1,
    padding: 12,
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
  },
  stepBadge: {
    width: 20,
    height: 20,
    borderRadius: 999,
    alignItems: "center",
    justifyContent: "center",
  },
  stepBadgeText: {
    fontSize: 11,
    fontWeight: "700",
  },
  stepRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
  },
  stepContent: {
    flex: 1,
    gap: 2,
  },
  stepTitle: {
    fontSize: 12,
    fontWeight: "600",
  },
  faqItem: {
    gap: 3,
  },
  faqQuestion: {
    fontSize: 12,
    fontWeight: "600",
  },
  footer: {
    flexDirection: "row",
    justifyContent: "flex-end",
    paddingTop: 4,
  },
});

function BulletList({
  items,
  dotColor,
  textColor,
  locale,
}: {
  items: readonly string[];
  dotColor: string;
  textColor: string;
  locale: string;
}) {
  return (
    <View style={styles.bulletList}>
      {items.map((item, index) => (
        <View key={index} style={styles.bulletRow}>
          <View style={[styles.bulletDot, { backgroundColor: dotColor }]} />
          <Text accessibilityLanguage={locale} style={[styles.bulletText, { color: textColor }]}>
            {item}
          </Text>
        </View>
      ))}
    </View>
  );
}

function GuideCard({
  icon,
  iconColor,
  title,
  badge,
  borderColor,
  theme,
  locale,
  children,
}: {
  icon: string;
  iconColor: string;
  title: string;
  badge?: { label: string; tone: PillTone };
  borderColor?: string;
  theme: PluginTheme;
  locale: string;
  children: React.ReactNode;
}) {
  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: theme.colors.surface0,
          borderColor: borderColor ?? theme.colors.border,
        },
      ]}
    >
      <View style={styles.cardHeader}>
        <View style={styles.cardTitleRow}>
          <Icon name={icon} size={15} color={iconColor} />
          <Text accessibilityLanguage={locale} style={[styles.cardTitle, { color: theme.colors.foreground }]}>
            {title}
          </Text>
        </View>
        {badge ? <StatusPill label={badge.label} tone={badge.tone} theme={theme} /> : null}
      </View>
      {children}
    </View>
  );
}

export function HelpGuideModal({
  open,
  initialTab = "hosts",
  pluginHostLabel,
  activeHostLabel,
  isLocalPluginHost,
  hostCount,
  theme,
  onClose,
}: HelpGuideModalProps) {
  const { t, locale } = useTranslation(messages);
  const [activeTab, setActiveTab] = useState<HelpGuideTab>(initialTab);
  const centerBadge = useMemo(
    () => ({ label: t("guide.centerBadge"), tone: "accent" as const }),
    [t],
  );

  useEffect(() => {
    if (open) setActiveTab(initialTab);
  }, [open, initialTab]);

  const tabs: readonly { id: HelpGuideTab; icon: string; label: string }[] = [
    { id: "hosts", icon: "Server", label: t("guide.tabHosts") },
    { id: "accounts", icon: "KeyRound", label: t("guide.tabAccounts") },
    { id: "network", icon: "Network", label: t("guide.tabNetwork") },
    { id: "workflow", icon: "BookOpen", label: t("guide.tabWorkflow") },
  ];

  return (
    <Modal
      title={t("guide.title")}
      icon={<Icon name="BookOpen" size={16} color={theme.colors.accent} />}
      open={open}
      onOpenChange={(next) => (!next ? onClose() : undefined)}
    >
      <Modal.Content {...accountModalLayout} style={{ backgroundColor: theme.colors.surface1 }}>
        <View style={styles.container}>
          <View style={styles.tabBar}>
            {tabs.map((tab) => {
              const selected = tab.id === activeTab;
              return (
                <Pressable
                  key={tab.id}
                  accessibilityRole="button"
                  accessibilityState={selected ? { selected: true } : undefined}
                  onPress={() => setActiveTab(tab.id)}
                  style={({ pressed }) => [
                    styles.tabButton,
                    {
                      backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface0,
                      borderColor: selected ? theme.colors.accent : theme.colors.border,
                      opacity: pressed ? 0.8 : 1,
                    },
                  ]}
                >
                  <Icon
                    name={tab.icon}
                    size={13}
                    color={selected ? theme.colors.accent : theme.colors.foregroundMuted}
                  />
                  <Text
                    accessibilityLanguage={locale}
                    style={[
                      styles.tabText,
                      { color: selected ? theme.colors.foreground : theme.colors.foregroundMuted },
                    ]}
                  >
                    {tab.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {activeTab === "hosts" ? (
            <View style={styles.section}>
              <GuideCard
                icon="Activity"
                iconColor={isLocalPluginHost ? theme.colors.statusSuccess : theme.colors.accent}
                title={t("guide.currentSessionTitle")}
                badge={{
                  label: isLocalPluginHost ? t("guide.modeLocal") : t("guide.modeRemote"),
                  tone: isLocalPluginHost ? "success" : "accent",
                }}
                borderColor={theme.colors.border}
                theme={theme}
                locale={locale}
              >
                <View style={styles.kvList}>
                  <View style={styles.kvRow}>
                    <Text
                      accessibilityLanguage={locale}
                      style={[styles.kvLabel, { color: theme.colors.foregroundMuted }]}
                    >
                      {t("guide.currentPluginHost")}
                    </Text>
                    <Text
                      accessibilityLanguage={locale}
                      style={[styles.kvValue, { color: theme.colors.foreground }]}
                    >
                      {pluginHostLabel}
                    </Text>
                  </View>
                  {hostCount > 1 ? (
                    <View style={styles.kvRow}>
                      <Text
                        accessibilityLanguage={locale}
                        style={[styles.kvLabel, { color: theme.colors.foregroundMuted }]}
                      >
                        {t("guide.currentTargetHost")}
                      </Text>
                      <Text
                        accessibilityLanguage={locale}
                        style={[styles.kvValue, { color: theme.colors.foreground }]}
                      >
                        {activeHostLabel}
                      </Text>
                    </View>
                  ) : null}
                </View>
              </GuideCard>

              <GuideCard
                icon="Server"
                iconColor={theme.colors.accent}
                title={t("guide.centerTitle")}
                badge={centerBadge}
                theme={theme}
                locale={locale}
              >
                <BulletList
                  items={[
                    t("guide.centerPoint1"),
                    t("guide.centerPoint2"),
                    t("guide.centerPoint3"),
                  ]}
                  dotColor={theme.colors.accent}
                  textColor={theme.colors.foregroundMuted}
                  locale={locale}
                />
              </GuideCard>

              <GuideCard
                icon="Layers"
                iconColor={theme.colors.foregroundMuted}
                title={t("guide.topBarTitle")}
                badge={{ label: t("guide.topBarBadge"), tone: "muted" }}
                theme={theme}
                locale={locale}
              >
                <BulletList
                  items={[
                    t("guide.topBarPoint1"),
                    t("guide.topBarPoint2"),
                    t("guide.topBarPoint3"),
                  ]}
                  dotColor={theme.colors.foregroundMuted}
                  textColor={theme.colors.foregroundMuted}
                  locale={locale}
                />
              </GuideCard>

              <View
                style={[
                  styles.callout,
                  {
                    backgroundColor: theme.colors.surface0,
                    borderColor: theme.colors.accent,
                  },
                ]}
              >
                <Icon name="Info" size={15} color={theme.colors.accent} />
                <Text
                  accessibilityLanguage={locale}
                  style={[styles.bulletText, { color: theme.colors.foreground }]}
                >
                  {t("guide.hostsRuleSummary")}
                </Text>
              </View>
            </View>
          ) : null}

          {activeTab === "accounts" ? (
            <View style={styles.section}>
              <Text
                accessibilityLanguage={locale}
                style={[styles.sectionLead, { color: theme.colors.foregroundMuted }]}
              >
                {t("guide.accountsLead")}
              </Text>

              <GuideCard
                icon="Layers"
                iconColor={theme.colors.accent}
                title={t("guide.builtinTitle")}
                theme={theme}
                locale={locale}
              >
                <Text
                  accessibilityLanguage={locale}
                  style={[styles.cardBody, { color: theme.colors.foregroundMuted }]}
                >
                  {t("guide.builtinBody")}
                </Text>
              </GuideCard>

              <GuideCard
                icon="FolderLock"
                iconColor={theme.colors.accent}
                title={t("guide.isolatedTitle")}
                theme={theme}
                locale={locale}
              >
                <Text
                  accessibilityLanguage={locale}
                  style={[styles.cardBody, { color: theme.colors.foregroundMuted }]}
                >
                  {t("guide.isolatedBody")}
                </Text>
              </GuideCard>

              <GuideCard
                icon="Waypoints"
                iconColor={theme.colors.statusSuccess}
                title={t("guide.relayTitle")}
                theme={theme}
                locale={locale}
              >
                <Text
                  accessibilityLanguage={locale}
                  style={[styles.cardBody, { color: theme.colors.foregroundMuted }]}
                >
                  {t("guide.relayBody")}
                </Text>
              </GuideCard>

              <GuideCard
                icon="Sparkles"
                iconColor={theme.colors.accent}
                title={t("guide.domesticQuotaTitle")}
                theme={theme}
                locale={locale}
              >
                <Text
                  accessibilityLanguage={locale}
                  style={[styles.cardBody, { color: theme.colors.foregroundMuted }]}
                >
                  {t("guide.domesticQuotaBody")}
                </Text>
              </GuideCard>
            </View>
          ) : null}

          {activeTab === "network" ? (
            <View style={styles.section}>
              <Text
                accessibilityLanguage={locale}
                style={[styles.sectionLead, { color: theme.colors.foregroundMuted }]}
              >
                {t("guide.networkLead")}
              </Text>

              <GuideCard
                icon="Network"
                iconColor={theme.colors.statusSuccess}
                title={t("guide.lanProxyTitle")}
                badge={{ label: t("guide.lanProxyBadge"), tone: "success" }}
                theme={theme}
                locale={locale}
              >
                <BulletList
                  items={[t("guide.lanProxyPoint1"), t("guide.lanProxyPoint2")]}
                  dotColor={theme.colors.statusSuccess}
                  textColor={theme.colors.foregroundMuted}
                  locale={locale}
                />
              </GuideCard>

              <GuideCard
                icon="Terminal"
                iconColor={theme.colors.accent}
                title={t("guide.sshRouteTitle")}
                badge={{ label: t("guide.sshRouteBadge"), tone: "accent" }}
                theme={theme}
                locale={locale}
              >
                <BulletList
                  items={[t("guide.sshRoutePoint1"), t("guide.sshRoutePoint2")]}
                  dotColor={theme.colors.accent}
                  textColor={theme.colors.foregroundMuted}
                  locale={locale}
                />
              </GuideCard>

              <GuideCard
                icon="Send"
                iconColor={theme.colors.accent}
                title={t("guide.codexShareTitle")}
                badge={{ label: t("guide.codexShareBadge"), tone: "accent" }}
                theme={theme}
                locale={locale}
              >
                <BulletList
                  items={[t("guide.codexSharePoint1"), t("guide.codexSharePoint2")]}
                  dotColor={theme.colors.accent}
                  textColor={theme.colors.foregroundMuted}
                  locale={locale}
                />
              </GuideCard>
            </View>
          ) : null}

          {activeTab === "workflow" ? (
            <View style={styles.section}>
              <GuideCard
                icon="CheckCircle2"
                iconColor={theme.colors.statusSuccess}
                title={t("guide.stepsTitle")}
                theme={theme}
                locale={locale}
              >
                <View style={styles.section}>
                  {(
                    [
                      { num: "1", title: t("guide.step1Title"), body: t("guide.step1Body") },
                      { num: "2", title: t("guide.step2Title"), body: t("guide.step2Body") },
                      { num: "3", title: t("guide.step3Title"), body: t("guide.step3Body") },
                    ] as const
                  ).map((step) => (
                    <View key={step.num} style={styles.stepRow}>
                      <View style={[styles.stepBadge, { backgroundColor: theme.colors.accent }]}>
                        <Text
                          style={[styles.stepBadgeText, { color: theme.colors.accentForeground }]}
                        >
                          {step.num}
                        </Text>
                      </View>
                      <View style={styles.stepContent}>
                        <Text
                          accessibilityLanguage={locale}
                          style={[styles.stepTitle, { color: theme.colors.foreground }]}
                        >
                          {step.title}
                        </Text>
                        <Text
                          accessibilityLanguage={locale}
                          style={[styles.cardBody, { color: theme.colors.foregroundMuted }]}
                        >
                          {step.body}
                        </Text>
                      </View>
                    </View>
                  ))}
                </View>
              </GuideCard>

              <GuideCard
                icon="AlertTriangle"
                iconColor={theme.colors.statusWarning}
                title={t("guide.faqTitle")}
                theme={theme}
                locale={locale}
              >
                <View style={styles.section}>
                  {(
                    [
                      { q: t("guide.faq1Q"), a: t("guide.faq1A") },
                      { q: t("guide.faq2Q"), a: t("guide.faq2A") },
                      { q: t("guide.faq3Q"), a: t("guide.faq3A") },
                    ] as const
                  ).map((item, idx) => (
                    <View key={idx} style={styles.faqItem}>
                      <Text
                        accessibilityLanguage={locale}
                        style={[styles.faqQuestion, { color: theme.colors.foreground }]}
                      >
                        {item.q}
                      </Text>
                      <Text
                        accessibilityLanguage={locale}
                        style={[styles.cardBody, { color: theme.colors.foregroundMuted }]}
                      >
                        {item.a}
                      </Text>
                    </View>
                  ))}
                </View>
              </GuideCard>
            </View>
          ) : null}

          <View style={styles.footer}>
            <ActionButton
              label={t("guide.close")}
              variant="primary"
              size="md"
              theme={theme}
              onPress={onClose}
            />
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}
