import { useCallback, useMemo, useState, type ReactNode } from "react";
import { StyleSheet, Text, View } from "react-native";
import access from "../shared/access.json";
import { channelProfiles, type Channel } from "../shared/access-config";
import type { GatewayState } from "../shared/gateway";
import {
  connectionGuide,
  guideText,
  type ConnectionGuide,
  type GuideExample,
} from "./connection-guide.mjs";
import type { GatewayPanel } from "./gateway-modal";
import { ActionButton } from "./ui-kit";

const styles = StyleSheet.create({
  row: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 },
  field: { flexGrow: 1, flexBasis: 180, minWidth: 0, gap: 4 },
  value: { fontSize: 13, lineHeight: 19, fontWeight: "500", writingDirection: "ltr" },
  example: { writingDirection: "ltr", textAlign: "left" },
  badge: {
    borderRadius: 7,
    minWidth: 24,
    paddingHorizontal: 6,
    paddingVertical: 4,
    textAlign: "center",
    fontSize: 12,
    fontWeight: "700",
  },
});
interface GuideProps {
  panel: GatewayPanel;
  channel: Channel;
  state: GatewayState;
  root: string;
  authorize: () => void;
  settings: () => void;
  models: () => void;
  children: ReactNode;
}
function Heading({
  panel,
  number,
  title,
  children,
}: {
  panel: GatewayPanel;
  number: number;
  title: string;
  children?: ReactNode;
}) {
  const { css, theme } = panel;
  const badge = useMemo(
    () => [
      styles.badge,
      { color: theme.colors.accentForeground, backgroundColor: theme.colors.accent },
    ],
    [theme],
  );
  return (
    <View style={styles.row}>
      <Text style={badge}>{number}</Text>
      <Text style={css.label}>{title}</Text>
      {children}
    </View>
  );
}

function SetupNotice({ panel, state, channel, settings, models }: GuideProps) {
  const { css, t, theme, busy } = panel;
  const direct = !channelProfiles[channel].agents;
  const enabled = new Set(state.settings.models);
  const hasDirect = state.routes.some((route) => route.kind !== "agent" && enabled.has(route.id));
  let notice;
  if (!state.running) notice = { text: t("connection.off"), models: false };
  else if (!enabled.size) notice = { text: t("connection.modelNeeded"), models: true };
  else if (direct && !hasDirect) notice = { text: t("connection.directNeeded"), models: true };
  else if (
    channel === "extension" &&
    !state.settings.origins.some((origin) => origin.startsWith("chrome-extension://"))
  )
    notice = { text: t("connection.originNeeded"), models: false };
  if (!notice) return null;
  return (
    <View style={css.line}>
      <View style={styles.field}>
        <Text style={css.warning}>{notice.text}</Text>
      </View>
      <ActionButton
        theme={theme}
        disabled={busy}
        variant="outline"
        label={t(notice.models ? "gateway.models" : "gateway.settings")}
        onPress={notice.models ? models : settings}
      />
    </View>
  );
}

function Address({ panel, label, value }: { panel: GatewayPanel; label: string; value: string }) {
  const { css, t, copy, theme } = panel;
  const valueStyle = useMemo(() => [styles.value, { color: theme.colors.foreground }], [theme]);
  const copyValue = useCallback(() => void copy(value, label), [copy, value, label]);
  return (
    <View style={css.line}>
      <View style={styles.field}>
        <Text style={css.hint}>{label}</Text>
        <Text selectable style={valueStyle}>
          {value}
        </Text>
      </View>
      <ActionButton
        theme={theme}
        label={t("gateway.copy")}
        icon="Copy"
        variant="outline"
        onPress={copyValue}
      />
    </View>
  );
}

function Format({
  panel,
  example,
  index,
  active,
  select,
}: {
  panel: GatewayPanel;
  example: GuideExample;
  index: number;
  active: boolean;
  select: (value: number) => void;
}) {
  const pick = useCallback(() => select(index), [index, select]);
  return (
    <ActionButton
      theme={panel.theme}
      variant={active ? "primary" : "outline"}
      label={example.label}
      onPress={pick}
    />
  );
}

function ExampleCard({
  panel,
  guide,
  example,
  index,
  select,
}: {
  panel: GatewayPanel;
  guide: ConnectionGuide;
  example: GuideExample;
  index: number;
  select: (value: number) => void;
}) {
  const { css, t, theme, copy, profile } = panel;
  const codeStyle = useMemo(() => [css.example, styles.example], [css]);
  const copyCode = useCallback(() => void copy(example.code, example.label), [copy, example]);
  const copySource = useCallback(
    () => void copy(profile.clientSource, "URL"),
    [copy, profile.clientSource],
  );
  return (
    <View style={css.card}>
      <Heading panel={panel} number={2} title={t("connection.configure")} />
      <View style={styles.row}>
        {guide.examples.map((entry, i) => (
          <Format
            key={entry.label}
            panel={panel}
            example={entry}
            index={i}
            active={index === i}
            select={select}
          />
        ))}
      </View>
      <Address panel={panel} value={example.address ?? guide.address} label={guide.addressLabel} />
      {example.endpoint && example.method && (
        <Address panel={panel} value={example.endpoint} label={example.method} />
      )}
      <Text style={css.hint}>{example.hint}</Text>
      <Text selectable style={codeStyle}>
        {example.code}
      </Text>
      <View style={styles.row}>
        <ActionButton
          theme={theme}
          icon="Copy"
          variant="outline"
          label={t("connection.copyExample")}
          onPress={copyCode}
        />
        {guide.source && (
          <ActionButton
            theme={theme}
            icon="Folder"
            variant="ghost"
            label={t("gateway.files")}
            onPress={copySource}
          />
        )}
      </View>
    </View>
  );
}

function Verification({
  panel,
  guide,
  example,
}: {
  panel: GatewayPanel;
  guide: ConnectionGuide;
  example: GuideExample;
}) {
  const { css, t, theme, copy, profile } = panel;
  const [expanded, setExpanded] = useState(false);
  const toggle = useCallback(() => setExpanded((old) => !old), []);
  const copyAll = useCallback(
    () => void copy(guideText(guide, example, profile.clientSource), t("gateway.guide")),
    [copy, profile.clientSource, guide, example, t],
  );
  return (
    <View style={css.card}>
      <Heading panel={panel} number={3} title={t("connection.verify")} />
      <Text style={css.hint}>{guide.verify}</Text>
      <View style={styles.row}>
        <ActionButton
          theme={theme}
          icon="Copy"
          variant="outline"
          label={t("connection.copyGuide")}
          onPress={copyAll}
        />
        <ActionButton
          theme={theme}
          icon={expanded ? "ChevronUp" : "ChevronDown"}
          variant="ghost"
          label={guide.troubleLabel}
          onPress={toggle}
        />
      </View>
      {expanded &&
        guide.troubleshooting.map((tip) => (
          <Text key={tip} selectable style={css.hint}>
            {tip}
          </Text>
        ))}
    </View>
  );
}

export function GatewayGuide(props: GuideProps) {
  const { panel, root, channel, children, authorize } = props;
  const { t, css, theme, busy } = panel;
  const [index, setIndex] = useState(0);
  const guide = useMemo(() => connectionGuide(channel, root, access, t), [channel, root, t]);
  if (!guide)
    return (
      <Text accessibilityRole="alert" style={css.error}>
        {t("connection.invalidAddress")}
      </Text>
    );
  const example = guide.examples[index];
  return (
    <>
      <View style={css.card}>
        <Text style={css.hint}>{t("connection.helpScope")}</Text>
        {children}
        <Heading number={1} title={t("connection.prepare") + " · " + guide.name} panel={panel}>
          <ActionButton
            theme={theme}
            icon="Key"
            label={t("gateway.configure")}
            disabled={busy}
            onPress={authorize}
          />
        </Heading>
        <Text style={css.hint}>{guide.setup}</Text>
        {guide.steps.map((step) => (
          <Text selectable key={step} style={css.hint}>
            {step}
          </Text>
        ))}
        {guide.localWarning && <Text style={css.warning}>{guide.localWarning}</Text>}
        <SetupNotice {...props} />
      </View>
      <ExampleCard panel={panel} guide={guide} example={example} index={index} select={setIndex} />
      <Verification panel={panel} guide={guide} example={example} />
    </>
  );
}
