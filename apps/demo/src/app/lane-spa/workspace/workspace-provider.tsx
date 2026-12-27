"use client";

import { LaneProvider } from "use-lane";
import type { CurrentUser } from "@/server/api";
import * as React from "react";
import type { WorkspaceCtx } from "@/app/lane-spa/api/client";

type WorkspaceContextValue = {
  ctx: WorkspaceCtx;
  /** Empty until one is picked: the API then answers for the user's first team. */
  activeTeamId: string;
  setActiveTeamId: (teamId: string) => void;
  /** Who signed out, for the sign-in screen to offer. `null` while signed in. */
  signedOutUser: CurrentUser | null;
  signOut: (user: CurrentUser) => void;
  signIn: () => void;
};

const WorkspaceContext = React.createContext<WorkspaceContextValue | null>(null);

export function ClientWorkspaceProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  const [activeTeamId, setActiveTeamId] = React.useState("");
  const [signedOutUser, setSignedOutUser] = React.useState<CurrentUser | null>(
    null,
  );

  // No user id: the API knows who is asking. Here that is its seeded user; in a
  // real app, whoever the cookie belongs to.
  const ctx = React.useMemo<WorkspaceCtx>(
    () => ({ userId: "", teamId: activeTeamId }),
    [activeTeamId],
  );

  const value = React.useMemo<WorkspaceContextValue>(
    () => ({
      activeTeamId,
      ctx,
      setActiveTeamId,
      signedOutUser,
      signIn: () => setSignedOutUser(null),
      signOut: setSignedOutUser,
    }),
    [activeTeamId, ctx, signedOutUser],
  );

  return (
    <WorkspaceContext.Provider value={value}>
      {/* Every team and session has a lane of its own. `loaderMeta` is not part of
          any key, so a lane that outlived its team would keep answering
          `["tasks"]` with the old team's. The filters and the open task live below
          and start over too. Not `lane.removeAll`: a removed key that is still on
          screen is read again at once, for the team being left. */}
      <LaneProvider
        key={signedOutUser ? "signed-out" : activeTeamId}
        loaderMeta={ctx}
      >
        {children}
      </LaneProvider>
    </WorkspaceContext.Provider>
  );
}

export function useWorkspace(): WorkspaceContextValue {
  const value = React.useContext(WorkspaceContext);
  if (!value) {
    throw new Error("useWorkspace must be used within a ClientWorkspaceProvider");
  }
  return value;
}

export function useWorkspaceCtx(): WorkspaceCtx {
  return useWorkspace().ctx;
}
