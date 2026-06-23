export type Severity = "critical" | "high" | "medium" | "low";

export type ReviewMode = "spec_review" | "code_review" | "pr_review";

export type ReviewStatus = "clear" | "clear_to_merge" | "findings" | "blocked";

export type LoopStage =
  | "spec_draft"
  | "spec_reviewing"
  | "spec_fixing"
  | "spec_clear"
  | "spec_clear_with_disputes"
  | "implementing"
  | "verifying"
  | "implemented"
  | "draft_pr_open"
  | "pr_reviewing"
  | "pr_fixing"
  | "pr_clear_to_merge"
  | "pr_clear_to_merge_with_disputes"
  | "blocked";

export type BlockedAt =
  | "spec_reviewing"
  | "spec_fixing"
  | "implementing"
  | "verifying"
  | "draft_pr_open"
  | "pr_reviewing"
  | "pr_fixing";

export type Finding = {
  id: string;
  stableKey: string;
  severity: Severity;
  file?: string;
  line?: number;
  title: string;
  evidence: string;
  recommendation: string;
  requiresCodexFix: boolean;
  firstSeenRound: number;
};

export type DisputedFinding = {
  id: string;
  finding: Finding;
  reason: string;
  disputedRound: number;
  ruling?: {
    decidedBy: "human";
    decision: "accepted" | "dismissed";
    reason: string;
    decidedAt: string;
  };
};

export type VerificationRecord = {
  command: string;
  status: "passed" | "failed" | "not_run";
  outputPath?: string;
};

export type ReviewRequest = {
  schemaVersion: "bridge.review_request.v1";
  runId: string;
  repoPath: string;
  snapshotRoot: string;
  branch: string;
  gitHeadSha: string;
  gitStatusHash: string;
  baseRef: string;
  headRef: string;
  taskSummary: string;
  artifactKind: "spec" | "diff" | "pr";
  artifactPath?: string;
  snapshotSkippedFiles: Array<{ path: string; reason: string }>;
  diff: string;
  changedFiles: Array<{
    path: string;
    status: "added" | "modified" | "deleted" | "renamed";
    language?: string;
  }>;
  verification: VerificationRecord[];
  ciStatus?: "passed" | "failed" | "pending" | "unknown";
  reviewMode: ReviewMode;
  reviewRound: number;
  maxReviewRounds: number;
  newFindingSeverityThreshold: Severity;
  priorFindings: Finding[];
  priorFixResults: FixResult[];
  rejectedFindings: Array<{ id: string; reason: string; rejectedRound: number }>;
  disputedFindings: DisputedFinding[];
};

export type ReviewResult = {
  schemaVersion: "bridge.review_result.v1";
  status: ReviewStatus;
  summary: string;
  findings: Finding[];
  resolvedFindingIds: string[];
  reRaisedFindingIds: string[];
  acceptedRejectionIds: string[];
  disputedFindingIds: string[];
  testGaps: string[];
  blockedReason?: string;
};

export type LoopState = {
  schemaVersion: "bridge.loop_state.v1";
  runId: string;
  stage: LoopStage;
  blockedAt?: BlockedAt;
  reviewRound: number;
  maxReviewRounds: number;
  lastReviewResultPath?: string;
  lastFixResultPath?: string;
  disputedFindingIds: string[];
  stale?: boolean;
  staleReason?: string;
  blockedReason?: string;
};

export type FixResult = {
  schemaVersion: "bridge.fix_result.v1";
  status: "fixed" | "partial" | "blocked";
  round?: number;
  acceptedFindings: string[];
  rejectedFindings: Array<{ id: string; reason: string }>;
  changedFiles: string[];
  verification: VerificationRecord[];
  finalMessagePath: string;
  parseFailed?: boolean;
  parseError?: string;
  blockedReason?: string;
  commitSha?: string;
};

export type BridgeConfig = {
  schemaVersion: "bridge.config.v1";
  artifactRoot: string;
  defaultBaseBranch: string;
  models: {
    claudeReviewer: string;
    codexImplementer: string;
  };
  loops: {
    spec: {
      minReviews: number;
      maxReviews: number;
      newFindingSeverityThresholdAfterRound1: Severity;
      allowedEditPaths: string[];
      autoRevertOutOfScopeEdits: boolean;
    };
    pr: {
      maxReviews: number;
      newFindingSeverityThresholdAfterRound1: Severity;
      maxConsecutiveVerificationFailures: number;
    };
  };
  diff: {
    maxBytes: number;
    exclude: string[];
  };
  redaction: {
    denyReadPatterns: string[];
  };
  verification: {
    commands: Array<{ name: string; command: string; timeoutMs?: number }>;
    ciWaitSeconds: number;
  };
  git: {
    branchPrefix: string;
    autoCommitImplementation: boolean;
    autoPush: boolean;
    createDraftPr: boolean;
    reviewCommitMessage: string;
    postPrComments: boolean;
  };
  claude: {
    strictMcpConfig: true;
    settingSources: string[];
    sessionStrategy: "fresh";
    reviewTimeoutMs: number;
    effort: "low" | "medium" | "high" | "xhigh" | "max";
  };
  codex: {
    sandbox: "workspace-write";
    sessionStrategy: "fresh";
    effort: "low" | "medium" | "high";
    networkAccess: boolean;
    dependencyInstallPolicy: "bridge-preinstall" | "manual" | "allow-codex";
    neutralizeUserConfigWhereSupported: boolean;
  };
};

export type VerificationResult = {
  schemaVersion: "bridge.verification_result.v1";
  status: "passed" | "failed" | "not_run";
  startedAt: string;
  finishedAt: string;
  commands: Array<{
    name: string;
    command: string;
    status: "passed" | "failed" | "not_run";
    exitCode?: number;
    outputPath?: string;
    durationMs?: number;
    timeoutMs?: number;
    reason?: string;
  }>;
};

export type DependencyRequest = {
  name: string;
  reason: string;
  installCommand?: string;
  status: "requested" | "already_satisfied";
};

export type ImplementationResult = {
  schemaVersion: "bridge.implementation_result.v1";
  status: "implemented" | "partial" | "blocked";
  runId: string;
  specPath: string;
  specRunPath?: string;
  specStage?: "spec_clear" | "spec_clear_with_disputes";
  acceptedDisputes: boolean;
  allowedUnreviewedSpec: boolean;
  acceptedSpecDrift: boolean;
  branch: string;
  baseRef: string;
  baseSha: string;
  startSha: string;
  gitHeadBefore: string;
  gitHeadAfter: string;
  approvedSpecSha256?: string;
  currentSpecSha256: string;
  changedFiles: string[];
  dependencyRequests: DependencyRequest[];
  resumedFromRunPath?: string;
  verificationResultPath?: string;
  finalMessagePath: string;
  parseFailed?: boolean;
  blockedReason?: string;
  summary: string;
};

export type DraftPrResult = {
  schemaVersion: "bridge.draft_pr_result.v1";
  status: "prepared" | "committed" | "pushed" | "draft_pr_created" | "blocked";
  runId: string;
  implementationRunPath?: string;
  branch: string;
  baseRef: string;
  title: string;
  bodyPath: string;
  verificationStatus?: "passed" | "failed" | "not_run";
  commitSha?: string;
  pushCommand?: string;
  prCreateCommand?: string;
  prUrl?: string;
  blockedReason?: string;
};

export type CiStatus = {
  schemaVersion: "bridge.ci_status.v1";
  status: "passed" | "failed" | "pending" | "unknown";
  source: "gh_pr_checks";
  collectedAt: string;
  headSha: string;
  checks: Array<{
    name: string;
    state?: string;
    conclusion?: string;
    bucket?: string;
    startedAt?: string;
    completedAt?: string;
    link?: string;
  }>;
  stale?: boolean;
  staleReason?: string;
};

export type PrMetadata = {
  number: number;
  title: string;
  body: string;
  state: string;
  isDraft: boolean;
  url: string;
  baseRefName: string;
  baseRefOid?: string;
  headRefName: string;
  headRefOid: string;
  repo?: string;
};

export type GitContext = {
  isGitRepo: boolean;
  branch: string;
  gitHeadSha: string;
  gitStatus: string;
  gitStatusHash: string;
  changedFiles: ReviewRequest["changedFiles"];
  diff: string;
};
