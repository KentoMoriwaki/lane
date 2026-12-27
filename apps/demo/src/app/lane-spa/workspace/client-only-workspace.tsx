"use client";

import * as React from "react";
import { EMPTY_FILTERS, type TaskFilters } from "@/app/lane-spa/api/endpoints";
import {
  ClientWorkspaceProvider,
  useWorkspace,
} from "./workspace-provider";
import {
  WorkspaceShell,
  type WorkspaceViewController,
} from "./workspace";
import { SignInScreen } from "./sign-in-screen";

export function ClientOnlyWorkspaceApp() {
  const isBrowser = React.useSyncExternalStore(
    subscribeToBrowser,
    getBrowserSnapshot,
    getServerSnapshot,
  );

  if (!isBrowser) {
    return <ClientOnlyWorkspaceFallback />;
  }

  return <BrowserWorkspaceApp />;
}

const subscribeToBrowser = () => () => {};
const getBrowserSnapshot = () => true;
const getServerSnapshot = () => false;

function BrowserWorkspaceApp() {
  return (
    <ClientWorkspaceProvider>
      {/* Below the provider: a read that suspended the provider's first render
          would discard its lane, and load again on every attempt. */}
      <React.Suspense fallback={<ClientOnlyWorkspaceFallback />}>
        <ClientOnlyWorkspace />
      </React.Suspense>
    </ClientWorkspaceProvider>
  );
}

function ClientOnlyWorkspace() {
  const { signedOutUser } = useWorkspace();
  const view = useLocalWorkspaceView();

  if (signedOutUser) {
    return <SignInScreen user={signedOutUser} />;
  }

  return <WorkspaceShell view={view} />;
}

function useLocalWorkspaceView(): WorkspaceViewController {
  const [filters, setFiltersState] = React.useState<TaskFilters>({
    ...EMPTY_FILTERS,
  });
  const [selectedTaskId, setSelectedTaskId] = React.useState<string | null>(
    null,
  );
  const [isPending, startTransition] = React.useTransition();

  const setFilters = React.useCallback((nextFilters: TaskFilters) => {
    startTransition(() => {
      setFiltersState(nextFilters);
    });
  }, []);

  const patchFilters = React.useCallback((patch: Partial<TaskFilters>) => {
    startTransition(() => {
      setFiltersState((current) => ({ ...current, ...patch }));
    });
  }, []);

  const resetFilters = React.useCallback(() => {
    startTransition(() => {
      setFiltersState({ ...EMPTY_FILTERS });
    });
  }, []);

  const selectTask = React.useCallback((taskId: string | null) => {
    startTransition(() => {
      setSelectedTaskId(taskId);
    });
  }, []);

  return {
    filters,
    isPending,
    patchFilters,
    resetFilters,
    selectTask,
    selectedTaskId,
    setFilters,
  };
}

function ClientOnlyWorkspaceFallback() {
  return (
    <div
      data-testid="lane-spa-workspace-shell"
      aria-label="Loading Lane SPA workspace"
      className="h-screen bg-background"
    />
  );
}
