import {
  connectDatabase,
  db,
} from "../../miroadmap-schema/src/prisma/db.ts";
import { calculateRoadmapProgress } from "../domain/roadmap-progress.ts";
import {
  activeFollowLimit,
  roadmapCountsTowardActiveFollowLimit,
} from "../domain/entitlements.ts";
import { getAvatarPublicUrl } from "../lib/avatar-storage.ts";
import type { RoadmapRecord } from "./roadmaps.ts";
import {
  getPersonalizedRoadmapAtVersion,
  getPersonalizedTaskSlots,
} from "./roadmap-ai.ts";
import { userAcceptsNotification } from "./notifications.ts";

export class RoadmapLearningError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

async function userActiveFollowLimit(tables: typeof db.orm.public, userId: string): Promise<number | null> {
  const user = await tables.User
    .select("role", "accountType")
    .first({ id: userId });
  if (!user) throw new RoadmapLearningError("User account not found", 404);

  const privileged = user.role !== "USER"
    || user.accountType === "INTERNAL"
    || user.accountType === "DEMO";
  if (privileged) return null;

  const subscription = await tables.Subscription
    .select("planId", "status")
    .first({ userId });
  const entitlement = subscription
    ? await tables.PlanEntitlement
        .select("limitBool", "limitInt")
        .first({ planId: subscription.planId, key: "MAX_ACTIVE_FOLLOWS" })
    : null;

  return activeFollowLimit({
    privileged,
    subscriptionStatus: subscription?.status,
    entitlementEnabled: entitlement?.limitBool,
    entitlementLimit: entitlement?.limitInt,
  });
}

async function activeAccessibleFollowCount(tables: typeof db.orm.public, userId: string): Promise<number> {
  const follows = await tables.RoadmapFollow
    .select("roadmapId")
    .where({ userId })
    .all();
  const roadmaps = await Promise.all(follows.map((follow) => (
    tables.Roadmap
      .select(
        "status",
        "visibility",
        "moderationStatus",
        "publishedVersionId",
        "currentVersionId",
      )
      .first({ id: follow.roadmapId })
  )));

  return roadmaps.filter((roadmap) => (
    roadmap ? roadmapCountsTowardActiveFollowLimit(roadmap) : false
  )).length;
}

export type RoadmapProgressRecord = {
  roadmapId: string;
  versionId: string;
  currentStepPosition: number;
  percentComplete: number;
  xpEarned: number;
  completedTasks: Array<{
    taskId: string;
    stepPosition: number;
    taskPosition: number;
    completedAt: string;
  }>;
  startedAt: string;
  lastActivityAt: string;
  completedAt: string | null;
};

export type RoadmapLearningState = {
  followed: boolean;
  followedAt: string | null;
  followerCount: number;
  updateAvailable: boolean;
  progress: RoadmapProgressRecord | null;
};

export type RoadmapFollowerSummary = {
  followerCount: number;
  followers: Array<{
    id: string;
    fullName: string;
    avatarUrl: string | null;
  }>;
};

export type FollowedRoadmapRecord = {
  roadmap: RoadmapRecord;
  followedAt: string;
  followerCount: number;
  updateAvailable: boolean;
  progress: RoadmapProgressRecord;
};

async function resolvePublishedRoadmap(identifier: string) {
  const selection = ["id", "publishedVersionId", "currentVersionId"] as const;
  let roadmap = await db.orm.public.Roadmap
    .select(...selection)
    .first({
      slug: identifier,
      status: "PUBLISHED",
      visibility: "PUBLIC",
      moderationStatus: "APPROVED",
    });
  roadmap ??= await db.orm.public.Roadmap
    .select(...selection)
    .first({
      id: identifier,
      status: "PUBLISHED",
      visibility: "PUBLIC",
      moderationStatus: "APPROVED",
    });
  const publishedVersionId = roadmap?.publishedVersionId ?? roadmap?.currentVersionId;
  if (!roadmap || !publishedVersionId) {
    throw new RoadmapLearningError("Published roadmap not found", 404);
  }
  return { id: roadmap.id, publishedVersionId };
}

async function taskIndexForVersion(versionId: string) {
  const steps = await db.orm.public.RoadmapStep
    .select("id", "position", "title")
    .where({ versionId })
    .orderBy((step) => step.position.asc())
    .all();
  const tasks = (await Promise.all(steps.map(async (step) => {
    const rows = await db.orm.public.RoadmapTask
      .select("id", "position", "title", "required", "xp")
      .where({ stepId: step.id })
      .orderBy((task) => task.position.asc())
      .all();
    return rows.map((task) => ({
      ...task,
      stepId: step.id,
      stepPosition: step.position,
      stepTitle: step.title,
    }));
  }))).flat();
  return { steps, tasks };
}

async function followerCount(roadmapId: string): Promise<number> {
  const aggregate = await db.orm.public.RoadmapFollow
    .where({ roadmapId })
    .aggregate((value) => ({ count: value.count() }));
  return aggregate.count;
}

export async function getRoadmapFollowerSummary(
  identifier: string,
): Promise<RoadmapFollowerSummary> {
  await connectDatabase();
  const roadmap = await resolvePublishedRoadmap(identifier);
  const [count, follows] = await Promise.all([
    followerCount(roadmap.id),
    db.orm.public.RoadmapFollow
      .select("userId")
      .where({ roadmapId: roadmap.id })
      .orderBy((follow) => follow.followedAt.asc())
      .limit(20)
      .all(),
  ]);
  const users = await Promise.all(follows.map((follow) => (
    db.orm.public.User
      .select("id", "fullName", "avatarPath")
      .first({ id: follow.userId, status: "ACTIVE" })
  )));

  return {
    followerCount: count,
    followers: users.flatMap((user) => user ? [{
      id: user.id,
      fullName: user.fullName,
      avatarUrl: getAvatarPublicUrl(user.avatarPath ?? null),
    }] : []).slice(0, 4),
  };
}

export async function getRoadmapLearningState(
  userId: string,
  identifier: string,
): Promise<RoadmapLearningState> {
  await connectDatabase();
  const roadmap = await resolvePublishedRoadmap(identifier);
  const follow = await db.orm.public.RoadmapFollow
    .select("versionId", "followedAt")
    .first({ userId, roadmapId: roadmap.id });
  const progress = await db.orm.public.RoadmapProgress
    .select(
      "id",
      "versionId",
      "currentStepId",
      "percentComplete",
      "xpEarned",
      "startedAt",
      "lastActivityAt",
      "completedAt",
    )
    .first({ userId, roadmapId: roadmap.id });

  if (!progress?.versionId) {
    return {
      followed: Boolean(follow),
      followedAt: follow ? String(follow.followedAt) : null,
      followerCount: await followerCount(roadmap.id),
      updateAvailable: Boolean(follow?.versionId && follow.versionId !== roadmap.publishedVersionId),
      progress: null,
    };
  }

  const { steps } = await taskIndexForVersion(progress.versionId);
  const tasks = await getPersonalizedTaskSlots(userId, roadmap.id, progress.versionId);
  const completions = await db.orm.public.TaskCompletion
    .select("taskId", "deltaId", "completedAt")
    .where({ progressId: progress.id })
    .all();
  const taskById = new Map(tasks.flatMap((task) => [task.taskId, task.deltaId]
    .filter(Boolean)
    .map((id) => [id as string, task] as const)));
  const stepById = new Map(steps.map((step) => [step.id, step.position]));
  const completedTasks = completions.flatMap((completion) => {
    const completionId = completion.taskId ?? completion.deltaId;
    if (!completionId) return [];
    const task = taskById.get(completionId);
    return task ? [{
      taskId: completionId,
      stepPosition: task.stepPosition,
      taskPosition: task.displayTaskPosition,
      completedAt: String(completion.completedAt),
    }] : [];
  });
  const completedIds = new Set(completedTasks.map((task) => task.taskId));
  const calculated = calculateRoadmapProgress(tasks, completedIds);
  const effectiveCurrentStepId = calculated.currentStepId
    ?? (!calculated.isComplete ? steps[0]?.id ?? null : null);
  const calculatedCompletedAt = calculated.isComplete
    ? progress.completedAt ?? progress.lastActivityAt
    : null;
  if (
    progress.currentStepId !== effectiveCurrentStepId
    || progress.percentComplete !== calculated.percentComplete
    || progress.xpEarned !== calculated.xpEarned
    || Boolean(progress.completedAt) !== Boolean(calculatedCompletedAt)
  ) {
    await db.orm.public.RoadmapProgress.where({ id: progress.id }).update({
      currentStepId: effectiveCurrentStepId,
      percentComplete: calculated.percentComplete,
      xpEarned: calculated.xpEarned,
      completedAt: calculatedCompletedAt,
    });
  }

  return {
    followed: Boolean(follow),
    followedAt: follow ? String(follow.followedAt) : null,
    followerCount: await followerCount(roadmap.id),
    updateAvailable: Boolean(follow?.versionId && follow.versionId !== roadmap.publishedVersionId),
    progress: {
      roadmapId: roadmap.id,
      versionId: progress.versionId,
      currentStepPosition: stepById.get(effectiveCurrentStepId ?? "")
        ?? (calculated.isComplete ? steps.length + 1 : 1),
      percentComplete: calculated.percentComplete,
      xpEarned: calculated.xpEarned,
      completedTasks,
      startedAt: String(progress.startedAt),
      lastActivityAt: String(progress.lastActivityAt),
      completedAt: calculatedCompletedAt ? String(calculatedCompletedAt) : null,
    },
  };
}

export async function followRoadmap(userId: string, identifier: string) {
  await connectDatabase();
  const roadmap = await resolvePublishedRoadmap(identifier);
  await db.transaction(async (tx) => {
    // Competing follows must check the available slot after the previous follow commits.
    await tx.query(db.raw.sql`
      SELECT "id"::text AS "id" FROM "public"."user" WHERE "id" = ${userId}::uuid FOR UPDATE
    `.returnsRow({ id: "pg/text@1" }).build());
    const existingFollow = await tx.orm.public.RoadmapFollow
      .select("versionId")
      .first({ userId, roadmapId: roadmap.id });
    const existingProgress = await tx.orm.public.RoadmapProgress
      .select("versionId")
      .first({ userId, roadmapId: roadmap.id });
    if (!existingFollow) {
      const limit = await userActiveFollowLimit(tx.orm.public, userId);
      if (limit !== null) {
        const activeFollowCount = await activeAccessibleFollowCount(tx.orm.public, userId);
        if (activeFollowCount >= limit) {
          throw new RoadmapLearningError(
            "Your Free plan includes 1 active roadmap. Unfollow your current roadmap or upgrade for unlimited follows.",
            402,
            "FOLLOW_LIMIT_REACHED",
          );
        }
      }
    }
    if (existingFollow && existingProgress) return;
    const versionId = existingProgress?.versionId
      ?? existingFollow?.versionId
      ?? roadmap.publishedVersionId;
    const firstStep = await tx.orm.public.RoadmapStep
      .select("id")
      .where({ versionId })
      .orderBy((step) => step.position.asc())
      .first();

    if (!existingFollow) {
      await tx.orm.public.RoadmapFollow.create({ userId, roadmapId: roadmap.id, versionId });
    }
    if (!existingProgress) {
      await tx.orm.public.RoadmapProgress.create({
        userId,
        roadmapId: roadmap.id,
        versionId,
        currentStepId: firstStep?.id ?? null,
      });
    }
    if (!existingFollow) {
      await tx.orm.public.UserActivity.create({
        userId,
        action: "ROADMAP_FOLLOWED",
        metadata: { roadmapId: roadmap.id, versionId },
      });
    }
  });
  return getRoadmapLearningState(userId, roadmap.id);
}

export async function unfollowRoadmap(userId: string, identifier: string) {
  await connectDatabase();
  const roadmap = await resolvePublishedRoadmap(identifier);
  const existing = await db.orm.public.RoadmapFollow
    .select("userId")
    .first({ userId, roadmapId: roadmap.id });
  if (existing) {
    await db.transaction(async (tx) => {
      await tx.orm.public.RoadmapFollow.where({ userId, roadmapId: roadmap.id }).delete();
      await tx.orm.public.UserActivity.create({
        userId,
        action: "ROADMAP_UNFOLLOWED",
        metadata: { roadmapId: roadmap.id },
      });
    });
  }
  return getRoadmapLearningState(userId, roadmap.id);
}

function contentKey(stepTitle: string, taskTitle: string) {
  const normalize = (value: string) => value.trim().toLocaleLowerCase().replace(/\s+/g, " ");
  return `${normalize(stepTitle)}\u0000${normalize(taskTitle)}`;
}

export async function acceptRoadmapUpdate(userId: string, identifier: string) {
  await connectDatabase();
  const roadmap = await resolvePublishedRoadmap(identifier);
  const follow = await db.orm.public.RoadmapFollow
    .select("versionId")
    .first({ userId, roadmapId: roadmap.id });
  if (!follow?.versionId) {
    throw new RoadmapLearningError("Follow this roadmap before accepting an update", 409);
  }
  if (follow.versionId === roadmap.publishedVersionId) {
    return getRoadmapLearningState(userId, roadmap.id);
  }

  const progress = await db.orm.public.RoadmapProgress
    .select("id", "startedAt")
    .first({ userId, roadmapId: roadmap.id });
  if (!progress) {
    throw new RoadmapLearningError("Roadmap progress could not be found", 409);
  }
  const progressRecord = progress;

  const [previousTree, nextTree, completions, personalization] = await Promise.all([
    taskIndexForVersion(follow.versionId),
    taskIndexForVersion(roadmap.publishedVersionId),
    db.orm.public.TaskCompletion
      .select("taskId", "completedAt")
      .where({ progressId: progressRecord.id })
      .all(),
    db.orm.public.RoadmapPersonalization
      .select("id")
      .first({ userId, roadmapId: roadmap.id }),
  ]);
  const previousTaskById = new Map(previousTree.tasks.map((task) => [task.id, task]));
  const nextTaskByKey = new Map(
    nextTree.tasks.map((task) => [contentKey(task.stepTitle, task.title), task] as const),
  );
  const preservedCompletionByTaskId = new Map<string, (typeof completions)[number]["completedAt"]>();
  for (const completion of completions) {
    if (!completion.taskId) continue;
    const previousTask = previousTaskById.get(completion.taskId);
    if (!previousTask) continue;
    const nextTask = nextTaskByKey.get(contentKey(previousTask.stepTitle, previousTask.title));
    if (nextTask) preservedCompletionByTaskId.set(nextTask.id, completion.completedAt);
  }
  const preservedCompletions = [...preservedCompletionByTaskId].map(([taskId, completedAt]) => ({
    taskId,
    completedAt,
  }));
  const firstStep = nextTree.steps[0];
  const instantFactory = progressRecord.startedAt.constructor as {
    from(value: string): typeof progressRecord.startedAt;
  };
  const now = instantFactory.from(new Date().toISOString());

  await db.transaction(async (tx) => {
    await tx.orm.public.TaskCompletion.where({ progressId: progressRecord.id }).deleteAndCount();
    await tx.orm.public.RoadmapFollow
      .where({ userId, roadmapId: roadmap.id })
      .update({ versionId: roadmap.publishedVersionId });
    await tx.orm.public.RoadmapProgress.where({ id: progressRecord.id }).update({
      versionId: roadmap.publishedVersionId,
      currentStepId: firstStep?.id ?? null,
      percentComplete: 0,
      xpEarned: 0,
      lastActivityAt: now,
      completedAt: null,
    });
    for (const completion of preservedCompletions) {
      await tx.orm.public.TaskCompletion.create({
        progressId: progressRecord.id,
        taskId: completion.taskId,
        completedAt: completion.completedAt,
      });
    }
    if (personalization) {
      await tx.orm.public.RoadmapDelta
        .where({ personalizationId: personalization.id, status: "ACTIVE" })
        .updateAndCount({ status: "ORPHANED" });
      await tx.orm.public.RoadmapPersonalization.where({ id: personalization.id }).update({
        baseVersionId: roadmap.publishedVersionId,
        rebasedAt: now,
      });
    }
    await tx.orm.public.UserActivity.create({
      userId,
      action: "ROADMAP_UPDATE_ACCEPTED",
      metadata: {
        roadmapId: roadmap.id,
        fromVersionId: follow.versionId,
        toVersionId: roadmap.publishedVersionId,
        preservedTaskCount: preservedCompletions.length,
      },
    });
  });

  return getRoadmapLearningState(userId, roadmap.id);
}

export async function listFollowedRoadmaps(userId: string): Promise<FollowedRoadmapRecord[]> {
  await connectDatabase();
  const follows = await db.orm.public.RoadmapFollow
    .select("roadmapId", "versionId", "followedAt")
    .where({ userId })
    .orderBy((follow) => follow.followedAt.desc())
    .all();

  const records = await Promise.all(follows.map(async (follow) => {
    if (!follow.versionId) return null;
    const availableRoadmap = await db.orm.public.Roadmap
      .select("id")
      .first({
        id: follow.roadmapId,
        status: "PUBLISHED",
        visibility: "PUBLIC",
        moderationStatus: "APPROVED",
      });
    if (!availableRoadmap) return null;

    try {
      const [roadmap, state] = await Promise.all([
        getPersonalizedRoadmapAtVersion(userId, follow.roadmapId, follow.versionId),
        getRoadmapLearningState(userId, follow.roadmapId),
      ]);
      if (!roadmap || !state.progress) return null;
      return {
        roadmap,
        followedAt: String(follow.followedAt),
        followerCount: state.followerCount,
        updateAvailable: state.updateAvailable,
        progress: state.progress,
      };
    } catch (error) {
      // A roadmap can be archived or made private between the availability check
      // and the learning-state lookup. Keep the follow/progress for a future
      // restore, but do not let one unavailable roadmap break the whole list.
      if (error instanceof RoadmapLearningError && error.status === 404) return null;
      throw error;
    }
  }));

  return records.filter((record): record is FollowedRoadmapRecord => record !== null);
}

export async function getFollowedRoadmap(userId: string, identifier: string) {
  await connectDatabase();
  const current = await resolvePublishedRoadmap(identifier);
  const follow = await db.orm.public.RoadmapFollow
    .select("versionId", "followedAt")
    .first({ userId, roadmapId: current.id });
  if (!follow?.versionId) return null;
  const [roadmap, state] = await Promise.all([
    getPersonalizedRoadmapAtVersion(userId, current.id, follow.versionId),
    getRoadmapLearningState(userId, current.id),
  ]);
  if (!roadmap || !state.progress) return null;
  return {
    roadmap,
    followedAt: String(follow.followedAt),
    followerCount: state.followerCount,
    updateAvailable: state.updateAvailable,
    progress: state.progress,
  };
}

export async function setTaskCompletion(input: {
  userId: string;
  identifier: string;
  stepPosition: number;
  taskPosition: number;
  completed: boolean;
}) {
  await connectDatabase();
  const roadmap = await resolvePublishedRoadmap(input.identifier);
  const follow = await db.orm.public.RoadmapFollow
    .select("versionId")
    .first({ userId: input.userId, roadmapId: roadmap.id });
  if (!follow?.versionId) {
    throw new RoadmapLearningError("Follow this roadmap before saving task progress", 409);
  }

  const progress = await db.orm.public.RoadmapProgress
    .select("id", "startedAt", "completedAt")
    .first({ userId: input.userId, roadmapId: roadmap.id });
  if (!progress) throw new RoadmapLearningError("Roadmap progress could not be found", 409);

  const { steps } = await taskIndexForVersion(follow.versionId);
  const tasks = await getPersonalizedTaskSlots(input.userId, roadmap.id, follow.versionId);
  const targetStep = steps.find((step) => step.position === input.stepPosition);
  const targetTask = targetStep
    ? tasks.find((task) => task.stepId === targetStep.id && task.displayTaskPosition === input.taskPosition)
    : null;
  if (!targetStep || !targetTask) {
    throw new RoadmapLearningError("Roadmap task not found", 404);
  }

  const existingCompletion = await db.orm.public.TaskCompletion
    .select("id")
    .first(targetTask.taskId
      ? { progressId: progress.id, taskId: targetTask.taskId }
      : { progressId: progress.id, deltaId: targetTask.deltaId! });
  if (input.completed === Boolean(existingCompletion)) {
    return getRoadmapLearningState(input.userId, roadmap.id);
  }

  const existingCompletions = await db.orm.public.TaskCompletion
    .select("taskId", "deltaId")
    .where({ progressId: progress.id })
    .all();
  const previouslyCompletedIds = new Set(existingCompletions.flatMap((item) =>
    [item.taskId, item.deltaId].filter(Boolean) as string[]
  ));
  const previousCalculated = calculateRoadmapProgress(tasks, previouslyCompletedIds);
  const currentStepPosition = steps.find((step) => step.id === previousCalculated.currentStepId)?.position;
  if (input.completed && currentStepPosition && targetStep.position > currentStepPosition) {
    throw new RoadmapLearningError("Complete the current step before starting a later step", 409);
  }

  const progressRecord = progress;
  const temporalFactory = progressRecord.startedAt.constructor as {
    from(value: string): typeof progressRecord.startedAt;
  };
  const now = temporalFactory.from(new Date().toISOString());

  try {
    await db.transaction(async (tx) => {
      if (input.completed) {
        await tx.orm.public.TaskCompletion.create({
          progressId: progressRecord.id,
          taskId: targetTask.taskId,
          deltaId: targetTask.deltaId,
          completedAt: now,
        });
      } else if (existingCompletion) {
        await tx.orm.public.TaskCompletion.where({ id: existingCompletion.id }).delete();
      }

      const completions = await tx.orm.public.TaskCompletion
        .select("taskId", "deltaId")
        .where({ progressId: progressRecord.id })
        .all();
      const completedIds = new Set(completions.flatMap((item) =>
        [item.taskId, item.deltaId].filter(Boolean) as string[]
      ));
      const calculated = calculateRoadmapProgress(tasks, completedIds);
      const completedAt = calculated.isComplete ? (progressRecord.completedAt ?? now) : null;

      await tx.orm.public.RoadmapProgress.where({ id: progressRecord.id }).update({
        currentStepId: calculated.currentStepId,
        percentComplete: calculated.percentComplete,
        xpEarned: calculated.xpEarned,
        lastActivityAt: now,
        completedAt,
      });
      const newlyCompletedStep = calculated.completedStepIds.includes(targetStep.id)
        && !previousCalculated.completedStepIds.includes(targetStep.id);
      if (newlyCompletedStep && await userAcceptsNotification(tx, input.userId, "ACHIEVEMENT")) {
        const dedupeKey = `roadmap-step-completed:${progressRecord.id}:${follow.versionId}:${targetStep.id}`;
        await tx.orm.public.Notification.upsert({
          create: {
            userId: input.userId,
            type: "ROADMAP_STEP_COMPLETED",
            category: "ACHIEVEMENT",
            priority: "NORMAL",
            title: "Step completed",
            body: `You completed “${targetStep.title}” and earned a 20 XP step bonus.`,
            href: `/user-dashboard/roadmaps/${roadmap.id}`,
            entityType: "ROADMAP_STEP",
            entityId: targetStep.id,
            metadata: { roadmapId: roadmap.id, versionId: follow.versionId, stepPosition: targetStep.position },
            dedupeKey,
            groupKey: `roadmap-achievements:${roadmap.id}`,
          },
          update: { dedupeKey },
          conflictOn: { dedupeKey },
        });
      }
      if (calculated.isComplete && !progressRecord.completedAt) {
        await tx.orm.public.UserActivity.create({
          userId: input.userId,
          action: "ROADMAP_COMPLETED",
          metadata: { roadmapId: roadmap.id, versionId: follow.versionId, xpEarned: calculated.xpEarned },
        });
        if (await userAcceptsNotification(tx, input.userId, "ACHIEVEMENT")) {
          const dedupeKey = `roadmap-completed:${progressRecord.id}:${follow.versionId}`;
          await tx.orm.public.Notification.upsert({
            create: {
              userId: input.userId,
              type: "ROADMAP_COMPLETED",
              category: "ACHIEVEMENT",
              priority: "HIGH",
              title: "Roadmap completed",
              body: "You completed every required task and earned a 50 XP completion bonus.",
              href: `/user-dashboard/roadmaps/${roadmap.id}`,
              entityType: "ROADMAP",
              entityId: roadmap.id,
              metadata: { roadmapId: roadmap.id, versionId: follow.versionId, xpEarned: calculated.xpEarned },
              dedupeKey,
              groupKey: `roadmap-achievements:${roadmap.id}`,
            },
            update: { dedupeKey },
            conflictOn: { dedupeKey },
          });
        }
      }
    });
  } catch (error) {
    // A concurrent request already recorded this completion (unique violation); the end state matches the request.
    if ((error as { sqlState?: string }).sqlState !== "23505") throw error;
  }

  return getRoadmapLearningState(input.userId, roadmap.id);
}
