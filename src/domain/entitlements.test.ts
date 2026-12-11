import assert from "node:assert/strict";
import test from "node:test";

import {
  activeFollowLimit,
  createdRoadmapLimit,
  FREE_ACTIVE_FOLLOW_LIMIT,
  roadmapCountsTowardActiveFollowLimit,
  subscriptionGrantsPlanAccess,
} from "./entitlements.ts";

test("only active, trialing, and comped subscriptions grant paid access", () => {
  assert.equal(subscriptionGrantsPlanAccess("ACTIVE"), true);
  assert.equal(subscriptionGrantsPlanAccess("TRIALING"), true);
  assert.equal(subscriptionGrantsPlanAccess("COMPED"), true);
  assert.equal(subscriptionGrantsPlanAccess("PAST_DUE"), false);
  assert.equal(subscriptionGrantsPlanAccess("CANCELED"), false);
  assert.equal(subscriptionGrantsPlanAccess(null), false);
});

test("free users can create unlimited roadmaps and paid plans retain their creation limits", () => {
  assert.equal(createdRoadmapLimit({ privileged: false }), null);
  for (const subscriptionStatus of ["CANCELED", "PAST_DUE"] as const) {
    assert.equal(createdRoadmapLimit({ privileged: false, subscriptionStatus, entitlementEnabled: true, entitlementLimit: 1 }), null);
  }
  assert.equal(createdRoadmapLimit({ privileged: false, subscriptionStatus: "ACTIVE", entitlementEnabled: false }), 1);
  assert.equal(createdRoadmapLimit({
    privileged: false,
    subscriptionStatus: "TRIALING",
    entitlementEnabled: true,
    entitlementLimit: 5,
  }), 5);
  assert.equal(createdRoadmapLimit({
    privileged: false,
    subscriptionStatus: "COMPED",
    entitlementEnabled: true,
    entitlementLimit: null,
  }), null);
  assert.equal(createdRoadmapLimit({ privileged: true }), null);
});

test("free users can follow one roadmap and paid entitlements can be finite or unlimited", () => {
  assert.equal(activeFollowLimit({ privileged: false }), FREE_ACTIVE_FOLLOW_LIMIT);
  assert.equal(activeFollowLimit({ privileged: false, subscriptionStatus: "PAST_DUE" }), 1);
  assert.equal(activeFollowLimit({
    privileged: false,
    subscriptionStatus: "ACTIVE",
    entitlementEnabled: true,
    entitlementLimit: 4,
  }), 4);
  assert.equal(activeFollowLimit({
    privileged: false,
    subscriptionStatus: "ACTIVE",
    entitlementEnabled: true,
    entitlementLimit: null,
  }), null);
  assert.equal(activeFollowLimit({ privileged: true }), null);
});

test("only currently accessible roadmaps consume an active follow slot", () => {
  const available = {
    status: "PUBLISHED",
    visibility: "PUBLIC",
    moderationStatus: "APPROVED",
    publishedVersionId: "version-1",
  };

  assert.equal(roadmapCountsTowardActiveFollowLimit(available), true);
  assert.equal(roadmapCountsTowardActiveFollowLimit({ ...available, visibility: "PRIVATE" }), false);
  assert.equal(roadmapCountsTowardActiveFollowLimit({ ...available, visibility: "UNLISTED" }), false);
  assert.equal(roadmapCountsTowardActiveFollowLimit({ ...available, status: "ARCHIVED" }), false);
  assert.equal(roadmapCountsTowardActiveFollowLimit({ ...available, moderationStatus: "PENDING" }), false);
  assert.equal(roadmapCountsTowardActiveFollowLimit({ ...available, publishedVersionId: null }), false);
  assert.equal(roadmapCountsTowardActiveFollowLimit({
    ...available,
    publishedVersionId: null,
    currentVersionId: "legacy-version",
  }), true);
});
