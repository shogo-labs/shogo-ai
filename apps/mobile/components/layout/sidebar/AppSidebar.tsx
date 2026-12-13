// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * AppSidebar - Responsive navigation sidebar matching staging design
 *
 * This module owns responsive shell rendering and workspace/invite/billing/
 * project-filter state. Leaf UI and tree components live alongside it.
 */

import { useState, useCallback, useEffect, useMemo, useRef, type ReactNode } from "react";
import {
  View,
  Text,
  Pressable,
  BackHandler,
  useWindowDimensions,
  Platform,
  Animated,
  Easing,
  StyleSheet,
} from "react-native";
import { usePostHogSafe } from "../../../contexts/posthog";
import { useResolvedTheme } from "../../../contexts/theme";
import { EVENTS, trackEvent } from "../../../lib/analytics";
import {
  UPGRADE_CTA_LABEL,
  UPGRADE_PLAN_PRICE_LABEL,
} from "../../../lib/billing-config";
import { formatModKey } from "../../../lib/keyboard-shortcuts";
import { trialCta } from "../../../lib/intro-offer-cta";
import {
  Popover,
  PopoverBackdrop,
  PopoverBody,
  PopoverContent,
} from "@/components/ui/popover";
import { usePathname, useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { observer } from "mobx-react-lite";
import {
  Home,
  MessageCircle,
  ListTodo,
  LayoutGrid,
  Activity,
  Target,
  Search,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  PanelLeftClose,
  Plus,
  MessageSquarePlus,
  Inbox,
  Store,
  Bookmark,
  Mic,
  Laptop,
  SlidersHorizontal,
  Check,
  UserPlus,
} from "lucide-react-native";
import { cn } from "@shogo/shared-ui/primitives";
import type { PrimaryNavId, SidebarTabId } from "@shogo/shared-app";
import { CommandPalette, useCommandPalette } from "../CommandPalette";
import { useActiveInstance } from "../../../contexts/active-instance";
import { useWorkspaceInView } from "../../../hooks/useWorkspaceInView";
import { useWorkspaceHosts } from "../../../hooks/useWorkspaceHosts";
import {
  buildWorkspaceEntries,
  currentWorkspaceKey,
  type WorkspaceEntry,
} from "../../../lib/workspace-entries";
import { ShogoWordmark } from "../../branding/ShogoWordmark";
import { useAuth } from "../../../contexts/auth";
import {
  useProjectCollection,
  useWorkspaceCollection,
  useDomainActions,
  useDomainHttp,
} from "../../../contexts/domain";
import { useInviteDialog } from "../../workspace/invite-dialog-context";
import { usePermissions } from "../../../hooks/usePermissions";
import { useBillingData } from "@shogo/shared-app/hooks";
import { api } from "../../../lib/api";
import { trackPurchase, trackTrialStart } from "../../../lib/tracking";
import {
  getActiveWorkspaceId,
  setActiveWorkspaceId,
  resolveActiveWorkspaceId,
  subscribeActiveWorkspaceId,
} from "../../../lib/workspace-store";
import {
  reloadAfterWorkspaceSwitch,
  scheduleWorkspaceSwitch,
} from "../../../lib/switch-workspace";
import { workspaceProjectFilter } from "../../../lib/project-load";
import { usePlatformConfig } from "../../../lib/platform-config";
import { useCloudBillingSummary } from "../../../hooks/useCloudBillingSummary";
import { useFirstPaint } from "../../../lib/first-paint";
import {
  nativePhoneCanvas,
  WEB_WIDE_MIN_WIDTH,
  useNativePhoneIconChrome,
} from "../../../lib/native-phone-layout";
import { densityFor } from "../../../lib/phone-density";
import {
  nativeDrawerFooterInset,
  nativeDrawerSideInset,
  nativeDrawerTopInset,
} from "../../../lib/use-native-drawer-swipe";
import { invitationEvents } from "../../../lib/invitation-events";
import { projectSidebarEvents } from "../../../lib/project-sidebar-events";
import { WorkspaceChromeSkeletonRows } from "../WorkspaceChromeSkeleton";
import { useWorkspaceExperience } from "../../../hooks/useWorkspaceExperience";
import {
  effectiveSidebarProjectFilter,
  getPinnedProjectIds,
  setPinnedProjectIds,
  getProjectFilter,
  setProjectFilter,
  type ProjectSort,
  type ProjectScope,
} from "../../../lib/project-prefs-store";
import { NavItem } from "./NavItem";
import { ProjectTreeItem } from "./ProjectTreeItem";
import { TeamChatSidebarProvider } from "../../team-chat/TeamChatSidebarProvider";
import { ChannelsPanel } from "../../team-chat/panels/ChannelsPanel";
import { DmsPanel } from "../../team-chat/panels/DmsPanel";
import { AgentsPanel } from "../../team-chat/panels/AgentsPanel";
import { ActivityFeed } from "../../activity/ActivityFeed";
import { WideSidebar } from "./WideSidebar";
import { SidebarScrollView } from "./SidebarScrollContext";
import { HomePanel, MorePanel } from "./TabPanels";
import { PanelLink } from "../../team-chat/ConversationRows";
import { useSavedCount } from "../../../hooks/useChatItems";
import {
  MENU_ITEM_RADIO_ROLE,
  PROJECT_SCOPE_OPTIONS,
  PROJECT_SORT_OPTIONS,
} from "./ProjectFilterSheet";
import { AccountMenu, WorkspaceHeaderButton, type AccountMenuProps } from "./AccountMenu";
import { CreateWorkspaceModal } from "./CreateWorkspaceModal";
import { InboxPanel } from "./InboxPanel";
import {
  GetStartedChecklist,
  useGettingStarted,
} from "../../onboarding/GetStartedChecklist";
import { useHasAdminAccess } from "../../../hooks/useHasAdminAccess";
import { useWorkspacePlans } from "../../../hooks/useWorkspacePlans";
import { usePooledWorkspaceCreation } from "../../../hooks/usePooledWorkspaceCreation";
import { workspaceErrorMessage } from "../../../lib/workspace-errors";

// Cap the projects list; pinned + the open project always show, the rest
// collapse behind a "More" toggle.
const MAX_VISIBLE_PROJECTS = 5;

function SectionDisclosureChevron({
  expanded,
  size,
}: {
  expanded: boolean;
  size: number;
}) {
  const Icon = expanded ? ChevronDown : ChevronRight;
  return <Icon size={size} className="text-muted-foreground shrink-0" />;
}

// ─── Main AppSidebar ───────────────────────────────────────

interface AppSidebarProps {
  isOpen?: boolean;
  onClose?: () => void;
  /** Override drawer rendering for responsive or embedded surfaces. */
  isNativeDrawer?: boolean;
}

export const AppSidebar = observer(function AppSidebar({
  isOpen,
  onClose,
  isNativeDrawer: nativeDrawerOverride,
}: AppSidebarProps) {
  const { width } = useWindowDimensions();
  const pathname = usePathname();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const isWide = Platform.OS === "web" && width >= WEB_WIDE_MIN_WIDTH;
  const isNativeDrawer = nativeDrawerOverride ?? !isWide;
  const isDark = useResolvedTheme() === "dark";
  const iconChrome = useNativePhoneIconChrome();
  const drawerDensity = densityFor(isNativeDrawer);
  const sectionChevronSize = isNativeDrawer ? drawerDensity.icon.sm : 12;
  const nativeDrawerCanvas = nativePhoneCanvas(isDark);
  const drawerTopInset = isNativeDrawer
    ? nativeDrawerTopInset(insets.top)
    : insets.top;
  // Sit above the home indicator / rounded corner without the extra min-height
  // padding that used to look like a second empty row.
  const drawerFooterInset = isNativeDrawer
    ? nativeDrawerFooterInset(insets.bottom)
    : insets.bottom;
  const drawerSideInset = isNativeDrawer
    ? nativeDrawerSideInset(insets.left)
    : 0;
  const { features, localMode } = usePlatformConfig();
  // The shell's decoration — plan, usage, mail, invitations — is not what the
  // first screen is waiting for, and on a slow machine every early request
  // queues behind the message list (SHO-705).
  const painted = useFirstPaint();
  const cloudBilling = useCloudBillingSummary(localMode && painted);

  const { user, signOut } = useAuth();
  // Full super admins and users with any assigned admin scope.
  const hasAdminAccess = useHasAdminAccess(user?.id);
  const posthog = usePostHogSafe();
  const projects = useProjectCollection();
  const workspaces = useWorkspaceCollection();
  const actions = useDomainActions();
  const http = useDomainHttp();
  const gettingStarted = useGettingStarted();

  const [pendingInvites, setPendingInvites] = useState<any[]>([]);
  const [processingInvite, setProcessingInvite] = useState<{
    id: string;
    action: "accept" | "decline";
  } | null>(null);
  const [inboxOpen, setInboxOpen] = useState(false);

  useEffect(() => {
    // Chain projects after workspaces so that, on a fresh first load where
    // no active workspace has been persisted yet, we can still scope to
    // the first workspace the user belongs to. `resolveActiveWorkspaceId`
    // also self-heals a persisted id that isn't one of *this* user's
    // workspaces (e.g. left over from a different account on the same
    // browser) instead of feeding it straight to the API and getting
    // "Access denied to this workspace" on every request.
    workspaces
      .loadAll()
      .then(() => {
        const ownIds = (workspaces.all ?? []).map((w: any) => w.id);
        const wsId = resolveActiveWorkspaceId(ownIds, undefined, {
          listLoaded: true,
        });
        const filter = workspaceProjectFilter(wsId);
        if (filter) {
          projects
            .loadAll(filter)
            .catch((e) =>
              console.error("[AppSidebar] Failed to load projects:", e),
            );
        }
      })
      .catch((e) =>
        console.error("[AppSidebar] Failed to load workspaces:", e),
      );
  }, []);

  const loadInvites = useCallback(() => {
    if (!http || !user?.email) return;
    api
      .getReceivedInvitations(http, user.email)
      .then(setPendingInvites)
      .catch((e) =>
        console.error("[AppSidebar] Failed to load invitations:", e),
      );
  }, [http, user?.email]);

  const acceptInvite = useCallback(
    async (invite: any) => {
      setProcessingInvite({ id: invite.id, action: "accept" });
      try {
        await actions.acceptInvitation(invite.id, user?.id || "", {
          workspaceId: invite.workspaceId,
          role: invite.role,
          projectId: invite.projectId,
        });
        setPendingInvites((prev) =>
          prev.filter((item: any) => item.id !== invite.id),
        );
      } catch {}
      loadInvites();
      invitationEvents.emit();
      workspaces
        .loadAll()
        .catch((e) =>
          console.error("[AppSidebar] Failed to reload workspaces:", e),
        );
      setProcessingInvite(null);
    },
    [actions, loadInvites, user?.id, workspaces],
  );

  const declineInvite = useCallback(
    async (invite: any) => {
      setProcessingInvite({ id: invite.id, action: "decline" });
      try {
        await actions.declineInvitation(invite.id);
        setPendingInvites((prev) =>
          prev.filter((item: any) => item.id !== invite.id),
        );
      } catch {}
      loadInvites();
      invitationEvents.emit();
      setProcessingInvite(null);
    },
    [actions, loadInvites],
  );

  useEffect(() => {
    // Invitations are sidebar decoration: ask once the first screen is up.
    if (!painted) return;
    loadInvites();
  }, [loadInvites, painted]);

  useEffect(() => invitationEvents.subscribe(loadInvites), [loadInvites]);

  // Detect return from Stripe checkout: verify payment, provision subscription, reload
  useEffect(() => {
    if (Platform.OS !== "web" || typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    const checkout = params.get("checkout");
    const wsId = params.get("workspace");
    const sessionId = params.get("session_id");
    if (
      (checkout === "workspace_created" || checkout === "success") &&
      wsId &&
      sessionId
    ) {
      const provision = async () => {
        try {
          const result = await api.verifyCheckout(http, sessionId);
          // A $0 trial reports StartTrial, a paid checkout reports Purchase —
          // one revenue event per sale, never both (SHO-635).
          if (result.trialing || result.amountPaid === 0) {
            trackTrialStart({ planId: result.planId, currency: result.currency, sessionId });
          } else {
            trackPurchase({
              planId: result.planId,
              billingInterval: result.billingInterval,
              seats: result.seats,
              value: result.amountPaid,
              currency: result.currency,
              workspaceId: wsId,
              sessionId,
              offer: result.offer,
            });
          }
        } catch {
          /* webhook will handle it */
        }
        window.location.href = `/?workspace=${wsId}`;
      };
      provision();
    }
    // `?workspace=` itself is the shell's (`hooks/useWorkspaceParamAdoption`),
    // which a phone has too; adopting it here as well would switch twice.
  }, []);

  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string | null>(
    () => getActiveWorkspaceId(),
  );

  useEffect(() => {
    return subscribeActiveWorkspaceId(() => {
      const id = getActiveWorkspaceId();
      if (id) setSelectedWorkspaceId(id);
    });
  }, []);

  let currentWorkspace: any;
  try {
    const ownWorkspaces = workspaces?.all ?? [];
    currentWorkspace = selectedWorkspaceId
      ? ownWorkspaces.find((w: any) => w.id === selectedWorkspaceId)
      : undefined;
    // `selectedWorkspaceId` may be a stale id (a different account's
    // workspace persisted on this browser, or an unverified `?workspace=`
    // link) that never matches this user's own list. Once the user's own
    // workspaces have actually loaded, fall back to the first one rather
    // than leaving `currentWorkspace` permanently undefined — otherwise
    // every workspace-scoped fetch below keeps targeting the invalid id.
    if (
      !currentWorkspace &&
      ownWorkspaces.length > 0 &&
      !workspaces?.isLoading
    ) {
      currentWorkspace = ownWorkspaces[0];
    }
  } catch {
    currentWorkspace = undefined;
  }

  const activeWorkspaceId = currentWorkspace?.id ?? selectedWorkspaceId;
  const experience = useWorkspaceExperience();
  // The drawer had no way into Later: saving a message on a phone left it
  // unreachable until the saved list was found from the wide sidebar.
  const savedCount = useSavedCount(experience.kind === "team" ? activeWorkspaceId : null);

  // Inviting people (SHO-454): one dialog, opened from the rail, the drawer and
  // the workspace menu. `canInvite` is the server's answer for this caller.
  const inviteDialog = useInviteDialog();
  const { canInvite } = usePermissions({ workspaceId: activeWorkspaceId });
  const showInvite = canInvite && experience.kind === "team";
  const [onlyOneHere, setOnlyOneHere] = useState(false);
  useEffect(() => {
    if (!showInvite || !activeWorkspaceId || !http) {
      setOnlyOneHere(false);
      return;
    }
    let cancelled = false;
    api
      .getWorkspaceMembers(http, activeWorkspaceId)
      .then((items) => {
        if (cancelled) return;
        const humans = new Set(
          items.map((m) => m.user?.id).filter((id): id is string => !!id),
        );
        setOnlyOneHere(humans.size <= 1);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [showInvite, activeWorkspaceId, http]);

  const billingData = useBillingData(
    features.billing && painted ? currentWorkspace?.id : undefined,
  );

  // Device-local projects-list prefs (pins + filter) seeded from storage.
  const [pinnedProjectIds, setPinnedProjectIdsState] = useState<Set<string>>(
    () => new Set(getPinnedProjectIds()),
  );
  const [projectFilter, setProjectFilterState] = useState(() =>
    getProjectFilter(),
  );
  // Native phone has no filter/sort control; always show recent + all.
  const listFilter = effectiveSidebarProjectFilter(projectFilter);
  const [pinnedExpanded, setPinnedExpanded] = useState(true);
  const [projectsExpanded, setProjectsExpanded] = useState(true);
  const [showAllProjects, setShowAllProjects] = useState(false);
  const [filterMenuOpen, setFilterMenuOpen] = useState(false);
  const [mobileExpandedProjectId, setMobileExpandedProjectId] = useState<string | null>(null);
  const [mobileProjectPanelId, setMobileProjectPanelId] = useState<string | null>(null);
  const mobileProjectTransition = useRef(new Animated.Value(0)).current;
  const mobileProjectCollapsedRef = useRef(false);
  // A project row tap is an explicit drawer navigation intent. While that
  // focused panel is open, the content route may still point at the previous
  // project; the route-seeding effect must not immediately overwrite the
  // user's selection with that stale route project.
  const mobileProjectSelectionRef = useRef(false);

  const toggleProjectsExpanded = useCallback(() => {
    setProjectsExpanded((expanded) => !expanded);
  }, []);

  const handleToggleProjectPin = useCallback(
    (projectId: string, next: boolean) => {
      setPinnedProjectIdsState((prev) => {
        const updated = new Set(prev);
        if (next) updated.add(projectId);
        else updated.delete(projectId);
        setPinnedProjectIds(Array.from(updated));
        return updated;
      });
    },
    [],
  );

  const updateProjectFilter = useCallback(
    (patch: Partial<{ sort: ProjectSort; scope: ProjectScope }>) => {
      setProjectFilterState((prev) => {
        const next = { ...prev, ...patch };
        setProjectFilter(next);
        return next;
      });
    },
    [],
  );

  let workspaceProjects: any[];
  try {
    const all = projects?.all ?? [];
    const workspaceScoped = activeWorkspaceId
      ? all.filter((p: any) => p.workspaceId === activeWorkspaceId)
      : all;
    const scopeFiltered =
      listFilter.scope === "mine" && user?.id
        ? workspaceScoped.filter((p: any) => p.createdBy === user.id)
        : workspaceScoped;
    const sorted = [...scopeFiltered].sort((a: any, b: any) => {
      if (listFilter.sort === "name") {
        return String(a.name || "").localeCompare(String(b.name || ""));
      }
      const aTime = a.lastMessageAt || a.updatedAt || 0;
      const bTime = b.lastMessageAt || b.updatedAt || 0;
      return bTime - aTime;
    });
    // Float pinned projects to the top. Array.sort is stable, so the chosen
    // sort order is preserved within the pinned / unpinned groups.
    workspaceProjects = sorted.sort((a: any, b: any) => {
      const ap = pinnedProjectIds.has(a.id) ? 1 : 0;
      const bp = pinnedProjectIds.has(b.id) ? 1 : 0;
      return bp - ap;
    });
  } catch {
    workspaceProjects = [];
  }

  // Keep pinned projects in their own section. Only unpinned projects are
  // subject to the "More" cap, so pinning a project never duplicates it in
  // the regular Projects section or hides it behind the cap.
  const pinnedProjects = workspaceProjects.filter((project: any) =>
    pinnedProjectIds.has(project.id),
  );
  const unpinnedProjects = workspaceProjects.filter(
    (project: any) => !pinnedProjectIds.has(project.id),
  );
  const visibleUnpinnedProjects = (() => {
    if (showAllProjects || unpinnedProjects.length <= MAX_VISIBLE_PROJECTS) {
      return unpinnedProjects;
    }
    const head = unpinnedProjects.slice(0, MAX_VISIBLE_PROJECTS);
    const headIds = new Set(head.map((project: any) => project.id));
    const activeProject = unpinnedProjects.find((project: any) =>
      pathname.includes(project.id),
    );
    return activeProject && !headIds.has(activeProject.id)
      ? [...head, activeProject]
      : head;
  })();
  const hiddenProjectCount =
    unpinnedProjects.length - visibleUnpinnedProjects.length;

  const mobileProjectPanel = mobileProjectPanelId
    ? workspaceProjects.find((project: any) => project.id === mobileProjectPanelId)
    : undefined;
  const mobileRouteProjectId = pathname.match(/\/projects\/([^/]+)/)?.[1]
    ? decodeURIComponent(pathname.match(/\/projects\/([^/]+)/)![1])
    : null;
  const mobileRouteProject = mobileRouteProjectId
    ? workspaceProjects.find((project: any) => project.id === mobileRouteProjectId)
    : undefined;

  const openMobileProject = useCallback((projectId: string) => {
    mobileProjectCollapsedRef.current = false;
    mobileProjectSelectionRef.current = true;
    setMobileProjectPanelId(projectId);
    setMobileExpandedProjectId(projectId);
  }, []);

  const closeMobileProject = useCallback(() => {
    mobileProjectCollapsedRef.current = true;
    setMobileExpandedProjectId(null);
  }, []);

  useEffect(() => {
    if (isOpen) return;

    mobileProjectCollapsedRef.current = false;
    setMobileExpandedProjectId(null);

    // A project-chat edge swipe does not go through the sidebar event bus.
    // Prepare that route's panel only while the drawer is closed so it is
    // ready beneath the moving sheet without fighting an explicit collapse.
    if (isNativeDrawer && mobileRouteProjectId) {
      mobileProjectTransition.stopAnimation();
      mobileProjectTransition.setValue(1);
      setMobileProjectPanelId(mobileRouteProjectId);
      return;
    }

    setMobileProjectPanelId(null);
    mobileProjectTransition.setValue(0);
  }, [isNativeDrawer, isOpen, mobileProjectTransition, mobileRouteProjectId]);

  useEffect(() => {
    if (!isNativeDrawer) {
      mobileProjectCollapsedRef.current = false;
      return;
    }

    if (!isOpen) {
      mobileProjectCollapsedRef.current = false;
      mobileProjectSelectionRef.current = false;
      return;
    }

    // The route project is used to seed the focused panel when the shared
    // drawer opens (including an edge-swipe). Do not run this on every state
    // update while the drawer is already open: collapsing the focused panel
    // with its chevron must be allowed to settle back to the normal sidebar.
    if (
      mobileProjectCollapsedRef.current ||
      mobileProjectSelectionRef.current ||
      !mobileRouteProjectId ||
      !mobileRouteProject
    ) return;
    // If the route project was not loaded in the first open frame, allow the
    // effect to seed it once the project data arrives during that same open.
    if (mobileProjectPanelId === mobileRouteProjectId && mobileExpandedProjectId === mobileRouteProjectId) return;
    mobileProjectTransition.stopAnimation();
    mobileProjectTransition.setValue(1);
    setMobileProjectPanelId(mobileRouteProjectId);
    setMobileExpandedProjectId(mobileRouteProjectId);
  }, [isNativeDrawer, isOpen, mobileExpandedProjectId, mobileProjectPanelId, mobileProjectTransition, mobileRouteProject, mobileRouteProjectId]);

  useEffect(() => {
    const unsubscribe = projectSidebarEvents.subscribeOpenProject((projectId) => {
      // This panel is the drawer's first frame when opened from project chat;
      // skip the internal crossfade so the drawer itself owns the motion.
      mobileProjectCollapsedRef.current = false;
      mobileProjectSelectionRef.current = false;
      mobileProjectTransition.stopAnimation();
      mobileProjectTransition.setValue(1);
      setMobileProjectPanelId(projectId);
      setMobileExpandedProjectId(projectId);
    });
    return () => {
      unsubscribe();
    };
  }, [mobileProjectTransition]);

  useEffect(() => {
    const expanded = mobileExpandedProjectId !== null;
    if (expanded) {
      if (!mobileProjectPanelId) return;
      // Focused project panels are prepared before the drawer starts moving.
      // Snap the internal layer to its final state so the drawer animation is
      // the only opening motion; otherwise the base sidebar briefly fades in.
      mobileProjectTransition.stopAnimation();
      mobileProjectTransition.setValue(1);
      return;
    }
    // When the drawer is closed, keep a route-backed project panel prepared
    // underneath it for the next open. Only animate back to the base sidebar
    // when the user explicitly collapses the panel while the drawer is open.
    if (!mobileProjectPanelId || !isOpen) return;
    Animated.timing(mobileProjectTransition, {
      toValue: 0,
      duration: 440,
      easing: Easing.inOut(Easing.cubic),
      useNativeDriver: true,
    }).start(({ finished }) => {
      if (finished && !expanded) setMobileProjectPanelId(null);
    });
  }, [isOpen, mobileExpandedProjectId, mobileProjectPanelId, mobileProjectTransition]);

  // The wide layout hides its panel from `WideSidebar`; the rail never collapses.
  const collapsed = false;
  const [createWorkspaceOpen, setCreateWorkspaceOpen] = useState(false);
  const { open: commandPaletteOpen, setOpen: setCommandPaletteOpen } =
    useCommandPalette();
  const { instance: activeRemoteInstance } = useActiveInstance();
  // Paired desktops, for the host badge on the workspaces they run (SHO-285).
  const { hosts: workspaceHosts } = useWorkspaceHosts();
  const workspaceInView = useWorkspaceInView()

  let allWorkspaces: any[];
  try {
    allWorkspaces = workspaces?.all?.slice() ?? [];
  } catch {
    allWorkspaces = [];
  }

  // Whether the user already has a `kind: 'personal'` workspace. `false`
  // surfaces the free "Create personal space" CTA — see
  // `WorkspaceMenuSectionProps.hasPersonalWorkspace` for why this can't
  // just be `allWorkspaces.length === 0` (a user's original signup
  // workspace may have been mis-backfilled to `kind: 'team'`).
  // An empty list is "not loaded yet", not "no personal workspace". Omit
  // the flag so the create-personal CTA stays hidden until we know.
  const hasPersonalWorkspace =
    allWorkspaces.length === 0
      ? undefined
      : allWorkspaces.some((w: any) => w.kind === "personal");

  // Whether the user already has a `kind: 'team'` workspace. `false` means
  // "Create new workspace" is still free — every account gets one free
  // workspace of each kind (one `personal`, one `team`; see
  // `workspaceHooks.beforeCreate`). Once both exist, further workspaces
  // require the paid checkout flow, unless the user can pool a child under a
  // Business/Enterprise workspace (`usePooledWorkspaceCreation`). This mirrors `hasPersonalWorkspace`
  // above, so it's membership- rather than ownership-based; a user merely
  // invited into someone else's team workspace may be routed to checkout
  // even though the server would still grant them a free one.
  const hasTeamWorkspace = allWorkspaces.some((w: any) => w.kind === "team");

  const allPlans = useWorkspacePlans(
    allWorkspaces.map((w: any) => w.id),
    !!features.billing && painted,
    billingData.subscription?.planId,
  );

  const workspacePlan = currentWorkspace?.id
    ? (allPlans[currentWorkspace.id] ?? null)
    : null;
  const {
    parent: pooledWorkspaceParent,
    createPooledWorkspace,
  } = usePooledWorkspaceCreation({
    workspaces: allWorkspaces,
    currentWorkspaceId: currentWorkspace?.id,
    enabled: !!features.billing && painted,
    onCreated: setSelectedWorkspaceId,
  });
  const isPaidPlan =
    billingData.hasActiveSubscription ||
    (workspacePlan?.planId !== "free" && workspacePlan?.status === "active");
  const showLocalUpgrade =
    localMode &&
    cloudBilling.summary?.signedIn === true &&
    cloudBilling.summary.plan?.planId === "free";

  // The upsell tile sells what this visitor can actually buy (SHO-727). Where
  // the card trial is the wrong checkout (India), the server's intro offer
  // replaces it: same tile, its price, and a link straight into that checkout.
  const upgradeCta = trialCta({
    introOffer: billingData.introOffer,
    trialEligible: billingData.trialEligible,
    hasStripeSubscription: isPaidPlan,
    platform: Platform.OS,
  });
  const introUpgrade = !showLocalUpgrade && upgradeCta.kind === "intro" ? upgradeCta : null;

  useEffect(() => {
    if (!isOpen) setFilterMenuOpen(false);
  }, [isOpen]);

  const closeNativeDrawer = useCallback(() => {
    setMobileExpandedProjectId(null);
    onClose?.();
  }, [onClose]);

  useEffect(() => {
    if (!isNativeDrawer || !isOpen) return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      closeNativeDrawer();
      return true;
    });
    return () => sub.remove();
  }, [closeNativeDrawer, isNativeDrawer, isOpen]);

  const toggleCollapse = useCallback(() => {
    if (isNativeDrawer) closeNativeDrawer();
  }, [closeNativeDrawer, isNativeDrawer]);

  /**
   * Every workspace the switcher lists, whoever hosts it (SHO-108, SHO-285):
   * the cloud's rows in the server's order, hosted ones badged. Built
   * once here so the rail tile, the panel header, the account popover and the
   * phone sheet all read the same list and agree on which row is checked.
   */
  const workspaceEntries = useMemo(
    () => buildWorkspaceEntries({ workspaces: allWorkspaces, hosts: workspaceHosts }),
    [allWorkspaces, workspaceHosts],
  );
  const activeWorkspaceKey = currentWorkspaceKey({
    entries: workspaceEntries,
    currentWorkspaceId: currentWorkspace?.id,
  });

  /** Joining a workspace from a pending invitation. */
  const handleSwitchWorkspace = useCallback(
    (workspaceId: string) => {
      trackEvent(posthog, EVENTS.WORKSPACE_SWITCHED);
      setSelectedWorkspaceId(workspaceId);
      scheduleWorkspaceSwitch(workspaceId, projects, reloadAfterWorkspaceSwitch);
    },
    [projects, posthog],
  );

  /** One switch path for every row, hosted or not (SHO-285). */
  const handleSelectWorkspaceEntry = useCallback(
    (entry: WorkspaceEntry) => {
      if (entry.id === currentWorkspace?.id) {
        reloadAfterWorkspaceSwitch();
        return;
      }
      handleSwitchWorkspace(entry.id);
    },
    [currentWorkspace?.id, handleSwitchWorkspace],
  );

  const handleCreateWorkspace = useCallback(() => {
    // Local mode has no billing and no plan limit: every "Create new
    // workspace" entry opens the name modal directly. `hasTeamWorkspace` is
    // always true locally (bootstrap seeds one), so falling through to the
    // cloud branch sent desktop users to `/(app)/new-workspace`, the paid
    // checkout page whose `/api/billing/workspace-checkout` 404s locally.
    if (pooledWorkspaceParent || localMode || !hasTeamWorkspace) {
      setCreateWorkspaceOpen(true);
      if (!isWide) closeNativeDrawer();
    } else {
      router.push("/(app)/new-workspace" as any);
      if (!isWide) closeNativeDrawer();
    }
  }, [
    closeNativeDrawer,
    hasTeamWorkspace,
    isWide,
    localMode,
    pooledWorkspaceParent,
    router,
  ]);

  const handleCreateWorkspaceSubmit = useCallback(
    async (name: string) => {
      if (pooledWorkspaceParent) return createPooledWorkspace(name);
      if (!user?.id) return false;
      try {
        const newWorkspace = await actions.createWorkspace(
          name,
          undefined,
          user.id,
        );
        if (newWorkspace?.id) {
          trackEvent(posthog, EVENTS.WORKSPACE_CREATED);
          setSelectedWorkspaceId(newWorkspace.id);
          setActiveWorkspaceId(newWorkspace.id);
          await workspaces.loadAll();
          // Activating a new workspace goes through the same path as switching
          // to an existing one: the shell has to rebind to that workspace's
          // data *and* its runtime (`ws:<id>`), not just highlight a new row.
          scheduleWorkspaceSwitch(
            newWorkspace.id,
            projects,
            reloadAfterWorkspaceSwitch,
          );
        }
      } catch (e) {
        console.warn("Failed to create workspace:", e);
        // Keep the modal open with the server's reason (`invalid_name`, …).
        return workspaceErrorMessage(e);
      }
    },
    [
      actions,
      createPooledWorkspace,
      pooledWorkspaceParent,
      projects,
      posthog,
      user?.id,
      workspaces,
    ],
  );

  const handleCreatePersonalWorkspace = useCallback(async () => {
    try {
      const newWorkspace = await api.createPersonalWorkspace(http);
      if (newWorkspace?.id) {
        trackEvent(posthog, EVENTS.WORKSPACE_CREATED);
        setSelectedWorkspaceId(newWorkspace.id);
        setActiveWorkspaceId(newWorkspace.id);
        await workspaces.loadAll();
        projects.clear();
        await projects.loadAll({ workspaceId: newWorkspace.id });
        // Land the user in their new space rather than leaving them on
        // whatever screen (settings, a project, another workspace's
        // billing page, ...) they triggered this from — home reactively
        // renders the personal-workspace "companion" experience once
        // `currentWorkspace.kind === 'personal'`.
        router.push("/(app)" as any);
        if (!isWide) closeNativeDrawer();
      }
    } catch (e) {
      console.warn("Failed to create personal workspace:", e);
    }
  }, [http, workspaces, projects, posthog, router, isWide, closeNativeDrawer]);

  const handleSignOut = useCallback(async () => {
    trackEvent(posthog, EVENTS.SIGN_OUT);
    try {
      await signOut();
    } catch {}
  }, [signOut, posthog]);

  const onNavPress = useCallback(() => {
    if (!isWide) closeNativeDrawer();
  }, [closeNativeDrawer, isWide]);

  const openInvite = useCallback(() => {
    inviteDialog.openInviteDialog(activeWorkspaceId);
    onNavPress();
  }, [inviteDialog, activeWorkspaceId, onNavPress]);

  const handleNewChat = useCallback(async () => {
    if (!user?.id || !activeWorkspaceId) return;

    try {
      const project = await actions.createProject(
        'Untitled',
        activeWorkspaceId,
        undefined,
        user.id,
      );
      if (!project?.id) return;

      router.push({
        pathname: '/(app)/projects/[id]',
        params: {
          id: project.id,
          newChat: '1',
          newChatNonce: String(Date.now()),
        },
      } as any);
      onNavPress();
    } catch (err) {
      console.error('[AppSidebar] Failed to create new chat project:', err);
    }
  }, [actions, activeWorkspaceId, onNavPress, router, user?.id]);

  const prevPathnameRef = useRef(pathname);
  useEffect(() => {
    if (prevPathnameRef.current === pathname) return;
    prevPathnameRef.current = pathname;
    if (isOpen && isNativeDrawer) closeNativeDrawer();
  }, [closeNativeDrawer, isNativeDrawer, isOpen, pathname]);

  const handleSearchPress = useCallback(() => {
    if (isNativeDrawer) {
      router.push("/(app)/search" as any);
      onNavPress();
      return;
    }
    setCommandPaletteOpen(true);
  }, [isNativeDrawer, onNavPress, router, setCommandPaletteOpen]);

  // Reload the project list whenever the Projects rail tab is clicked, so
  // projects created elsewhere (other clients, agents) show up.
  const handleSelectTab = useCallback(
    (selected: SidebarTabId) => {
      if (selected !== "projects" || !activeWorkspaceId) return;
      projects
        .loadAll({ workspaceId: activeWorkspaceId })
        .catch((e: unknown) =>
          console.error("[AppSidebar] Failed to refresh projects:", e),
        );
    },
    [projects, activeWorkspaceId],
  );

  const isHomePage =
    pathname === "/" || pathname === "/(app)" || pathname === "/(app)/index";
  // `/(app)/home` is the pre-landing home (phone feed / wide builder); `/`
  // itself is the workspace agent chat.
  const isExplicitHome =
    pathname === "/home" || pathname === "/(app)/home";
  const isMeetingsPage =
    pathname.startsWith("/meetings") || pathname.startsWith("/(app)/meetings");
  const isMarketplacePage =
    pathname.startsWith("/marketplace") ||
    pathname.startsWith("/(app)/marketplace");
  const primaryNavItems: Record<
    PrimaryNavId,
    {
      label: string;
      icon: typeof MessageCircle;
      href: string;
      active: boolean;
    }
  > = {
    chat: {
      label: "Chat",
      icon: MessageCircle,
      href: "/(app)",
      active: isHomePage,
    },
    meetings: {
      label: "Meetings",
      icon: Mic,
      href: "/(app)/meetings",
      active: isMeetingsPage,
    },
    tasks: {
      label: "Tasks",
      icon: ListTodo,
      href: "/(app)/tasks",
      active: pathname.includes("/tasks"),
    },
    activity: {
      label: "Activity",
      icon: Activity,
      href: "/(app)/activity",
      active: pathname.includes("/activity"),
    },
    canvases: {
      label: "Canvases",
      icon: LayoutGrid,
      href: "/(app)/canvases",
      active: pathname.includes("/canvases"),
    },
    goals: {
      label: "Goals",
      icon: Target,
      href: "/(app)/goals",
      active: pathname.includes("/goals"),
    },
  };

  // The project tree is shared by the narrow drawer and the wide Projects tab.
  const pinnedBlock = !collapsed && pinnedProjects.length > 0 && (
            <View className="mb-2">
              <Pressable
                onPress={() => setPinnedExpanded((expanded) => !expanded)}
                accessibilityLabel={
                  pinnedExpanded
                    ? "Collapse pinned projects"
                    : "Expand pinned projects"
                }
                aria-expanded={pinnedExpanded}
                className={cn(
                  "flex-row items-center rounded-lg px-1",
                  isNativeDrawer
                    ? `${drawerDensity.rowMin} gap-2.5 py-2 active:bg-accent/50`
                    : "mt-3 gap-1.5 py-1 hover:bg-sidebar-accent/60 active:bg-sidebar-accent/60",
                )}
              >
                <Text
                  className={cn(
                    "flex-1 text-muted-foreground",
                    isNativeDrawer
                      ? `font-semibold uppercase tracking-wider ${drawerDensity.text.label}`
                      : "text-[13px] font-medium text-sidebar-muted-foreground",
                  )}
                >
                  Pinned
                </Text>
                <SectionDisclosureChevron
                  expanded={pinnedExpanded}
                  size={sectionChevronSize}
                />
              </Pressable>
              {pinnedExpanded &&
                pinnedProjects.map((project: any) => (
                  <ProjectTreeItem
                    key={project.id}
                    project={project}
                    collapsed={collapsed}
                    onNavPress={onNavPress}
                    isPinned
                    onTogglePin={handleToggleProjectPin}
                    mobileProjectFirstTapShowsChats={isNativeDrawer}
                    onMobileProjectExpand={
                      isNativeDrawer ? openMobileProject : undefined
                    }
                  />
                ))}
            </View>
          );
  const listBlock = (
    <>
          {!collapsed &&
            (unpinnedProjects.length > 0 || pinnedProjects.length === 0) && (
              <View
                className={cn(
                  "flex-row items-center gap-1 px-1",
                  isNativeDrawer ? "pb-2" : "pb-1",
                )}
              >
                <Pressable
                  onPress={toggleProjectsExpanded}
                  accessibilityLabel={
                    projectsExpanded ? "Collapse projects" : "Expand projects"
                  }
                  aria-expanded={projectsExpanded}
                  className={cn(
                    "min-w-0 flex-1 flex-row items-center rounded-lg",
                    isNativeDrawer
                      ? `${drawerDensity.rowMin} py-2 active:bg-accent/50`
                      : "mt-3 py-1 hover:bg-sidebar-accent/60 active:bg-sidebar-accent/60",
                  )}
                >
                  <Text
                    className={cn(
                      "flex-1 text-muted-foreground",
                      isNativeDrawer
                        ? `font-semibold uppercase tracking-wider ${drawerDensity.text.label}`
                        : "text-[13px] font-medium text-sidebar-muted-foreground",
                    )}
                  >
                    Projects
                  </Text>
                </Pressable>
              {Platform.OS === "web" ? (
                <Popover
                  placement="bottom right"
                  size="sm"
                  isOpen={filterMenuOpen}
                  onOpen={() => setFilterMenuOpen(true)}
                  onClose={() => setFilterMenuOpen(false)}
                  trigger={(triggerProps) => (
                    <Pressable
                      {...triggerProps}
                      role="button"
                      accessibilityLabel="Filter and sort projects"
                      aria-expanded={filterMenuOpen}
                      className="h-6 w-6 items-center justify-center rounded-md active:bg-muted"
                    >
                      <SlidersHorizontal
                        size={13}
                        className="text-muted-foreground"
                      />
                    </Pressable>
                  )}
                >
                  <PopoverBackdrop />
                  <PopoverContent className="w-[200px] p-0">
                    <PopoverBody>
                      <View className="py-1">
                        <Text
                          className={cn(
                            "px-3 pt-2 pb-1",
                            drawerDensity.text.caption,
                            "font-semibold uppercase tracking-wider text-muted-foreground",
                          )}
                        >
                          Sort by
                        </Text>
                        {PROJECT_SORT_OPTIONS.map((opt) => (
                          <Pressable
                            key={opt.value}
                            onPress={() =>
                              updateProjectFilter({ sort: opt.value })
                            }
                            role={MENU_ITEM_RADIO_ROLE}
                            aria-checked={projectFilter.sort === opt.value}
                            className="flex-row items-center gap-2 px-3 py-2 active:bg-muted"
                          >
                            <Text
                              className={cn(
                                "text-sm flex-1",
                                projectFilter.sort === opt.value
                                  ? "text-foreground"
                                  : "text-muted-foreground",
                              )}
                            >
                              {opt.label}
                            </Text>
                            {projectFilter.sort === opt.value && (
                              <Check size={14} className="text-primary" />
                            )}
                          </Pressable>
                        ))}
                        <View className="h-px bg-border my-1" />
                        <Text
                          className={cn(
                            "px-3 pt-1 pb-1",
                            drawerDensity.text.caption,
                            "font-semibold uppercase tracking-wider text-muted-foreground",
                          )}
                        >
                          Show
                        </Text>
                        {PROJECT_SCOPE_OPTIONS.map((opt) => (
                          <Pressable
                            key={opt.value}
                            onPress={() =>
                              updateProjectFilter({ scope: opt.value })
                            }
                            role={MENU_ITEM_RADIO_ROLE}
                            aria-checked={projectFilter.scope === opt.value}
                            className="flex-row items-center gap-2 px-3 py-2 active:bg-muted"
                          >
                            <Text
                              className={cn(
                                "text-sm flex-1",
                                projectFilter.scope === opt.value
                                  ? "text-foreground"
                                  : "text-muted-foreground",
                              )}
                            >
                              {opt.label}
                            </Text>
                            {projectFilter.scope === opt.value && (
                              <Check size={14} className="text-primary" />
                            )}
                          </Pressable>
                        ))}
                      </View>
                    </PopoverBody>
                  </PopoverContent>
                </Popover>
              ) : null}
                <Pressable
                  onPress={toggleProjectsExpanded}
                  accessible={false}
                  hitSlop={8}
                  className={cn(
                    "shrink-0 items-center justify-center rounded-md active:bg-accent/50",
                    isNativeDrawer ? "h-8 w-8" : "p-1",
                  )}
                >
                  <SectionDisclosureChevron
                    expanded={projectsExpanded}
                    size={sectionChevronSize}
                  />
                </Pressable>
              </View>
            )}
          {projectsExpanded &&
            (workspaceProjects.length === 0 ? (
              !collapsed && (
                <View className="px-2 py-2">
                  <Text
                    className={cn(
                      "text-muted-foreground",
                      isNativeDrawer ? drawerDensity.text.body : "text-xs",
                    )}
                  >
                  {listFilter.scope === "mine"
                    ? "No projects you created"
                    : "No projects yet"}
                  </Text>
                </View>
              )
            ) : (
              <>
                {visibleUnpinnedProjects.map((project: any) => (
                  <ProjectTreeItem
                    key={project.id}
                    project={project}
                    collapsed={collapsed}
                    onNavPress={onNavPress}
                    isPinned={pinnedProjectIds.has(project.id)}
                    onTogglePin={handleToggleProjectPin}
                    mobileProjectFirstTapShowsChats={isNativeDrawer}
                    onMobileProjectExpand={
                      isNativeDrawer ? openMobileProject : undefined
                    }
                  />
                ))}
                {!collapsed &&
                  unpinnedProjects.length > MAX_VISIBLE_PROJECTS &&
                  (hiddenProjectCount > 0 || showAllProjects) && (
                    <Pressable
                      onPress={() => setShowAllProjects((v) => !v)}
                      accessibilityLabel={
                        showAllProjects
                          ? "Show fewer projects"
                          : "Show all projects"
                      }
                      className={cn(
                        "flex-row items-center rounded-md active:bg-accent/50",
                        isNativeDrawer ? "py-1.5" : "py-1",
                      )}
                      // No leading chevron/folder glyph here (unlike each
                      // project row) — indent to line up with those rows'
                      // *text*, not their icon column, instead of adding an
                      // icon of its own just to fill the slot.
                      style={{
                        paddingLeft: isNativeDrawer
                          ? drawerDensity.icon.md + 10
                          : 28,
                        paddingRight: 8,
                      }}
                    >
                      <Text
                        className={cn(
                          "flex-1",
                          isNativeDrawer
                            ? `text-muted-foreground ${drawerDensity.text.body}`
                            : "text-xs text-sidebar-muted-foreground",
                        )}
                      >
                        {showAllProjects
                          ? "Show less"
                          : `${hiddenProjectCount} more`}
                      </Text>
                    </Pressable>
                  )}
              </>
            ))}
    </>
  );
  const projectsBlock = (
    <View className={cn("px-2", isNativeDrawer ? "mt-5" : "mt-4")}>
      {pinnedBlock}
      {listBlock}
    </View>
  );

  /** Body for a wide team tab (Activity renders outside the scroll view). */
  const renderTeamTab = (tab: SidebarTabId) => {
    switch (tab) {
      case "channels":
        return <ChannelsPanel onNavPress={onNavPress} />;
      case "dms":
        return <DmsPanel />;
      case "agents":
        return <AgentsPanel onNavPress={onNavPress} />;
      case "projects":
        return experience.showProjectsTree ? projectsBlock : null;
      case "more":
        return <MorePanel onNavPress={onNavPress} />;
      case "home":
      default:
        return <HomePanel onNavPress={onNavPress} />;
    }
  };

  /** The workspace menu (switch workspace, account, billing, sign out). */
  const renderAccountMenu = (extra: Partial<AccountMenuProps> = {}) => (
  <AccountMenu
    user={user}
    onSignOut={handleSignOut}
    onNavigate={(href) => {
      router.push(href as any);
      onNavPress();
    }}
    isSuperAdmin={hasAdminAccess}
    isWide={isWide}
    collapsed={collapsed}
    entries={workspaceEntries}
    currentKey={activeWorkspaceKey}
    onSelectEntry={handleSelectWorkspaceEntry}
    currentWorkspace={currentWorkspace}
    identityWorkspace={workspaceInView ?? currentWorkspace}
    billingData={billingData}
    workspacePlan={workspacePlan}
    allPlans={allPlans}
    showBilling={features.billing}
    onSwitchWorkspace={handleSwitchWorkspace}
    onCreateWorkspace={handleCreateWorkspace}
    hasPersonalWorkspace={hasPersonalWorkspace}
    onCreatePersonalWorkspace={handleCreatePersonalWorkspace}
    localMode={localMode}
    {...extra}
  />
  );

  /**
   * The sidebar for one tab. `tab` is null in the narrow drawer, which keeps a
   * single scrolling list; the wide layout passes the selected rail tab.
   */
  const renderSidebar = (tab: SidebarTabId | null, onHidePanel?: () => void) => (
    <View
      role="navigation"
      accessibilityLabel="App sidebar"
      className={cn(
        "flex-1",
        // The wide layout's frame (width, border, surface) belongs to `WideSidebar`.
        tab === null && !isNativeDrawer ? "bg-card border-r border-border" : undefined,
        tab === null && (isNativeDrawer ? "w-full" : "w-64"),
      )}
      style={
        isNativeDrawer
          ? {
              paddingLeft: drawerSideInset,
              paddingRight: 4,
              backgroundColor: nativeDrawerCanvas,
            }
          : undefined
      }
    >
      {isNativeDrawer && <View style={{ height: drawerTopInset }} />}
      {/* ── Panel header (wide): the tab's name, search, hide panel ── */}
      {tab !== null && (
        <View className="h-14 flex-row items-center justify-between px-3">
          <WorkspaceHeaderButton
            user={user}
            onSignOut={handleSignOut}
            onNavigate={(href) => {
              router.push(href as any);
              onNavPress();
            }}
            isSuperAdmin={hasAdminAccess}
            isWide={isWide}
            entries={workspaceEntries}
            currentKey={activeWorkspaceKey}
            onSelectEntry={handleSelectWorkspaceEntry}
            currentWorkspace={currentWorkspace}
            identityWorkspace={workspaceInView ?? currentWorkspace}
            billingData={billingData}
            workspacePlan={workspacePlan}
            allPlans={allPlans}
            showBilling={features.billing}
            onSwitchWorkspace={handleSwitchWorkspace}
            onCreateWorkspace={handleCreateWorkspace}
            hasPersonalWorkspace={hasPersonalWorkspace}
            onCreatePersonalWorkspace={handleCreatePersonalWorkspace}
            localMode={localMode}
          />
          <View className="flex-row items-center gap-1">
            {tab === "projects" && (
              <Pressable
                onPress={() => router.push("/(app)/new-project" as any)}
                accessibilityLabel="New project"
                className="h-8 w-8 items-center justify-center rounded-md active:bg-muted"
              >
                <Plus size={16} className="text-muted-foreground" />
              </Pressable>
            )}
            <Pressable onPress={handleSearchPress} accessibilityLabel="Search" className="h-8 w-8 items-center justify-center rounded-md active:bg-muted">
              <Search size={16} className="text-muted-foreground" />
            </Pressable>
            <Pressable onPress={onHidePanel} accessibilityLabel="Hide panel" className="h-8 w-8 items-center justify-center rounded-md active:bg-muted">
              <PanelLeftClose size={16} className="text-muted-foreground" />
            </Pressable>
          </View>
        </View>
      )}
      {/* ── Logo Row ── */}
      {tab === null && (
      <View
        className={cn(
          "flex-row items-center",
          !isNativeDrawer && "border-b border-border",
          isNativeDrawer ? "h-16" : "h-12",
          collapsed ? "justify-center px-2" : "justify-between px-3",
        )}
      >
        {!collapsed && (
          <>
            <Pressable
              onPress={() => {
                router.push("/(app)" as any);
                onNavPress();
              }}
              role="link"
              accessibilityLabel="Shogo Home"
              className="flex-row items-center"
            >
              <ShogoWordmark
                className={
                  isNativeDrawer ? "h-8 w-[136px]" : "h-[22px] w-[94px]"
                }
              />
            </Pressable>
            {isNativeDrawer ? (
              <Pressable
                onPress={handleSearchPress}
                accessibilityLabel="Search"
                className={cn(
                  "rounded-md active:bg-muted",
                  drawerDensity.hit,
                )}
              >
                <Search
                  size={drawerDensity.icon.lg}
                  color={iconChrome.color}
                  strokeWidth={iconChrome.strokeWidth}
                />
              </Pressable>
            ) : (
              <Pressable
                onPress={toggleCollapse}
                className="h-8 w-8 items-center justify-center rounded-md active:bg-muted"
              >
                <PanelLeftClose size={12} className="text-muted-foreground" />
              </Pressable>
            )}
          </>
        )}
        {collapsed && (
          <Pressable
            onPress={toggleCollapse}
            accessibilityLabel="Expand sidebar"
          >
            <ShogoWordmark compact className="h-7 w-7" />
          </Pressable>
        )}
      </View>

      )}

      {/* ── Remote instance indicator ── */}
      {activeRemoteInstance && !collapsed && (
        <View className="px-3 py-1.5 bg-primary/10 border-b border-primary/20">
          <View className="flex-row items-center gap-2">
            <Laptop size={isNativeDrawer ? drawerDensity.icon.xs : 12} className="text-primary" />
            <Text
              className={cn(
                drawerDensity.text.caption,
                "text-primary font-medium flex-1",
              )}
              numberOfLines={1}
            >
              {`Controlling: ${activeRemoteInstance.name}`}
            </Text>
          </View>
        </View>
      )}

      {/* ── Main Navigation (scrollable) ── */}
      {tab === "activity" && experience.kind === "team" ? (
        // The feed owns its scrolling and filters.
        <View className="flex-1">
          <ActivityFeed compact />
        </View>
      ) : (
      <SidebarScrollView
        className={cn("flex-1", isNativeDrawer ? "pt-3" : "pt-2")}
        showsVerticalScrollIndicator={false}
      >
        {!experience.resolved ? (
          <WorkspaceChromeSkeletonRows count={6} testID="sidebar-chrome-skeleton" />
        ) : tab !== null && (experience.kind === "team" || tab === "more" || tab === "home") ? (
          renderTeamTab(tab)
        ) : (
        <>
        {/* Primary nav mirrors the mobile bottom bar. */}
        <View className="px-2">
          {experience.primaryNav.map((id) => {
            const item = primaryNavItems[id];
            return (
              <NavItem
                key={id}
                icon={item.icon}
                label={item.label}
                href={item.href}
                active={item.active}
                collapsed={collapsed}
                onNavPress={onNavPress}
              />
            );
          })}
        </View>

        {/* Secondary navigation and utilities. */}
        <View
          className={cn(
            "mx-2 mt-2 border-t border-border/50 pt-2",
            isNativeDrawer && "mt-3 pt-3",
          )}
        >
          {features.marketplace && experience.showMarketplace && (
            <NavItem
              icon={Store}
              label="Marketplace"
              href="/(app)/marketplace"
              active={isMarketplacePage}
              collapsed={collapsed}
              onNavPress={onNavPress}
            />
          )}
          {isNativeDrawer && experience.showNewChat && (
            <NavItem
              icon={MessageSquarePlus}
              label="New Chat"
              collapsed={collapsed}
              onPress={handleNewChat}
            />
          )}
          {/* The drawer is the only sidebar a phone gets, so Later has to live
              here too — the wide sidebar's Home panel is not reachable on it. */}
          {experience.kind === "team" && (
            <PanelLink
              icon={Bookmark}
              label="Later"
              count={savedCount}
              countNoun="saved"
              onPress={() => {
                router.push("/(app)/c/later" as any);
                onNavPress?.();
              }}
            />
          )}
          {!isNativeDrawer && (
            <NavItem
              icon={Search}
              label="Search"
              collapsed={collapsed}
              shortcut={formatModKey("k")}
              onPress={handleSearchPress}
            />
          )}
        </View>

        {/* The drawer keeps one scrolling list: channels, DMs, then agents. */}
        {tab === null && experience.kind === "team" && activeWorkspaceId && (
          <>
            <ChannelsPanel onNavPress={onNavPress} />
            <DmsPanel />
            <AgentsPanel onNavPress={onNavPress} />
          </>
        )}

        {/* PROJECTS tree — each project expands to show its chats */}
        {experience.showProjectsTree && projectsBlock}
        </>
        )}
      </SidebarScrollView>
      )}

      {/* ── Bottom Section ── */}
      <View
        className={isNativeDrawer ? undefined : "border-t border-border"}
        style={{ paddingBottom: drawerFooterInset }}
      >
        {gettingStarted.visible && !collapsed && (
          <View className={cn("px-2", isNativeDrawer ? "pt-3" : "pt-2")}>
            <GetStartedChecklist state={gettingStarted} compact />
          </View>
        )}

        {/* Upgrade CTA — sells the plan that is actually on sale (Business) */}
        {((features.billing && !isPaidPlan) || showLocalUpgrade) && !collapsed && (
          <View className={cn("px-2", isNativeDrawer ? "pt-3" : "pt-2")}>
            <Pressable
              testID="sidebar-upgrade-cta"
              onPress={() => {
                router.push(
                  (showLocalUpgrade
                    ? "/(app)/settings?tab=billing"
                    : introUpgrade
                      ? `/(app)/billing?offer=${introUpgrade.offer}&entry=sidebar`
                      : "/(app)/billing") as any,
                );
                onNavPress();
              }}
              className={cn(
                "flex-row items-center rounded-md bg-primary/10",
                isNativeDrawer
                  ? "min-h-[72px] gap-3 px-4 py-3"
                  : "gap-2 px-3 py-2",
              )}
            >
              <View className="flex-1">
                <Text
                  className={cn(
                    "font-medium text-foreground",
                    drawerDensity.text.body,
                  )}
                >
                  {introUpgrade ? introUpgrade.label : UPGRADE_CTA_LABEL}
                </Text>
                <Text
                  className={cn(
                    "text-muted-foreground",
                    drawerDensity.text.label,
                  )}
                >
                  {introUpgrade
                    ? introUpgrade.renewalNote
                    : `${UPGRADE_PLAN_PRICE_LABEL} · teams, SSO, analytics`}
                </Text>
              </View>
              <Plus
                size={isNativeDrawer ? drawerDensity.icon.lg : 16}
                className="text-primary"
              />
            </Pressable>
          </View>
        )}

        {/* Invite people (SHO-454). The wide layout keeps this in the rail. */}
        {tab === null && showInvite && !collapsed && (
          <View className={cn("px-2", isNativeDrawer ? "pt-3" : "pt-2")}>
            <Pressable
              testID="sidebar-invite-people"
              onPress={openInvite}
              accessibilityLabel="Invite people"
              className={cn(
                "flex-row items-center rounded-md",
                isNativeDrawer ? "min-h-[56px] gap-3 px-4 py-3" : "gap-2 px-3 py-2",
                onlyOneHere ? "bg-primary/10" : "active:bg-muted",
              )}
            >
              <UserPlus
                size={isNativeDrawer ? drawerDensity.icon.lg : 16}
                className={onlyOneHere ? "text-primary" : "text-muted-foreground"}
              />
              <View className="flex-1">
                <Text
                  className={cn(
                    "font-medium text-foreground",
                    drawerDensity.text.body,
                  )}
                >
                  Invite people
                </Text>
                {onlyOneHere && (
                  <Text className={cn("text-muted-foreground", drawerDensity.text.label)}>
                    You&apos;re the only one here. Invite your team.
                  </Text>
                )}
              </View>
            </Pressable>
          </View>
        )}

        {/* Workspace menu + invites. The wide layout keeps these in the rail. */}
        {tab === null && (
        <View
          className={cn(
            "flex-row items-center border-t border-border",
            isNativeDrawer ? "min-h-16 gap-2.5 px-3 pt-2 pb-1" : "gap-2 p-2",
            collapsed ? "justify-center" : "px-3",
          )}
        >
          <View className={cn("min-w-0", !collapsed && "flex-1")}>
            {renderAccountMenu()}
          </View>

          {!collapsed && (
            <Pressable
              onPress={() => setInboxOpen(true)}
              className={cn(
                "relative shrink-0 rounded-md active:bg-muted",
                isNativeDrawer ? drawerDensity.hit : "p-1.5",
              )}
            >
              <Inbox
                size={isNativeDrawer ? drawerDensity.icon.lg : 18}
                color={isNativeDrawer ? iconChrome.color : undefined}
                strokeWidth={
                  isNativeDrawer ? iconChrome.strokeWidth : undefined
                }
                className={isNativeDrawer ? undefined : "text-muted-foreground"}
              />
              {pendingInvites.length > 0 && (
                <View className="absolute -top-0.5 -right-0.5 h-4 w-4 rounded-full bg-destructive items-center justify-center">
                  <Text className="text-[9px] font-bold text-white">
                    {pendingInvites.length}
                  </Text>
                </View>
              )}
            </Pressable>
          )}
        </View>
        )}
      </View>

      <InboxPanel
        visible={inboxOpen}
        isWide={isWide}
        pendingInvites={pendingInvites}
        processingInvite={processingInvite}
        onClose={() => setInboxOpen(false)}
        onAccept={acceptInvite}
        onDecline={declineInvite}
      />

      {/* Modals (true dialogs that are fine as centered overlays) */}
      <CreateWorkspaceModal
        visible={createWorkspaceOpen}
        onClose={() => setCreateWorkspaceOpen(false)}
        onSubmit={handleCreateWorkspaceSubmit}
        parentName={pooledWorkspaceParent?.name}
      />
      <CommandPalette
        visible={commandPaletteOpen}
        onClose={() => setCommandPaletteOpen(false)}
      />
    </View>
  );

  // One provider feeds the rail badges and every panel, so counts stay live
  // while the user moves between tabs.
  const withTeamChat = (children: ReactNode) => (
    <TeamChatSidebarProvider workspaceId={experience.kind === "team" ? activeWorkspaceId : null} onNavPress={onNavPress}>
      {children}
    </TeamChatSidebarProvider>
  );

  if (isWide) {
    return withTeamChat(
      <WideSidebar
        workspaceId={activeWorkspaceId}
        // Until the workspace kind is known the experience falls back to team,
        // so showing its tabs would flash the team shell (and the wrong panel)
        // in a personal workspace. Keep the rail empty until it resolves.
        tabs={experience.resolved ? experience.sidebarTabs : []}
        kind={experience.kind}
        showAdmin={hasAdminAccess}
        switcher={renderAccountMenu({ tile: true, collapsed: true })}
        invites={{ count: pendingInvites.length, onPress: () => setInboxOpen(true) }}
        onInvite={showInvite ? openInvite : undefined}
        inviteHighlight={onlyOneHere}
        // A personal workspace's other tabs are pages the rail already names, so
        // only Home (the chats) and More open a list; search then lives on the rail.
        panelTabs={!experience.resolved ? [] : experience.kind === "personal" ? ["home", "more"] : undefined}
        onSearch={experience.kind === "personal" ? handleSearchPress : undefined}
        onSelectTab={handleSelectTab}
        renderPanel={renderSidebar}
      />,
    );
  }

  const sidebarContent = withTeamChat(renderSidebar(null));

  if (isNativeDrawer) {
    return (
      <View
        style={{ flex: 1, position: "relative", backgroundColor: nativeDrawerCanvas }}
      >
        <Animated.View
          style={{
            flex: 1,
            opacity: mobileProjectTransition.interpolate({
              inputRange: [0, 1],
              outputRange: [1, 0],
            }),
          }}
          pointerEvents={mobileExpandedProjectId ? "none" : "auto"}
        >
          {sidebarContent}
        </Animated.View>
        {mobileProjectPanel && (
          <Animated.View
            style={[
              StyleSheet.absoluteFill,
              {
                backgroundColor: nativeDrawerCanvas,
                opacity: mobileProjectTransition.interpolate({
                  inputRange: [0, 1],
                  outputRange: [0, 1],
                }),
                transform: [
                  {
                    translateX: mobileProjectTransition.interpolate({
                      inputRange: [0, 1],
                      outputRange: [28, 0],
                    }),
                  },
                ],
              },
            ]}
            pointerEvents={mobileExpandedProjectId ? "auto" : "none"}
          >
            <View style={{ height: drawerTopInset }} />
            <View className="h-16 flex-row items-center justify-between px-3">
              <Pressable
                onPress={() => {
                  router.push("/(app)" as any);
                  onNavPress();
                }}
                role="link"
                accessibilityLabel="Shogo Home"
                className="flex-row items-center"
              >
                <ShogoWordmark className="h-8 w-[136px]" />
              </Pressable>
              <Pressable
                onPress={handleSearchPress}
                accessibilityLabel="Search"
                className={cn("rounded-md active:bg-muted", drawerDensity.hit)}
              >
                <Search
                  size={drawerDensity.icon.lg}
                  color={iconChrome.color}
                  strokeWidth={iconChrome.strokeWidth}
                />
              </Pressable>
            </View>
            <View className="px-0 pt-3 pb-2">
              <NavItem
                icon={Home}
                label="Home"
                href="/(app)/home"
                active={isExplicitHome}
                collapsed={false}
                onNavPress={onNavPress}
              />
              {features.marketplace && (
                <NavItem
                  icon={Store}
                  label="Marketplace"
                  href="/(app)/marketplace"
                  active={isMarketplacePage}
                  collapsed={false}
                  onNavPress={onNavPress}
                />
              )}
              <NavItem
                icon={MessageSquarePlus}
                label="New Chat"
                collapsed={false}
                onPress={handleNewChat}
              />
              <Pressable
                onPress={closeMobileProject}
                accessibilityLabel="See all projects"
                accessibilityHint="Return to the full project list"
                className="flex-row items-center gap-3 rounded-md px-3 py-2 active:bg-accent/50"
              >
                <ChevronLeft
                  size={drawerDensity.icon.nav}
                  className="text-muted-foreground shrink-0"
                />
                <Text
                  className={`${drawerDensity.text.body} flex-1 text-foreground`}
                  numberOfLines={1}
                >
                  See All Projects
                </Text>
              </Pressable>
            </View>
            <ProjectTreeItem
              key={mobileProjectPanel.id}
              project={mobileProjectPanel}
              mobileProjectDetail
              onNavPress={onNavPress}
            />
          </Animated.View>
        )}
      </View>
    );
  }

  if (!isOpen) return null;

  return (
    <View
      className="absolute left-0 right-0 z-50 flex-row"
      style={{ top: 0, bottom: 0, paddingTop: insets.top }}
    >
      <Pressable onPress={onClose} className="absolute inset-0 bg-black/50" />
      <View className="w-72 h-full z-10">{sidebarContent}</View>
    </View>
  );
});
