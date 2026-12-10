import { createReadStream } from "node:fs";
import { ArchiveReader, type ClosedShift, type Notice } from "../audit/archive.js";
import { StreamDecoder, type Span, type WireEvent } from "../wire/stream.js";
import type { Frame } from "../wire/frame.js";
import { decodeRecord } from "../records/codec.js";
import type { EntryRecord, Operation } from "../records/model.js";
import { toHex } from "../wire/bytes.js";
import { byteChunks } from "../io/receive.js";

/** 原册中一张票的有限出处索引：只保存定位所需的序号、区间和当前有效字段。 */
export interface OriginTicket {
  ticket: string;
  openedSequence: number;
  openedSpan: Span;
  effectiveSequence: number;
  effectiveSpan: Span;
  /** 原册当前生效的作业/更正凭证解码结果（旧账实际生效版本） */
  record: EntryRecord;
  feeCents: number;
  plot: string;
  operation: Operation;
  areaMilli: number;
  minutes: number;
  note?: string;
  history: Array<{ sequence: number; kind: number; span: Span }>;
  voided: boolean;
  voidedSequence?: number;
  voidedSpan?: Span;
}

/** 一本已经封册验证的旧作业册的确定索引。 */
export interface OriginBook {
  machine: number;
  proofHex: string;
  proof: Uint8Array;
  station: string;
  day: number;
  tariff: number;
  operator: string;
  start: Span;
  seal: Span;
  tickets: Map<string, OriginTicket>;
}

export type OriginResolution =
  | { outcome: "current"; book: OriginBook; ticket: OriginTicket }
  | { outcome: "superseded"; book: OriginBook; ticket: OriginTicket; requestedSequence: number }
  | { outcome: "missing"; code: "CROSS_SOURCE_MISSING"; reason: string }
  | { outcome: "unknown"; code: "CROSS_ORIGIN_TICKET" | "CROSS_REF_UNCONFIRMED" | "CROSS_ORIGIN_ATTRIBUTE"; reason: string };

export interface OriginRefInput {
  originMachine: number;
  originProof: Uint8Array;
  originStation: string;
  originDay: number;
  originTicket: string;
  originSequence: number;
}

export interface OriginIndexResult {
  registry: OriginRegistry;
  books: OriginBook[];
  notices: Notice[];
}

function noticeFromWire(event: Extract<WireEvent, { kind: "notice" }>): Notice {
  return { kind: "notice", code: event.code, detail: event.detail, span: event.location,
    ...(event.machine !== undefined ? { machine: event.machine, sequence: event.sequence } : {}) };
}

/**
 * 原册索引：以封册哈希为键保存已验证旧册，以票号保存有效凭证链。
 * 索引只持有有限出处（设备、哈希、序号、字节区间和汇总字段），
 * 不保存原始帧字节，也不把原作业字节复制进任何跨期更正。
 */
export class OriginRegistry {
  private readonly books = new Map<string, OriginBook>();

  addBook(book: OriginBook): void {
    this.books.set(this.key(book.machine, book.proof), book);
  }

  getBook(machine: number, proof: Uint8Array): OriginBook | undefined {
    return this.books.get(this.key(machine, proof));
  }

  list(): OriginBook[] {
    return [...this.books.values()];
  }

  private key(machine: number, proof: Uint8Array): string {
    return `${machine}:${toHex(proof)}`;
  }

  /** 签发端使用：按封册证明与票号找到旧册当前生效凭证。 */
  findCurrent(machine: number, proof: Uint8Array, ticket: string):
      | { outcome: "found"; book: OriginBook; ticket: OriginTicket }
      | { outcome: "missing"; reason: string }
      | { outcome: "ticket"; book: OriginBook; reason: string } {
    const book = this.getBook(machine, proof);
    if (!book) {
      return { outcome: "missing", reason: `机具 ${machine} 的原册封册证明 ${toHex(proof).slice(0, 16)}… 不在已封依据中` };
    }
    const found = book.tickets.get(ticket);
    if (!found) {
      return { outcome: "ticket", book, reason: `原册 ${book.station}/${book.day} 中没有作业票号 ${ticket}` };
    }
    return { outcome: "found", book, ticket: found };
  }

  /** 收件端使用：核对来件声明的旧引用是否仍指向原册有效凭证。 */
  resolve(ref: OriginRefInput): OriginResolution {
    const book = this.getBook(ref.originMachine, ref.originProof);
    if (!book) {
      return { outcome: "missing", code: "CROSS_SOURCE_MISSING",
        reason: `找不到机具 ${ref.originMachine} 封册证明 ${toHex(ref.originProof).slice(0, 16)}… 对应的已封原册，原件缺失，登记待核` };
    }
    if (book.station !== ref.originStation || book.day !== ref.originDay) {
      return { outcome: "unknown", code: "CROSS_ORIGIN_ATTRIBUTE",
        reason: `更正声明原册归属 ${ref.originStation}/${ref.originDay}，与封册记录 ${book.station}/${book.day} 不一致` };
    }
    const ticket = book.tickets.get(ref.originTicket);
    if (!ticket) {
      return { outcome: "unknown", code: "CROSS_ORIGIN_TICKET",
        reason: `原册封册记录中不存在作业票号 ${ref.originTicket}，更正引用无法确认` };
    }
    if (ref.originSequence === ticket.effectiveSequence) {
      return { outcome: "current", book, ticket };
    }
    const prior = ticket.history.some(item => item.sequence === ref.originSequence);
    if (prior) {
      return { outcome: "superseded", book, ticket, requestedSequence: ref.originSequence };
    }
    return { outcome: "unknown", code: "CROSS_REF_UNCONFIRMED",
      reason: `原册票号 ${ref.originTicket} 没有序号 ${ref.originSequence} 的凭证；当前有效序号为 ${ticket.effectiveSequence}` };
  }
}

interface FrameInfo {
  frame: Frame;
  span: Span;
  record: ReturnType<typeof decodeRecord> | undefined;
}

/** 双读归档流：ArchiveReader 负责封册验证，StreamDecoder 负责补全票号链序号。 */
export class OriginIndexBuilder {
  private readonly audit = new ArchiveReader();
  private readonly wire = new StreamDecoder();
  private readonly frames: FrameInfo[] = [];
  private readonly closed: ClosedShift[] = [];
  private readonly notices: Notice[] = [];

  push(chunk: Uint8Array): void {
    for (const event of this.audit.push(chunk)) {
      if (event.kind === "closed") {
        this.closed.push(event);
      } else if (event.kind === "notice") {
        this.notices.push(event);
      }
    }
    for (const event of this.wire.push(chunk)) {
      if (event.kind === "frame") {
        let record: FrameInfo["record"];
        try {
          record = decodeRecord(event.value);
        } catch {
          record = undefined;
        }
        this.frames.push({ frame: event.value, span: event.location, record });
      } else {
        this.notices.push(noticeFromWire(event));
      }
    }
  }

  finish(): OriginIndexResult {
    for (const event of this.audit.finish()) {
      if (event.kind === "closed") {
        this.closed.push(event);
      } else if (event.kind === "notice") {
        this.notices.push(event);
      }
    }
    for (const event of this.wire.finish()) {
      if (event.kind === "frame") {
        let record: FrameInfo["record"];
        try {
          record = decodeRecord(event.value);
        } catch {
          record = undefined;
        }
        this.frames.push({ frame: event.value, span: event.location, record });
      } else {
        this.notices.push(noticeFromWire(event));
      }
    }
    const registry = new OriginRegistry();
    const books = this.closed.map(shift => this.buildBook(shift));
    for (const book of books) {
      registry.addBook(book);
    }
    return { registry, books, notices: this.notices };
  }

  private buildBook(shift: ClosedShift): OriginBook {
    const proof = Uint8Array.from(Buffer.from(shift.proof, "hex"));
    const inBook = this.frames.filter(info =>
      info.frame.header.machine === shift.machine &&
      info.span.start >= shift.start.start && info.span.end <= shift.seal.end);
    const historyByTicket = new Map<string, OriginTicket["history"]>();
    const effectiveRecordBySequence = new Map<number, EntryRecord>();
    for (const info of inBook) {
      const record = info.record;
      if (!record) {
        continue;
      }
      if (record.kind === "job" || record.kind === "correction") {
        const history = historyByTicket.get(record.ticket) ?? [];
        history.push({ sequence: info.frame.header.sequence, kind: info.frame.header.kind, span: info.span });
        historyByTicket.set(record.ticket, history);
        effectiveRecordBySequence.set(info.frame.header.sequence, record);
      } else if (record.kind === "void") {
        const history = historyByTicket.get(record.ticket) ?? [];
        history.push({ sequence: info.frame.header.sequence, kind: info.frame.header.kind, span: info.span });
        historyByTicket.set(record.ticket, history);
      }
    }
    const tickets = new Map<string, OriginTicket>();
    for (const row of shift.bill.tickets) {
      const effective = effectiveRecordBySequence.get(row.effective.sequence);
      const record: EntryRecord = effective ?? {
        kind: "correction", ticket: row.ticket, previousSequence: row.opened.sequence,
        reason: "", plot: row.plot, operation: row.operation, areaMilli: row.areaMilli,
        minutes: row.minutes, feeCents: row.feeCents, ...(row.note !== undefined ? { note: row.note } : {}),
      };
      tickets.set(row.ticket, {
        ticket: row.ticket,
        openedSequence: row.opened.sequence,
        openedSpan: row.opened.span,
        effectiveSequence: row.effective.sequence,
        effectiveSpan: row.effective.span,
        record,
        feeCents: row.feeCents,
        plot: row.plot,
        operation: row.operation,
        areaMilli: row.areaMilli,
        minutes: row.minutes,
        ...(row.note !== undefined ? { note: row.note } : {}),
        history: historyByTicket.get(row.ticket) ?? [],
        voided: Boolean(row.voided),
        ...(row.voided ? { voidedSequence: row.voided.sequence, voidedSpan: row.voided.span } : {}),
      });
    }
    return {
      machine: shift.machine,
      proofHex: shift.proof,
      proof,
      station: shift.bill.station,
      day: shift.bill.day,
      tariff: shift.bill.tariff,
      operator: shift.bill.operator,
      start: shift.start,
      seal: shift.seal,
      tickets,
    };
  }
}

export async function loadOriginRegistry(files: readonly string[]): Promise<OriginIndexResult> {
  const builder = new OriginIndexBuilder();
  for (const file of files) {
    const stream = createReadStream(file, { highWaterMark: 16384 });
    for await (const chunk of byteChunks(stream)) {
      builder.push(chunk);
    }
  }
  return builder.finish();
}

export function registryFromBytes(input: Uint8Array | readonly Uint8Array[]): OriginIndexResult {
  const builder = new OriginIndexBuilder();
  const parts = Array.isArray(input) ? input : [input];
  for (const part of parts) {
    builder.push(part);
  }
  return builder.finish();
}
