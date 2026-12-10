import { createWriteStream } from "node:fs";
import { link, mkdtemp, readFile, rmdir, unlink } from "node:fs/promises";
import { once } from "node:events";
import { dirname, join } from "node:path";
import { finished } from "node:stream/promises";
import { ShiftIssuer } from "../audit/issuer.js";
import { FormatError, checkInt, concatenate, fromHex } from "../wire/bytes.js";
import {
  applicableFee,
  checkIdentity,
  checkDay,
  checkDetails,
  checkShift,
  type LateCorrection,
  type Operation,
} from "../records/model.js";
import { loadOriginRegistry, type OriginRegistry } from "./origin.js";
import { CrossPeriodRegister } from "../register/crossRegister.js";

export interface CrossCorrectionInput {
  /** 签发对象：后一期册所属机具号，必须与原册机具一致 */
  machine: number;
  /** 原册封册证明的十六进制文本 */
  originProof: string;
  correctionId: string;
  /** 原作业票号（两台机具可同名，须与 machine+originProof 共同定位） */
  ticket: string;
  registeredDay: number;
  reason: string;
  plot: string;
  operation: Operation;
  areaMilli: number;
  minutes: number;
  /** 可省略：按原册费率与面积换算；给出时必须与换算值一致 */
  feeCents?: number;
  note?: string;
}

export interface CrossPeriodSpec {
  /** 本期作业册开册日（登记期） */
  day: number;
  operator?: string;
  /** 本期册费率；跨期更正金额始终按原册费率换算，缺省继承原册费率 */
  tariff?: number;
  revision?: 1 | 2;
  corrections: CrossCorrectionInput[];
}

export interface IssuedCorrectionRow {
  correctionId: string;
  machine: number;
  sequence: number;
  previousSequence: number;
  originSequence: number;
  feeCents: number;
  deltaCents: number;
  frameBytes: number;
}

export interface CrossIssueResult {
  bytes: Uint8Array;
  books: number;
  frames: number;
  bytesWritten: number;
  corrections: IssuedCorrectionRow[];
}

function validateSpec(spec: CrossPeriodSpec): asserts spec is CrossPeriodSpec {
  if (!spec || typeof spec !== "object") {
    throw new FormatError("CROSS_SPEC", "跨期更正规格必须是 JSON 对象");
  }
  checkDay(spec.day, "本期开册日");
  if (spec.tariff !== undefined) {
    checkInt(spec.tariff, 1, 50000, "本期每亩费率（分）");
  }
  if (spec.revision !== undefined && spec.revision !== 1 && spec.revision !== 2) {
    throw new FormatError("REVISION", "凭证帧版本只支持 1 或 2");
  }
  if (!Array.isArray(spec.corrections) || spec.corrections.length === 0) {
    throw new FormatError("CROSS_SPEC", "规格至少包含一张跨期更正");
  }
  const ids = new Set<string>();
  for (const [index, item] of spec.corrections.entries()) {
    const where = `第 ${index + 1} 张更正`;
    if (!item || typeof item !== "object") {
      throw new FormatError("CROSS_SPEC", where + "不是对象");
    }
    checkIdentity(item.correctionId, "更正凭证编号");
    checkIdentity(item.ticket, "原作业编号");
    checkIdentity(item.plot, "地块编号");
    checkInt(item.machine, 1, 0xffffffff, "原册机具号");
    checkDay(item.registeredDay, "本期登记日");
    checkInt(item.areaMilli, 1, 4000000, "面积（千分之一亩）");
    checkInt(item.minutes, 1, 1440, "作业分钟数");
    if (item.feeCents !== undefined) {
      checkInt(item.feeCents, 0, 200000000, "凭证金额（分）");
    }
    if (typeof item.reason !== "string" || item.reason.length === 0) {
      throw new FormatError("TEXT", where + "的更正原因不能为空");
    }
    if (ids.has(item.correctionId)) {
      throw new FormatError("CORRECTION_ID_EXISTS", `更正凭证编号重复：${item.correctionId}`);
    }
    ids.add(item.correctionId);
    fromHex(item.originProof, 32);
  }
}

/**
 * 签发端：以已封册的确定记录为唯一依据，把晚到更正写入后一期作业册。
 * 每个机具开一本本期册，帧顺序、封册证明与收件端规则在签发时即同样校验。
 */
export function issueCrossPeriod(registry: OriginRegistry, spec: CrossPeriodSpec): CrossIssueResult {
  validateSpec(spec);
  const revision = spec.revision ?? 2;
  const byMachine = new Map<number, CrossCorrectionInput[]>();
  for (const item of spec.corrections) {
    const list = byMachine.get(item.machine) ?? [];
    list.push(item);
    byMachine.set(item.machine, list);
  }

  const strict = new CrossPeriodRegister(registry);
  const bookParts: Uint8Array[] = [];
  const corrections: IssuedCorrectionRow[] = [];
  let frames = 0;

  for (const [machine, items] of [...byMachine].sort((a, b) => a[0] - b[0])) {
    const firstProof = fromHex(items[0]!.originProof, 32);
    const firstFind = registry.findCurrent(machine, firstProof, items[0]!.ticket);
    if (firstFind.outcome === "missing") {
      throw new FormatError("CROSS_SOURCE_MISSING", firstFind.reason);
    }
    if (firstFind.outcome === "ticket") {
      throw new FormatError("CROSS_ORIGIN_TICKET", firstFind.reason);
    }
    const originBook = firstFind.book;
    const shift = {
      kind: "shift" as const,
      station: originBook.station,
      day: spec.day,
      tariff: spec.tariff ?? originBook.tariff,
      operator: spec.operator ?? originBook.operator,
    };
    checkShift(shift);
    const issuer = new ShiftIssuer(machine, shift);
    const parts: Uint8Array[] = [issuer.start(revision)];
    frames++;
    let sequence = 2;
    const chainHead = new Map<string, number>();

    for (const item of items) {
      const proof = fromHex(item.originProof, 32);
      const found = registry.findCurrent(machine, proof, item.ticket);
      if (found.outcome === "missing") {
        throw new FormatError("CROSS_SOURCE_MISSING", found.reason);
      }
      if (found.outcome === "ticket") {
        throw new FormatError("CROSS_ORIGIN_TICKET", found.reason);
      }
      const { book, ticket } = found;
      const details = {
        plot: item.plot,
        operation: item.operation,
        areaMilli: item.areaMilli,
        minutes: item.minutes,
        feeCents: item.feeCents ?? applicableFee(
          { kind: "shift", station: book.station, day: book.day, tariff: book.tariff, operator: book.operator },
          { plot: item.plot, operation: item.operation, areaMilli: item.areaMilli, minutes: item.minutes, feeCents: 0 }),
        ...(item.note !== undefined ? { note: item.note } : {}),
      };
      checkDetails(details);
      if (item.feeCents !== undefined && item.feeCents !== details.feeCents) {
        throw new FormatError("TARIFF",
          `${item.correctionId}：调整金额 ${item.feeCents} 与原册费率换算值 ${details.feeCents} 不符`);
      }
      const key = `${machine}:${item.originProof.toLowerCase()}:${item.ticket}`;
      const previousSequence = chainHead.get(key) ?? 0;
      const record: LateCorrection = {
        kind: "late",
        correctionId: item.correctionId,
        originMachine: machine,
        originProof: proof,
        originStation: book.station,
        originDay: book.day,
        originTicket: item.ticket,
        originSequence: ticket.effectiveSequence,
        registeredDay: item.registeredDay,
        reason: item.reason,
        previousSequence,
        ...details,
      };
      const frame = issuer.write(record, revision);
      const decision = strict.apply(record, { machine, sequence, revision, span: { start: 0, end: frame.length } });
      if (decision.status === "rejected" || decision.status === "duplicate") {
        throw new FormatError(decision.code, `签发跨期更正被收件规则拒绝：${decision.reason}`);
      }
      parts.push(frame);
      frames++;
      chainHead.set(key, sequence);
      corrections.push({
        correctionId: item.correctionId, machine, sequence, previousSequence,
        originSequence: ticket.effectiveSequence, feeCents: record.feeCents,
        deltaCents: record.feeCents - ticket.feeCents, frameBytes: frame.length,
      });
      sequence++;
    }

    parts.push(issuer.seal(revision));
    frames++;
    bookParts.push(concatenate(parts));
  }

  const bytes = concatenate(bookParts);
  return { bytes, books: byMachine.size, frames, bytesWritten: bytes.length, corrections };
}

/** 产品入口的落盘版本：临时文件 + 链接，目标已存在时失败且不留临时成果。 */
export async function issueCrossPeriodFile(
  oldPaths: readonly string[],
  spec: CrossPeriodSpec,
  destination: string,
): Promise<CrossIssueResult & { file: string }> {
  const index = await loadOriginRegistry(oldPaths);
  const result = issueCrossPeriod(index.registry, spec);
  const work = await mkdtemp(join(dirname(destination), ".qzj-cross-"));
  const temp = join(work, "new-book");
  const stream = createWriteStream(temp, { flags: "wx", mode: 0o600 });
  const completion = finished(stream);
  void completion.catch(() => undefined);
  try {
    await once(stream, "open");
    stream.end(result.bytes);
    await completion;
    await link(temp, destination);
    return { ...result, file: destination };
  } finally {
    stream.destroy();
    await completion.catch(() => undefined);
    try {
      await unlink(temp);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    } finally {
      await rmdir(work);
    }
  }
}

/** 读取并解析更正规格 JSON。 */
export async function readCrossSpec(specPath: string): Promise<CrossPeriodSpec> {
  const text = await readFile(specPath, "utf8");
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new FormatError("CROSS_SPEC_JSON", "更正规格不是合法 JSON：" + (error instanceof Error ? error.message : "解析失败"));
  }
  return value as CrossPeriodSpec;
}
