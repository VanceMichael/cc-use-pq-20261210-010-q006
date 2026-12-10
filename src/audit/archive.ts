import { FormatError } from "../wire/bytes.js";
import type { Frame } from "../wire/frame.js";
import { StreamDecoder, type Span, type WireEvent } from "../wire/stream.js";
import { decodeRecord } from "../records/codec.js";
import { WorkRegister } from "../register/ledger.js";
import { CrossPeriodRegister, type CrossDecision } from "../register/crossRegister.js";
import type { OriginRegistry } from "../cross/origin.js";
import { ContinuityProof, MAX_ENTRIES_PER_SHIFT } from "./proof.js";

export const MAX_OPEN_SHIFTS = 32;

interface OpenShift {
  first: Span;
  expected: number;
  broken: boolean;
  proof: ContinuityProof;
  register: WorkRegister;
  optionalCount: number;
}
export interface Notice {
  kind: "notice";
  code: string;
  detail: string;
  span: Span;
  machine?: number;
  sequence?: number;
}
export interface ClosedShift {
  kind: "closed";
  machine: number;
  start: Span;
  seal: Span;
  proof: string;
  entries: number;
  optionalCount: number;
  bill: ReturnType<WorkRegister["summary"]>;
}
export type AuditEvent = Notice | ClosedShift | CrossDecision;

export interface ArchiveReaderOptions {
  /** 已封旧册索引；提供后跨期更正的旧引用可在办理当时被确认或驳回 */
  origins?: OriginRegistry;
}

function fault(code: string, detail: string, location: Span, frame?: Frame): Notice {
  return { kind: "notice", code, detail, span: location,
    ...(frame ? { machine: frame.header.machine, sequence: frame.header.sequence } : {}) };
}

export class ArchiveReader {
  readonly decoder = new StreamDecoder();
  /** 全流共享的跨期更正台账，负责去重与本期连续更正链 */
  readonly cross: CrossPeriodRegister;
  private readonly active = new Map<number, OpenShift>();
  private closed = false;

  constructor(options: ArchiveReaderOptions = {}) {
    this.cross = new CrossPeriodRegister(options.origins);
  }

  push(chunk: Uint8Array): AuditEvent[] {
    if (this.closed) {
      throw new FormatError("ENDED", "归档已完成读取");
    }
    return this.process(this.decoder.push(chunk));
  }

  finish(): AuditEvent[] {
    if (this.closed) {
      return [];
    }
    this.closed = true;
    const result = this.process(this.decoder.finish());
    for (const [machine, series] of this.active) {
      result.push({ kind: "notice", code: "UNSEALED", detail: "作业册缺少尾部封册凭证",
        span: series.first, machine, sequence: series.expected });
    }
    this.active.clear();
    return result;
  }

  private process(events: WireEvent[]): AuditEvent[] {
    const result: AuditEvent[] = [];
    for (const event of events) {
      if (event.kind === "notice") {
        if (event.machine !== undefined) {
          const affected = this.active.get(event.machine);
          if (affected) {
            affected.broken = true;
          }
        }
        result.push({ kind: "notice", code: event.code, detail: event.detail, span: event.location,
          ...(event.machine !== undefined ? { machine: event.machine, sequence: event.sequence } : {}) });
        continue;
      }
      result.push(...this.frame(event.value, event.location));
    }
    return result;
  }

  private frame(frame: Frame, span: Span): AuditEvent[] {
    const { machine, sequence } = frame.header;
    const state = this.active.get(machine);
    let data;
    try {
      data = decodeRecord(frame);
    } catch (error) {
      if (!(error instanceof FormatError)) throw error;
      if (state) {
        state.broken = true;
      }
      return [fault(error.code, error.message, span, frame)];
    }
    if (data.kind === "shift") {
      if (sequence !== 1) {
        if (state) {
          state.broken = true;
        }
        return [fault("SHIFT_SEQUENCE", "作业册须从第一张凭证开始", span, frame)];
      }
      if (!state && this.active.size >= MAX_OPEN_SHIFTS) {
        return [fault("SHIFT_LIMIT", "同时接收的未封作业册过多", span, frame)];
      }
      const proof = new ContinuityProof();
      proof.append(frame);
      this.active.set(machine, { first: span, expected: 2, broken: false, proof,
        register: new WorkRegister(data), optionalCount: 0 });
      return state ? [fault("DISPLACED_SHIFT", "前一册未完成，已从新作业册重新接收", state.first, frame)] : [];
    }
    if (!state) {
      return [fault("NO_SHIFT", "未找到相应设备的起始凭证", span, frame)];
    }
    if (data.kind === "seal") {
      this.active.delete(machine);
      if (state.broken || sequence !== state.expected || !state.proof.matches(data.count, data.proof)) {
        return [fault("SEAL_MISMATCH", "作业册不连续或封册证明不匹配，不计入账单", span, frame)];
      }
      return [{ kind: "closed", machine, start: state.first, seal: span, proof: Buffer.from(data.proof).toString("hex"),
        entries: data.count, optionalCount: state.optionalCount, bill: state.register.summary() }];
    }
    if (state.broken) {
      return [fault("ISOLATED", "所在作业册因前序来件不连续被隔离", span, frame)];
    }
    if (sequence !== state.expected || state.proof.count >= MAX_ENTRIES_PER_SHIFT) {
      state.broken = true;
      return [fault("SEQUENCE", "凭证序号不连续或单册条数超限", span, frame)];
    }
    const receipt = { sequence, revision: frame.header.revision, span };
    if (data.kind === "late") {
      const decision = this.cross.apply(data, { ...receipt, machine });
      state.expected++;
      state.proof.append(frame);
      if (decision.status === "rejected") {
        // 办理当时即拒绝该凭证：本册标记破损，封册时不再出具有效账单；
        // 结构化结论仍随事件流出，供跨期核对入口逐张说明原因。
        state.broken = true;
        return [decision, fault(decision.code, decision.reason, span, frame)];
      }
      return [decision];
    }
    try {
      if (data.kind === "job" || data.kind === "correction") {
        state.register.set(data, receipt);
      } else if (data.kind === "void") {
        state.register.cancel(data, receipt);
      } else {
        state.optionalCount++;
      }
    } catch (error) {
      if (!(error instanceof FormatError)) throw error;
      state.broken = true;
      return [fault(error.code, error.message, span, frame)];
    }
    state.expected++;
    state.proof.append(frame);
    return [];
  }
}
