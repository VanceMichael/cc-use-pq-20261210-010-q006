/**
 * 跨期晚到更正的产品面：
 * - OriginRegistry：以已封旧册的封册证明和票号链为有限出处索引；
 * - CrossPeriodRegister：本期册办理时的去重、链序与引用核对规则；
 * - issueCrossPeriod：签发端，把更正写入后一期作业册；
 * - processCrossFile/processCrossBytes：收件端，逐凭证给出已核/待核/驳回/重复结论与差额汇总。
 */
export {
  OriginRegistry,
  OriginIndexBuilder,
  loadOriginRegistry,
  registryFromBytes,
} from "./origin.js";
export type {
  OriginBook,
  OriginTicket,
  OriginResolution,
  OriginRefInput,
  OriginIndexResult,
} from "./origin.js";
export {
  CrossPeriodRegister,
  crossChainKey,
} from "../register/crossRegister.js";
export type {
  CrossDecision,
  CrossBillSummary,
  CrossStatus,
  CrossFrameMeta,
  CrossChainRow,
  CrossReview,
} from "../register/crossRegister.js";
export {
  issueCrossPeriod,
  issueCrossPeriodFile,
  readCrossSpec,
} from "./issue.js";
export type {
  CrossPeriodSpec,
  CrossCorrectionInput,
  CrossIssueResult,
  IssuedCorrectionRow,
} from "./issue.js";
export { processCrossFile, processCrossBytes } from "./processor.js";
export type { CrossProcessResult } from "./processor.js";
export { runCrossAcceptance } from "../demo/crossScenario.js";
export type { CrossAcceptanceReport, CrossCaseReport } from "../demo/crossScenario.js";
