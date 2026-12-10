import { checkInt, FormatError } from "../wire/bytes.js";

export const operations = ["till", "sow", "crop-care", "harvest", "haul"] as const;
export type Operation = typeof operations[number];

export interface Shift {
  kind: "shift";
  station: string;
  day: number;
  tariff: number;
  operator: string;
}
export interface JobDetails {
  plot: string;
  operation: Operation;
  areaMilli: number;
  minutes: number;
  feeCents: number;
  note?: string;
}
export interface Job extends JobDetails {
  kind: "job";
  ticket: string;
}
export interface Correction extends JobDetails {
  kind: "correction";
  ticket: string;
  previousSequence: number;
  reason: string;
}
export interface Void {
  kind: "void";
  ticket: string;
  previousSequence: number;
  reason: string;
}
/**
 * 跨期晚到更正：写在后一期作业册中的新凭证。
 * 它不复制原作业字节，只携带本次调整字段和一组有限的旧册出处
 * （原册机具、封册哈希、站点/作业日、原票号与原有效凭证序号）。
 */
export interface LateCorrection extends JobDetails {
  kind: "late";
  /** 本期更正凭证自身编号，同一份晚到更正重复来件时据此去重 */
  correctionId: string;
  /** 原作业所在册的机具号 */
  originMachine: number;
  /** 原册封册证明（旧账哈希，32 字节） */
  originProof: Uint8Array;
  /** 原册站点，用于让来件独立说明归属 */
  originStation: string;
  /** 原作业日 */
  originDay: number;
  /** 原作业票号（两台机具可能同名，必须连同机具与封册证明定位） */
  originTicket: string;
  /** 原册中实际生效的凭证序号 */
  originSequence: number;
  /** 本期登记日（YYYYMMDD） */
  registeredDay: number;
  reason: string;
  /** 本期新册内同一原作业上一张连续跨期更正的帧序号；首张为 0 */
  previousSequence: number;
}
export interface Seal {
  kind: "seal";
  count: number;
  proof: Uint8Array;
}
export interface Unlisted {
  kind: "unlisted";
  code: number;
  content: Uint8Array;
}
export type Record = Shift | Job | Correction | Void | LateCorrection | Seal | Unlisted;
export type EntryRecord = Job | Correction;
export type BusinessRecord = Job | Correction | LateCorrection;

export function checkIdentity(value: string, field: string): string {
  if (typeof value !== "string" || !/^[A-Z0-9][A-Z0-9-]{0,23}$/.test(value)) {
    throw new FormatError("IDENTITY", field + "须使用大写字母、数字或连字符");
  }
  return value;
}

export function checkDay(day: number, field = "作业日"): number {
  checkInt(day, 20000101, 20991231, field);
  const text = String(day);
  const year = Number(text.slice(0, 4));
  const month = Number(text.slice(4, 6));
  const date = Number(text.slice(6, 8));
  const actual = new Date(Date.UTC(year, month - 1, date));
  if (actual.getUTCMonth() !== month - 1 || actual.getUTCDate() !== date) {
    throw new FormatError("DATE", field + "不是有效日期");
  }
  return day;
}

export function checkShift(record: Shift): Shift {
  checkIdentity(record.station, "服务站编号");
  checkDay(record.day);
  checkInt(record.tariff, 1, 50000, "每亩费率（分）");
  return record;
}

export function checkDetails(record: JobDetails): JobDetails {
  checkIdentity(record.plot, "地块编号");
  if (!operations.includes(record.operation)) {
    throw new FormatError("OPERATION", "未知农事作业类别");
  }
  checkInt(record.areaMilli, 1, 4000000, "面积（千分之一亩）");
  checkInt(record.minutes, 1, 1440, "作业分钟数");
  checkInt(record.feeCents, 0, 200000000, "凭证金额（分）");
  return record;
}

export function applicableFee(shift: Shift, record: JobDetails): number {
  return Math.floor((shift.tariff * record.areaMilli + 500) / 1000);
}

export function checkLate(record: LateCorrection): LateCorrection {
  checkIdentity(record.correctionId, "更正凭证编号");
  checkIdentity(record.originStation, "原册服务站编号");
  checkIdentity(record.originTicket, "原作业编号");
  checkInt(record.originMachine, 1, 0xffffffff, "原册机具号");
  checkInt(record.originSequence, 1, 0xffffffff, "原有效凭证序号");
  checkInt(record.previousSequence, 0, 0xffffffff, "本期前序更正序号");
  checkDay(record.originDay, "原作业日");
  checkDay(record.registeredDay, "本期登记日");
  if (!(record.originProof instanceof Uint8Array) || record.originProof.length !== 32) {
    throw new FormatError("PROOF_LENGTH", "原册封册证明须为 32 字节");
  }
  checkDetails(record);
  return record;
}

export function operationNumber(operation: Operation): number {
  return operations.indexOf(operation) + 1;
}

export function knownOperation(number: number): Operation {
  const value = operations[number - 1];
  if (!value) {
    throw new FormatError("OPERATION", "未知农事作业类别");
  }
  return value;
}
