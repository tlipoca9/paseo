import { useEffect, useState } from "react";
import { Redirect } from "expo-router";
import { useAppSettings } from "@/hooks/use-settings";
import { useHostRouteServerId } from "@/navigation/host-route-context";
import {
  resolveHostIndexRoute,
  resolveWorkspaceSelectionStatus,
} from "@/navigation/host-runtime-bootstrap";
import { useInstalledPlugin, usePluginCatalogStatus } from "@/plugins/registry";
import { buildPluginSurfaceRoute } from "@/plugins/routes";
import { StartupSplashScreen } from "@/screens/startup-splash-screen";
import { useHasHydratedWorkspaces, useWorkspaceExists } from "@/stores/session-store-hooks";
import {
  useIsLastWorkspaceSelectionHydrated,
  useLastWorkspaceSelection,
} from "@/stores/navigation-active-workspace-store";

const BOARD_PLUGIN_ID = "paseo-board";
const BOARD_SCREEN_ID = "board";
const BOARD_CATALOG_WAIT_MS = 1800;

export default function HostIndexRoute() {
  const serverId = useHostRouteServerId();
  const { settings, isLoading: isSettingsLoading } = useAppSettings();
  const workspaceSelection = useLastWorkspaceSelection();
  const isWorkspaceSelectionLoaded = useIsLastWorkspaceSelectionHydrated();
  const workspaceSelectionWorkspaceId =
    workspaceSelection?.serverId === serverId ? workspaceSelection.workspaceId : null;
  const hasHydratedWorkspaces = useHasHydratedWorkspaces(serverId);
  const workspaceSelectionExists = useWorkspaceExists(serverId, workspaceSelectionWorkspaceId);

  const wantsBoardHome = settings.startupHome === "board";
  const boardPlugin = useInstalledPlugin(serverId ?? "", BOARD_PLUGIN_ID);
  const catalogStatus = usePluginCatalogStatus(serverId ?? "");
  const [boardWaitTimedOut, setBoardWaitTimedOut] = useState(false);

  const hasBoardScreen = Boolean(
    boardPlugin?.surfaces.some((screen) => screen.id === BOARD_SCREEN_ID),
  );
  const shouldWaitForBoard =
    Boolean(serverId) &&
    wantsBoardHome &&
    !hasBoardScreen &&
    !boardWaitTimedOut &&
    catalogStatus !== "ready" &&
    catalogStatus !== "error";

  useEffect(() => {
    if (!shouldWaitForBoard) return;
    const handle = setTimeout(() => setBoardWaitTimedOut(true), BOARD_CATALOG_WAIT_MS);
    return () => clearTimeout(handle);
  }, [shouldWaitForBoard]);

  if (!serverId || !isWorkspaceSelectionLoaded || isSettingsLoading || shouldWaitForBoard) {
    return <StartupSplashScreen />;
  }

  const homeRoute =
    wantsBoardHome && hasBoardScreen
      ? buildPluginSurfaceRoute(serverId, BOARD_PLUGIN_ID, {
          kind: "surface",
          id: BOARD_SCREEN_ID,
        })
      : null;

  // The loading screen stays up until the target route paints; a redirect alone renders nothing.
  return (
    <>
      <StartupSplashScreen />
      <Redirect
        href={resolveHostIndexRoute({
          serverId,
          workspaceSelection,
          workspaceSelectionStatus: resolveWorkspaceSelectionStatus({
            hasHydratedWorkspaces,
            workspaceExists: workspaceSelectionExists,
          }),
          homeRoute,
        })}
      />
    </>
  );
}
