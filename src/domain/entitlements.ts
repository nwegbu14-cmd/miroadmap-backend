export type AccessSubscriptionStatus =
  | "ACTIVE"
  | "TRIALING"
  | "PAST_DUE"
  | "CANCELED"
  | "COMPED";

export const FREE_ACTIVE_FOLLOW_LIMIT = 1;

export function roadmapCountsTowardActiveFollowLimit(input: {
  status: string;
  visibility: string;
  moderationStatus: string;
  publishedVersionId?: string | null;
  currentVersionId?: string | null;
}): boolean {
  return input.status === "PUBLISHED"
    && input.visibility === "PUBLIC"
    && input.moderationStatus === "APPROVED"
    && Boolean(input.publishedVersionId ?? input.currentVersionId);
}

export function subscriptionGrantsPlanAccess(
  status: AccessSubscriptionStatus | null | undefined,
): boolean {
  return status === "ACTIVE" || status === "TRIALING" || status === "COMPED";
}

export function activeFollowLimit(input: {
  privileged: boolean;
  subscriptionStatus?: AccessSubscriptionStatus | null;
  entitlementEnabled?: boolean | null;
  entitlementLimit?: number | null;
}): number | null {
  if (input.privileged) return null;
  if (!subscriptionGrantsPlanAccess(input.subscriptionStatus)) {
    return FREE_ACTIVE_FOLLOW_LIMIT;
  }
  if (input.entitlementEnabled !== true) {
    return FREE_ACTIVE_FOLLOW_LIMIT;
  }
  return typeof input.entitlementLimit === "number"
    ? Math.max(0, Math.trunc(input.entitlementLimit))
    : null;
}

export function createdRoadmapLimit(input: {
  privileged: boolean;
  subscriptionStatus?: AccessSubscriptionStatus | null;
  entitlementEnabled?: boolean | null;
  entitlementLimit?: number | null;
}): number | null {
  if (input.privileged || !subscriptionGrantsPlanAccess(input.subscriptionStatus)) return null;
  if (input.entitlementEnabled !== true) {
    // Preserve the existing fallback for paid plans without a creation entitlement.
    return 1;
  }
  return typeof input.entitlementLimit === "number"
    ? Math.max(0, Math.trunc(input.entitlementLimit))
    : null;
}
