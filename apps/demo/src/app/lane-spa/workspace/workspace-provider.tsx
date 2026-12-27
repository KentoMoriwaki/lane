"use client";

import { createLane, LaneProvider, useLaneInstance } from "use-lane";
import type { CurrentUser } from "@/server/api";
import * as React from "react";
import type { WorkspaceCtx } from "@/app/lane-spa/api/client";

type WorkspaceContextValue = {
  ctx: WorkspaceCtx;
  userId: string;
  sessionUser: CurrentUser;
  activeTeamId: string;
  isSignedIn: boolean;
  signOut: () => void;
  signIn: () => void;
  setActiveTeamId: (teamId: string) => void;
};

const WorkspaceContext = React.createContext<WorkspaceContextValue | null>(null);

export function ClientWorkspaceProvider({
  initialUser,
  initialTeamId,
  children,
}: {
  initialUser: CurrentUser;
  initialTeamId: string;
  children: React.ReactNode;
}) {
  const [userId] = React.useState(initialUser.id);
  // Every team has a lane of its own: `loaderMeta` is not part of any key, and a
  // lane that outlived its team would keep answering `["tasks"]` with the old
  // team's. Not `lane.removeAll`: a removed key that is still on screen is read
  // again at once, for the team being left.
  //
  // The first team takes the lane from above. This component appears while the
  // boundary around it is still loading, and until React has committed it, it may
  // start over and discard a lane created here, with the requests it has sent.
  const bootstrapLane = useLaneInstance();
  const [team, setTeam] = React.useState({
    id: initialTeamId,
    lane: bootstrapLane,
  });
  const [isSignedIn, setIsSignedIn] = React.useState(true);

  const setActiveTeamId = React.useCallback((teamId: string) => {
    setTeam({ id: teamId, lane: createLane() });
  }, []);

  const signOut = React.useCallback(() => {
    const lane = createLane();
    setTeam((current) => ({ id: current.id, lane }));
    setIsSignedIn(false);
  }, []);

  const signIn = React.useCallback(() => {
    setIsSignedIn(true);
  }, []);

  const ctx = React.useMemo<WorkspaceCtx>(
    () => ({ userId, teamId: team.id }),
    [userId, team.id],
  );

  const value = React.useMemo<WorkspaceContextValue>(
    () => ({
      activeTeamId: team.id,
      ctx,
      isSignedIn,
      sessionUser: initialUser,
      setActiveTeamId,
      signIn,
      signOut,
      userId,
    }),
    [
      ctx,
      initialUser,
      isSignedIn,
      setActiveTeamId,
      signIn,
      signOut,
      team.id,
      userId,
    ],
  );

  return (
    <WorkspaceContext.Provider value={value}>
      {/* The `key` resets what lives below: the filters and the open task name
          things in one team. */}
      <LaneProvider key={team.id} lane={team.lane} loaderMeta={ctx}>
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
