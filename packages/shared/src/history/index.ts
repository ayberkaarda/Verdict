import type { z } from 'zod';
import type {
  ActionHistoryEntryInfoSchema,
  BundleFindingSchema,
  BundleLocationSchema,
  BundleLocationsSchema,
  BundleStepSchema,
  ContractAuditNotRunReasonSchema,
  ContractAuditPackageManagerSchema,
  ContractAuditStatusSchema,
  ContractAxeStatusSchema,
  ContractEvidenceKindSchema,
  ContractEvidenceOwnerKindSchema,
  ContractFindingCategorySchema,
  ContractFindingSourceSchema,
  ContractFindingVerificationSchema,
  ContractHistoryDiffSchema,
  ContractPatchStatusSchema,
  ContractProbeIdSchema,
  ContractProbeNotRunReasonSchema,
  ContractProbeOriginStatusSchema,
  ContractRunPhaseSchema,
  ContractRunStatusSchema,
  ContractScannerNotRunReasonSchema,
  ContractScannerStatusSchema,
  ContractSeveritySchema,
  ContractSpecOriginSchema,
  ContractSpecRevisionReasonSchema,
  ContractSpecStatusSchema,
  ContractTestResultStatusSchema,
  CriticFileResultSchema,
  CriticSummarySchema,
  EvidenceIndexEntrySchema,
  EvidenceReadResultSchema,
  FailureBundleSchema,
  FindingCountsSchema,
  FindingInfoSchema,
  HealDecisionResultSchema,
  HealStepInfoSchema,
  PendingHealInfoSchema,
  RunDetailSchema,
  RunDiffResultSchema,
  RunExportSchema,
  RunListItemSchema,
  RunPageInfoSchema,
  RunResultInfoSchema,
  RunScoreSchema,
  RunTargetInfoSchema,
  RunTestCountsSchema,
  ScoreBreakdownSchema,
  ScoreWeightsSchema,
  CountedSecurityFindingSchema,
  SecurityBreakdownSchema,
} from '../contract/methods.js';
import type {
  AuditNotRunReason,
  AuditPackageManager,
  AuditStatus,
  AxeStatus,
  EvidenceKind,
  EvidenceOwnerKind,
  FindingCategory,
  FindingSource,
  FindingVerification,
  PatchStatus,
  ProbeId,
  ProbeNotRunReason,
  ProbeOriginStatus,
  RunPhase,
  RunStatus,
  ScannerNotRunReason,
  ScannerStatus,
  Severity,
  SpecOrigin,
  SpecRevisionReason,
  SpecStatus,
  TestResultStatus,
} from '../domain/enums.js';
import type { HistoryDiff } from '../domain/memory.js';
import type { HealthScore } from '../events/index.js';

// Run history as front ends receive it (SPEC §6, §8.6, §9.2): the result types of the
// `engine.runs.*`, `engine.findings.list`, `engine.bundle.get`, `engine.evidence.read` and
// `engine.heals.*` methods. The schemas live in the contract (which may import only zod); the
// checks below keep its enum copies equal to the domain enums.

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Assert<T extends true> = T;

export type HistoryEnumsAgree = [
  Assert<Same<z.infer<typeof ContractRunStatusSchema>, RunStatus>>,
  Assert<Same<z.infer<typeof ContractRunPhaseSchema>, RunPhase>>,
  Assert<Same<z.infer<typeof ContractTestResultStatusSchema>, TestResultStatus>>,
  Assert<Same<z.infer<typeof ContractEvidenceKindSchema>, EvidenceKind>>,
  Assert<Same<z.infer<typeof ContractEvidenceOwnerKindSchema>, EvidenceOwnerKind>>,
  Assert<Same<z.infer<typeof ContractFindingSourceSchema>, FindingSource>>,
  Assert<Same<z.infer<typeof ContractSeveritySchema>, Severity>>,
  Assert<Same<z.infer<typeof ContractFindingCategorySchema>, FindingCategory>>,
  Assert<Same<z.infer<typeof ContractPatchStatusSchema>, PatchStatus>>,
  Assert<Same<z.infer<typeof ContractSpecOriginSchema>, SpecOrigin>>,
  Assert<Same<z.infer<typeof ContractSpecStatusSchema>, SpecStatus>>,
  Assert<Same<z.infer<typeof ContractSpecRevisionReasonSchema>, SpecRevisionReason>>,
  Assert<Same<z.infer<typeof ContractAxeStatusSchema>, AxeStatus>>,
  Assert<Same<z.infer<typeof ContractFindingVerificationSchema>, FindingVerification>>,
  Assert<Same<z.infer<typeof ContractScannerStatusSchema>, ScannerStatus>>,
  Assert<Same<z.infer<typeof ContractScannerNotRunReasonSchema>, ScannerNotRunReason>>,
  Assert<Same<z.infer<typeof ContractAuditStatusSchema>, AuditStatus>>,
  Assert<Same<z.infer<typeof ContractAuditNotRunReasonSchema>, AuditNotRunReason>>,
  Assert<Same<z.infer<typeof ContractAuditPackageManagerSchema>, AuditPackageManager>>,
  Assert<Same<z.infer<typeof ContractProbeIdSchema>, ProbeId>>,
  Assert<Same<z.infer<typeof ContractProbeNotRunReasonSchema>, ProbeNotRunReason>>,
  Assert<Same<z.infer<typeof ContractProbeOriginStatusSchema>, ProbeOriginStatus>>,
  Assert<Same<z.infer<typeof RunScoreSchema>, HealthScore>>,
  Assert<Same<z.infer<typeof ContractHistoryDiffSchema>, HistoryDiff>>,
];

export type RunScore = z.infer<typeof RunScoreSchema>;
export type ScoreBreakdown = z.infer<typeof ScoreBreakdownSchema>;
export type ScoreWeights = z.infer<typeof ScoreWeightsSchema>;
export type CountedSecurityFinding = z.infer<typeof CountedSecurityFindingSchema>;
export type SecurityBreakdown = z.infer<typeof SecurityBreakdownSchema>;
export type RunTargetInfo = z.infer<typeof RunTargetInfoSchema>;
export type RunTestCounts = z.infer<typeof RunTestCountsSchema>;
export type FindingCounts = z.infer<typeof FindingCountsSchema>;
export type RunListItem = z.infer<typeof RunListItemSchema>;
export type RunPageInfo = z.infer<typeof RunPageInfoSchema>;
export type RunResultInfo = z.infer<typeof RunResultInfoSchema>;
export type RunDetail = z.infer<typeof RunDetailSchema>;
export type FindingInfo = z.infer<typeof FindingInfoSchema>;
export type CriticFileResult = z.infer<typeof CriticFileResultSchema>;
export type CriticSummary = z.infer<typeof CriticSummarySchema>;
export type BundleFinding = z.infer<typeof BundleFindingSchema>;
export type BundleLocation = z.infer<typeof BundleLocationSchema>;
export type BundleLocations = z.infer<typeof BundleLocationsSchema>;
export type EvidenceIndexEntry = z.infer<typeof EvidenceIndexEntrySchema>;
export type ActionHistoryEntryInfo = z.infer<typeof ActionHistoryEntryInfoSchema>;
export type BundleStep = z.infer<typeof BundleStepSchema>;
export type FailureBundle = z.infer<typeof FailureBundleSchema>;
export type EvidenceReadResult = z.infer<typeof EvidenceReadResultSchema>;
export type HealStepInfo = z.infer<typeof HealStepInfoSchema>;
export type PendingHealInfo = z.infer<typeof PendingHealInfoSchema>;
export type HealDecisionResult = z.infer<typeof HealDecisionResultSchema>;
export type RunDiffResult = z.infer<typeof RunDiffResultSchema>;
export type RunExport = z.infer<typeof RunExportSchema>;
