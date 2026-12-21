// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

import {
  Boxes,
  Building2,
  CreditCard,
  HardDrive,
  Laptop,
  Mail,
  MessageSquare,
  Monitor,
  Paintbrush,
  Plug,
  RefreshCw,
  Server,
  Shield,
  ShieldCheck,
  User,
  Users,
  Zap,
  type LucideIcon,
} from "lucide-react-native";

export type SettingsTabId =
  | "workspace"
  | "people"
  | "chat"
  | "email"
  | "models"
  | "access"
  | "integrations"
  | "automations"
  | "data"
  | "disk"
  | "remote-control"
  | "account"
  | "security"
  | "computer-files"
  | "billing"
  | "compute"
  | "appearance"
  | "updates";

export type SettingsTabGroup = "settings" | "plan" | "personal";

export type SettingsTabDefinition = {
  id: SettingsTabId;
  label: string;
  Icon: LucideIcon;
  group: SettingsTabGroup;
  /**
   * One line under the tab's title, drawn by the Settings header. It exists so a
   * screen does not have to draw a second heading and blurb of its own under a
   * header that already names it (SHO-682).
   */
  description?: string;
  cloudOnly?: boolean;
  localOnly?: boolean;
  /** Only shown when running inside the Electron desktop shell — regardless
   * of `localMode` (a cloud-connected desktop install still needs the
   * updater, since `localMode` there reflects the app-mode API, not whether
   * the client is Electron). See `visibleSettingsTabs`'s `isDesktop` param. */
  desktopOnly?: boolean;
};

export const SETTINGS_TABS: readonly SettingsTabDefinition[] = [
  { id: "workspace", label: "Workspace", Icon: Building2, group: "settings" },
  {
    id: "people",
    label: "People",
    Icon: Users,
    group: "settings",
    cloudOnly: true,
  },
  { id: "chat", label: "Chat", Icon: MessageSquare, group: "settings" },
  { id: "email", label: "Mail", Icon: Mail, group: "settings" },
  { id: "models", label: "Models", Icon: Boxes, group: "settings" },
  {
    id: "access",
    label: "Access",
    Icon: ShieldCheck,
    group: "settings",
  },
  { id: "integrations", label: "Integrations", Icon: Plug, group: "settings" },
  { id: "automations", label: "Automations", Icon: Zap, group: "settings" },
  {
    id: "data",
    label: "Backup & export",
    Icon: Server,
    group: "settings",
    description:
      "Download everything that belongs to this workspace as one archive, restore one, or move the workspace to the other side without an archive at all.",
  },
  { id: "disk", label: "Disk", Icon: HardDrive, group: "settings" },
  {
    id: "remote-control",
    label: "Remote Control",
    Icon: Monitor,
    group: "settings",
  },
  {
    id: "security",
    label: "Security",
    Icon: Shield,
    group: "settings",
    localOnly: true,
  },
  {
    id: "computer-files",
    label: "Computer and files",
    Icon: Laptop,
    group: "settings",
    localOnly: true,
    desktopOnly: true,
  },
  { id: "billing", label: "Billing", Icon: CreditCard, group: "plan" },
  {
    id: "compute",
    label: "Compute",
    Icon: Server,
    group: "plan",
    cloudOnly: true,
  },
  { id: "account", label: "Account", Icon: User, group: "personal" },
  {
    id: "appearance",
    label: "Appearance",
    Icon: Paintbrush,
    group: "personal",
  },
  {
    id: "updates",
    label: "Updates",
    Icon: RefreshCw,
    group: "personal",
    desktopOnly: true,
  },
];

const SETTINGS_TAB_BY_ID = new Map(SETTINGS_TABS.map((tab) => [tab.id, tab]));

export function settingsTab(id: SettingsTabId): SettingsTabDefinition {
  const tab = SETTINGS_TAB_BY_ID.get(id);
  if (!tab) throw new Error(`Unknown settings tab: ${id}`);
  return tab;
}

/** The inputs every Settings nav list is built from. */
export type SettingsNavOptions = {
  localMode?: boolean;
  showBilling?: boolean;
  isDesktop?: boolean;
  teamChat?: boolean;
  /** `Platform.OS` — Compute purchases are hidden on iOS. */
  platform?: string;
  /** Whether the People tab exists; defaults to the cloud rule. */
  showPeople?: boolean;
};

export type SettingsSidebarSection = {
  id: "workspace" | "account";
  label?: string;
  items: SettingsTabId[];
};

/**
 * The wide-layout sidebar, in order. `(app)/settings.tsx` renders exactly these
 * ids, and `__tests__/settings-tabs-reachable.test.ts` reads this builder to
 * catch a tab settings.tsx renders but no nav list offers (SHO-678).
 */
export function settingsSidebarSections({
  localMode = false,
  showBilling = true,
  isDesktop = false,
  teamChat = false,
  platform,
  showPeople,
}: SettingsNavOptions = {}): SettingsSidebarSection[] {
  const peopleVisible = showPeople ?? !(localMode || !showBilling);
  const workspace: SettingsTabId[] = [
    ...(peopleVisible ? (["people"] as const) : []),
    ...(teamChat ? (["chat", "email"] as const) : []),
    "models",
    "access",
    "integrations",
    "automations",
    "disk",
    "data",
    "remote-control",
    ...(showBilling
      ? ([...(platform !== "ios" ? (["compute"] as const) : []), "billing"] as const)
      : (["billing"] as const)),
  ];
  const account: SettingsTabId[] = [
    "account",
    "appearance",
    ...(!showBilling ? (["security"] as const) : []),
    ...(!showBilling && isDesktop ? (["computer-files"] as const) : []),
    ...(isDesktop ? (["updates"] as const) : []),
  ];
  return [
    { id: "workspace", items: workspace },
    { id: "account", label: "Account", items: account },
  ];
}

/**
 * The narrow-window tab bar: cloud's list, or local's, with chat preferences
 * filtered by the caller (`chat`/`email` are left in here so the bar can apply
 * `teamChat` itself).
 */
export function settingsTabBarIds({
  localMode = false,
  showBilling = true,
  isDesktop = false,
  platform,
}: SettingsNavOptions = {}): SettingsTabId[] {
  const cloud: SettingsTabId[] = [
    "workspace",
    "people",
    "chat",
    "email",
    "models",
    "access",
    "integrations",
    "automations",
    "data",
    "remote-control",
    "account",
    "appearance",
    ...(platform !== "ios" ? (["compute"] as const) : []),
    "billing",
    ...(isDesktop ? (["updates"] as const) : []),
  ];
  const local: SettingsTabId[] = [
    "workspace",
    "chat",
    "email",
    "models",
    "access",
    "integrations",
    "automations",
    "data",
    "remote-control",
    "account",
    "appearance",
    "security",
    ...(isDesktop ? (["computer-files"] as const) : []),
    "billing",
    ...(isDesktop ? (["updates"] as const) : []),
  ];
  return showBilling && !localMode ? cloud : local;
}

export function settingsNavItems(
  ids: readonly SettingsTabId[]
): Array<{ id: SettingsTabId; label: string; icon: LucideIcon }> {
  return ids.map((id) => {
    const tab = settingsTab(id);
    return { id: tab.id, label: tab.label, icon: tab.Icon };
  });
}

export function visibleSettingsTabs({
  localMode = false,
  showBilling = true,
  platform,
  isDesktop = false,
  teamChat = false,
}: {
  localMode?: boolean;
  showBilling?: boolean;
  platform?: string;
  isDesktop?: boolean;
  /** Chat preferences only exist in a team workspace; default off so callers
   * that have not opted in never list a tab they cannot render. */
  teamChat?: boolean;
} = {}): SettingsTabDefinition[] {
  return SETTINGS_TABS.filter((tab) => {
    if (tab.id === "chat" || tab.id === "email") return teamChat;
    if (tab.id === "compute") return showBilling && platform !== "ios";
    // Desktop-only tabs that also need the local API (computer use, local apps).
    if (tab.desktopOnly && tab.localOnly) return isDesktop && localMode;
    if (tab.desktopOnly) return isDesktop;
    if (tab.localOnly) return localMode;
    if (tab.cloudOnly) return !localMode && showBilling;
    return true;
  });
}
