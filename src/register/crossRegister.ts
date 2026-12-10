import { applicableFee, type LateCorrection, type Operation } from "../records/model.js";
import { toHex } from "../wire/bytes.js";
import type { Span } from "../wire/stream.js";
import type { OriginRegistry } from "../cross/origin.js";

export type CrossStatus = "accepted" | "pending" | "rejected" | "duplicate";
export type CrossReviewState = "verified" | "pending" | "rejected" | "duplicate";

export interface CrossFrameMeta {
  machine: number;
  sequence: number;
  revision: number;
  span: Span;
}

export interface CrossAdjustmentView {
  plot: string;
  operation: Operation;
  areaMilli: number;
  minutes: number;
  feeCents: number;
  note?: string;
}

export interface CrossOriginView {
  machine: number;
  proof: string;
  station: string;
  day: number;
  ticket: string;
  sequence: number;
  currentSequence?: number;
  sourceSpan?: Span;
  effectiveFeeCents?: number;
}

export interface CrossReview {
  state: CrossReviewState;
  label: string;
  day: number;
}

/** 收件端办理一张本期跨期更正时的逐凭证结论（审核情况）。 */
export interface CrossDecision {
  kind: "cross-decision";
  machine: number;
  sequence: number;
  span: Span;
  correctionId: string;
  status: CrossStatus;
  code: string;
  reason: string;
  registeredDay: number;
  adjustment: CrossAdjustmentView;
  origin: CrossOriginView;
  previousSequence: number;
  /** 办理后该原作业在本期更正链上的链头序号 */
  chainHead: number;
  /** 相对原册有效费额的实际差额（分，正为追加，负为扣减） */
  deltaCents: number;
  review: CrossReview;
}

export interface CrossChainRow {
  key: string;
  machine: number;
  originMachine: number;
  proof: string;
  ticket: string;
  correctionId: string;
  sequence: number;
  deltaCents: number;
}

export interface CrossBillSummary {
  received: number;
  accepted: number;
  pending: number;
  rejected: number;
  duplicate: number;
  chainCount: number;
  adjustedChains: number;
  addCents: number;
  deductCents: number;
  netCents: number;
  rows: CrossChainRow[];
}

export function crossChainKey(record: Pick<LateCorrection, "originMachine" | "originProof" | "originTicket">): string {
  return `${record.originMachine}:${toHex(record.originProof)}:${record.originTicket}`;
}

function adjustmentView(record: LateCorrection): CrossAdjustmentView {
  return {
    plot: record.plot,
    operation: record.operation,
    areaMilli: record.areaMilli,
    minutes: record.minutes,
    feeCents: record.feeCents,
    ...(record.note !== undefined ? { note: record.note } : {}),
  };
}

function fingerprint(record: LateCorrection): string {
  return JSON.stringify([
    record.correctionId, record.originMachine, toHex(record.originProof),
    record.originStation, record.originDay, record.originTicket, record.originSequence,
    record.registeredDay, record.reason, record.previousSequence,
    record.plot, record.operation, record.areaMilli, record.minutes, record.feeCents,
    record.note ?? null,
  ]);
}

function reviewOf(state: CrossReviewState, day: number): CrossReview {
  const label = state === "verified" ? "已核"
    : state === "pending" ? "待核"
      : state === "rejected" ? "驳回" : "重复受理";
  return { state, label, day };
}

/**
 * 跨期更正办理台账：在本期作业册的顺序之上执行
 * 机具归属、旧册封册引用、范围/费率、本期连续更正链和来件去重规则。
 * 业务规则违例以 rejected 结论在办理当时返回，而不是只留到最终报表。
 */
export class CrossPeriodRegister {
  readonly decisions: CrossDecision[] = [];
  private readonly seen = new Map<string, { decision: CrossDecision; fingerprint: string }>();
  private readonly heads = new Map<string, number>();
  private readonly latest = new Map<string, CrossChainRow>();
  private readonly counts = { received: 0, accepted: 0, pending: 0, rejected: 0, duplicate: 0 };

  constructor(private readonly origins?: OriginRegistry) {}

  apply(record: LateCorrection, meta: CrossFrameMeta): CrossDecision {
    this.counts.received++;
    const proofHex = toHex(record.originProof);
    const origin: CrossOriginView = {
      machine: record.originMachine, proof: proofHex, station: record.originStation,
      day: record.originDay, ticket: record.originTicket, sequence: record.originSequence,
    };
    const base: Omit<CrossDecision, "status" | "code" | "reason" | "chainHead" | "deltaCents" | "review"> = {
      kind: "cross-decision",
      machine: meta.machine, sequence: meta.sequence, span: meta.span,
      correctionId: record.correctionId, registeredDay: record.registeredDay,
      adjustment: adjustmentView(record), origin, previousSequence: record.previousSequence,
    };
    const key = crossChainKey(record);
    const head = this.heads.get(key) ?? 0;

    const prior = this.seen.get(record.correctionId);
    if (prior) {
      if (prior.fingerprint === fingerprint(record)) {
        this.counts.duplicate++;
        const decision: CrossDecision = {
          ...base, status: "duplicate", code: "CROSS_DUPLICATE", chainHead: head,
          deltaCents: prior.decision.deltaCents,
          reason: `同一份晚到更正 ${record.correctionId} 已在本期序号 ${prior.decision.sequence} 办理，重复来件不产生差额`,
          review: reviewOf("duplicate", record.registeredDay),
        };
        this.decisions.push(decision);
        return decision;
      }
      return this.reject(base, head, "CROSS_ID_CONFLICT",
        `更正凭证编号 ${record.correctionId} 被不同内容的更正复用`);
    }

    if (meta.machine !== record.originMachine) {
      return this.reject(base, head, "CROSS_MACHINE_MISMATCH",
        `本期作业册属于机具 ${meta.machine}，更正归属原册机具 ${record.originMachine}；不能仅凭相同票号把差额记到另一台机具`);
    }

    if (record.previousSequence !== head) {
      return this.reject(base, head, "CROSS_CHAIN_STALE",
        `新期连续更正引用过时：${record.correctionId} 声明前序序号 ${record.previousSequence}，` +
        `当前链头为 ${head}（首张跨期更正 previousSequence 应为 0，其后必须指向最近一张有效更正）`);
    }

    const resolution = this.origins
      ? this.origins.resolve(record)
      : { outcome: "missing" as const, code: "CROSS_SOURCE_MISSING" as const,
          reason: "未随本期册提供原册封册索引，对应原件缺失，登记为待核" };

    if (resolution.outcome === "missing") {
      const decision: CrossDecision = {
        ...base, status: "pending", code: resolution.code, chainHead: meta.sequence, deltaCents: 0,
        reason: resolution.reason, review: reviewOf("pending", record.registeredDay),
      };
      this.heads.set(key, meta.sequence);
      this.seen.set(record.correctionId, { decision, fingerprint: fingerprint(record) });
      this.counts.pending++;
      this.decisions.push(decision);
      return decision;
    }

    if (resolution.outcome !== "current") {
      if (resolution.outcome === "superseded") {
        return this.reject(base, head, "CROSS_REF_SUPERSEDED",
          `引用的原有效凭证序号 ${resolution.requestedSequence} 已被同票号序号 ${resolution.ticket.effectiveSequence} 的后续更正取代，不能作为本期差额依据`);
      }
      return this.reject(base, head, resolution.code, resolution.reason);
    }

    const { book, ticket } = resolution;
    origin.currentSequence = ticket.effectiveSequence;
    origin.sourceSpan = ticket.effectiveSpan;
    origin.effectiveFeeCents = ticket.feeCents;

    if (record.plot !== ticket.plot || record.operation !== ticket.operation) {
      return this.reject(base, head, "CROSS_SCOPE",
        `跨期更正不能改变原作业归属：原作业为 ${ticket.plot}/${ticket.operation}，来件为 ${record.plot}/${record.operation}`);
    }

    const expectedFee = applicableFee(
      { kind: "shift", station: book.station, day: book.day, tariff: book.tariff, operator: book.operator },
      record);
    if (record.feeCents !== expectedFee) {
      return this.reject(base, head, "CROSS_TARIFF",
        `调整费额 ${record.feeCents} 分与原册费率 ${book.tariff} 分/亩按面积 ${record.areaMilli}/1000 亩换算的 ${expectedFee} 分不符`);
    }

    const deltaCents = record.feeCents - ticket.feeCents;
    const reason = deltaCents === 0
      ? "核对通过：调整后费额与原有效凭证一致，实际差额为 0"
      : deltaCents < 0
        ? `核对通过：原已付 ${ticket.feeCents} 分，本次扣减 ${-deltaCents} 分，新期只计差额`
        : `核对通过：原已付 ${ticket.feeCents} 分，本次追加 ${deltaCents} 分，新期只计差额`;
    const decision: CrossDecision = {
      ...base, status: "accepted", code: "OK", chainHead: meta.sequence, deltaCents,
      reason, review: reviewOf("verified", record.registeredDay),
    };
    this.heads.set(key, meta.sequence);
    this.seen.set(record.correctionId, { decision, fingerprint: fingerprint(record) });
    this.latest.set(key, {
      key, machine: meta.machine, originMachine: record.originMachine, proof: proofHex,
      ticket: record.originTicket, correctionId: record.correctionId,
      sequence: meta.sequence, deltaCents,
    });
    this.counts.accepted++;
    this.decisions.push(decision);
    return decision;
  }

  private reject(base: Omit<CrossDecision, "status" | "code" | "reason" | "chainHead" | "deltaCents" | "review">,
                 head: number, code: string, reason: string): CrossDecision {
    const decision: CrossDecision = {
      ...base, kind: "cross-decision", status: "rejected", code, reason,
      chainHead: head, deltaCents: 0, review: reviewOf("rejected", base.registeredDay),
    };
    this.counts.rejected++;
    this.decisions.push(decision);
    return decision;
  }

  summary(): CrossBillSummary {
    const rows = [...this.latest.values()].sort((a, b) =>
      a.machine - b.machine || a.ticket.localeCompare(b.ticket, "en") || a.proof.localeCompare(b.proof));
    let addCents = 0;
    let deductCents = 0;
    for (const row of rows) {
      if (row.deltaCents > 0) {
        addCents += row.deltaCents;
      } else if (row.deltaCents < 0) {
        deductCents -= row.deltaCents;
      }
    }
    return {
      ...this.counts,
      chainCount: this.heads.size,
      adjustedChains: rows.length,
      addCents,
      deductCents,
      netCents: addCents - deductCents,
      rows,
    };
  }
}
