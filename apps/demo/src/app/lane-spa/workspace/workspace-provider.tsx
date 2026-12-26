"use client";

import { createLane, LaneProvider, useLaneInstance } from "use-lane";
import type { CurrentUser } from "@/server/api";
import * as React from "react";
import type { WorkspaceCtx } from "@/app/lane-spa/api/client";
import { workspaceReads } from "@/app/lane-spa/api/lane-reads";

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

/**
 * The next team's store. The user is the same person in every team and is
 * already known, so it is put in rather than read again.
 */
function createTeamLane(user: CurrentUser) {
  const lane = createLane();
  lane.set(workspaceReads.currentUser().key, user);
  return lane;
}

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
  // The lane and the team its loaders ask about, held as one value because they
  // are only ever right together: `loaderMeta` is not part of any key, so a lane
  // that outlived its team would keep answering `["tasks"]` with the old team's.
  //
  // The first team takes over the bootstrap's lane, which already has the user.
  // One created here would not do: the shell below suspends before this component
  // has ever committed, and React discards the state of a render that never did —
  // so every attempt would get an empty lane and send its requests again.
  const bootstrapLane = useLaneInstance();
  const [team, setTeam] = React.useState({
    id: initialTeamId,
    lane: bootstrapLane,
  });
  const [isSignedIn, setIsSignedIn] = React.useState(true);

  // Not `lane.removeAll`: a removed key that is still on screen is read again at
  // once, by a loader that is still handed the team being left. A new lane has
  // nothing to remove, the old one goes with its last reader, and a mutation
  // still in flight settles into the lane it was started from.
  //
  // In a transition because the new lane is empty: the current team stays up
  // until the next one has loaded.
  const setActiveTeamId = React.useCallback(
    (teamId: string) => {
      React.startTransition(() => {
        setTeam({ id: teamId, lane: createTeamLane(initialUser) });
      });
    },
    [initialUser],
  );

  // Signing out drops the lane for the same reason.
  const signOut = React.useCallback(() => {
    const lane = createTeamLane(initialUser);
    React.startTransition(() => {
      setTeam((current) => ({ id: current.id, lane }));
      setIsSignedIn(false);
    });
  }, [initialUser]);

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
      <LaneProvider lane={team.lane} loaderMeta={ctx}>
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
