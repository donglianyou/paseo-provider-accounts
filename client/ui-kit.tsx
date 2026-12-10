import { useTranslation } from "@getpaseo/plugin/client";
import { messages } from "./messages";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { ReactNode } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";

export type ButtonVariant = "primary" | "secondary" | "outline" | "ghost" | "danger";

export interface ActionButtonProps {
  label: string;
  loadingLabel?: string;
  icon?: string;
  variant?: ButtonVariant;
  size?: "sm" | "md";
  disabled?: boolean;
  loading?: boolean;
  theme: PluginTheme;
  onPress: () => void;
}

const uiStyles = StyleSheet.create({
  buttonBase: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    borderRadius: 999,
    borderWidth: 1,
  },
  buttonSm: {
    paddingHorizontal: 11,
    paddingVertical: 6,
    minHeight: 30,
  },
  buttonMd: {
    paddingHorizontal: 15,
    paddingVertical: 8,
    minHeight: 36,
  },
  buttonTextSm: {
    fontSize: 12,
    fontWeight: "500",
  },
  buttonTextMd: {
    fontSize: 13,
    fontWeight: "500",
  },
  pill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 9,
    paddingVertical: 3,
    borderRadius: 999,
    borderWidth: 1,
  },
  pillDot: {
    width: 6,
    height: 6,
    borderRadius: 999,
  },
  pillText: {
    fontSize: 11,
    fontWeight: "500",
  },
  chip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
    maxWidth: "100%",
  },
  chipText: {
    fontSize: 11,
  },
  filterBar: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  filterItem: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: 1,
  },
  filterText: {
    fontSize: 12,
    fontWeight: "500",
  },
  filterCount: {
    fontSize: 11,
  },
  card: {
    borderRadius: 12,
    borderWidth: 1,
    overflow: "hidden",
  },
  emptyBox: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 24,
    alignItems: "center",
    gap: 10,
  },
});

export function ActionButton({
  label,
  loadingLabel,
  icon,
  variant = "secondary",
  size = "sm",
  disabled = false,
  loading = false,
  theme,
  onPress,
}: ActionButtonProps) {
  const { locale } = useTranslation(messages);
  const isDisabled = disabled || loading;
  let backgroundColor = theme.colors.surface2;
  let borderColor = theme.colors.border;
  let textColor = theme.colors.foreground;

  if (variant === "primary") {
    backgroundColor = theme.colors.accent;
    borderColor = theme.colors.accent;
    textColor = theme.colors.accentForeground;
  } else if (variant === "outline") {
    backgroundColor = "transparent";
    borderColor = theme.colors.border;
    textColor = theme.colors.foreground;
  } else if (variant === "ghost") {
    backgroundColor = "transparent";
    borderColor = "transparent";
    textColor = theme.colors.foregroundMuted;
  } else if (variant === "danger") {
    backgroundColor = theme.colors.statusDanger;
    borderColor = theme.colors.statusDanger;
    textColor = "#ffffff";
  }

  return (
    <Pressable
      accessibilityRole="button"
      disabled={isDisabled}
      onPress={onPress}
      style={({ pressed }) => [
        uiStyles.buttonBase,
        size === "sm" ? uiStyles.buttonSm : uiStyles.buttonMd,
        {
          backgroundColor,
          borderColor,
          opacity: isDisabled ? 0.48 : pressed ? 0.78 : 1,
        },
      ]}
    >
      {loading ? (
        <ActivityIndicator size="small" color={textColor} />
      ) : icon ? (
        <Icon name={icon} size={size === "sm" ? 13 : 15} color={textColor} />
      ) : null}
      <Text accessibilityLanguage={locale}
        numberOfLines={1}
        style={[size === "sm" ? uiStyles.buttonTextSm : uiStyles.buttonTextMd, { color: textColor }]}
      >
        {loading ? (loadingLabel ?? `${label}...`) : label}
      </Text>
    </Pressable>
  );
}

export type PillTone = "success" | "warning" | "danger" | "muted" | "accent";

export function StatusPill({
  label,
  tone,
  theme,
}: {
  label: string;
  tone: PillTone;
  theme: PluginTheme;
}) {
  const { locale } = useTranslation(messages);
  const toneColor =
    tone === "success"
      ? theme.colors.statusSuccess
      : tone === "warning"
        ? theme.colors.statusWarning
        : tone === "danger"
          ? theme.colors.statusDanger
          : tone === "accent"
            ? theme.colors.accent
            : theme.colors.foregroundMuted;

  return (
    <View
      style={[
        uiStyles.pill,
        {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
        },
      ]}
    >
      <View style={[uiStyles.pillDot, { backgroundColor: toneColor }]} />
      <Text accessibilityLanguage={locale} numberOfLines={1} style={[uiStyles.pillText, { color: toneColor }]}>
        {label}
      </Text>
    </View>
  );
}

export function MetaChip({
  icon,
  text,
  tone = "muted",
  theme,
}: {
  icon: string;
  text: string;
  tone?: PillTone;
  theme: PluginTheme;
}) {
  const { locale } = useTranslation(messages);
  const color =
    tone === "danger"
      ? theme.colors.statusDanger
      : tone === "warning"
        ? theme.colors.statusWarning
        : tone === "success"
          ? theme.colors.statusSuccess
          : tone === "accent"
            ? theme.colors.accent
            : theme.colors.foregroundMuted;
  const borderColor = tone === "muted" ? theme.colors.border : color;
  return (
    <View
      style={[
        uiStyles.chip,
        {
          backgroundColor: theme.colors.surface0,
          borderColor,
        },
      ]}
    >
      <Icon name={icon} size={12} color={color} />
      <Text accessibilityLanguage={locale} numberOfLines={1} style={[uiStyles.chipText, { color }]}>
        {text}
      </Text>
    </View>
  );
}

export function FilterTabs<Value extends string>({
  options,
  value,
  onChange,
  theme,
}: {
  options: readonly { value: Value; label: string; count: number }[];
  value: Value;
  onChange: (next: Value) => void;
  theme: PluginTheme;
}) {
  const { locale } = useTranslation(messages);
  return (
    <View style={uiStyles.filterBar}>
      {options.map((option) => {
        const active = option.value === value;
        return (
          <Pressable
            key={option.value}
            accessibilityRole="button"
            onPress={() => onChange(option.value)}
            style={({ pressed }) => [
              uiStyles.filterItem,
              {
                backgroundColor: active ? theme.colors.surface2 : "transparent",
                borderColor: active ? theme.colors.foregroundMuted : theme.colors.border,
                opacity: pressed ? 0.78 : 1,
              },
            ]}
          >
            <Text accessibilityLanguage={locale}
              style={[
                uiStyles.filterText,
                { color: active ? theme.colors.foreground : theme.colors.foregroundMuted },
              ]}
            >
              {option.label}
            </Text>
            <Text accessibilityLanguage={locale} style={[uiStyles.filterCount, { color: theme.colors.foregroundMuted }]}>
              {option.count}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export function SurfaceCard({
  children,
  theme,
}: {
  children: ReactNode;
  theme: PluginTheme;
}) {
  return (
    <View
      style={[
        uiStyles.card,
        {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
        },
      ]}
    >
      {children}
    </View>
  );
}

export function EmptyCard({
  icon,
  title,
  hint,
  action,
  theme,
}: {
  icon: string;
  title: string;
  hint: string;
  action?: ReactNode;
  theme: PluginTheme;
}) {
  const { locale } = useTranslation(messages);
  return (
    <View
      style={[
        uiStyles.emptyBox,
        {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
        },
      ]}
    >
      <Icon name={icon} size={24} color={theme.colors.foregroundMuted} />
      <Text accessibilityLanguage={locale} style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "500" }}>
        {title}
      </Text>
      <Text accessibilityLanguage={locale}
        style={{
          color: theme.colors.foregroundMuted,
          fontSize: 12,
          textAlign: "center",
          lineHeight: 18,
        }}
      >
        {hint}
      </Text>
      {action ? <View style={{ marginTop: 4 }}>{action}</View> : null}
    </View>
  );
}

export function shortenHomePath(fullPath: string | null, hostHome: string): string {
  if (!fullPath) return "";
  if (hostHome && fullPath.startsWith(hostHome)) {
    const tail = fullPath.slice(hostHome.length);
    if (!tail || tail.startsWith("/") || tail.startsWith("\\")) {
      return `~${tail}`;
    }
  }
  return fullPath;
}
