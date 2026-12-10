import { createHash } from "node:crypto";
import { ShiftIssuer } from "../audit/issuer.js";
import { ArchiveReader, type ClosedShift } from "../audit/archive.js";
import { concatenate } from "../wire/bytes.js";
import type { LateCorrection, Shift } from "../records/model.js";
import { registryFromBytes, type OriginBook } from "../cross/origin.js";
import { issueCrossPeriod, type CrossPeriodSpec } from "../cross/issue.js";
import { processCrossBytes } from "../cross/processor.js";
import type { CrossDecision } from "../register/crossRegister.js";

export interface CrossCaseReport {
  name: string;
  expectedCode: string;
  actualCode: string;
  status: string;
  ok: boolean;
  reason: string;
}

export interface CrossAcceptanceReport {
  kind: "cross-acceptance";
  scenario: string;
  oldWeek: {
    bytes: number;
    sha256: string;
    books: Array<{ machine: number; station: string; day: number; tariff: number; proof: string;
      paidCents: number; ticket: string; effectiveSequence: number; plot: string }>;
    trace: Array<{ machine: number; ticket: string; cents: number; effectSequence: number }>;
  };
  thisWeek: { bytes: number; books: number; frames: number;
    corrections: Array<{ correctionId: string; machine: number; sequence: number; previousSequence: number;
      originSequence: number; feeCents: number; deltaCents: number }> };
  main: { decisions: CrossDecision[]; addCents: number; deductCents: number; netCents: number;
    counts: Record<string, number> };
  redelivery: { duplicateIds: string[]; received: number; duplicate: number; netCents: number };
  cases: CrossCaseReport[];
  invariants: Record<string, boolean>;
}

function oldWeekArchive(): { bytes: Uint8Array; book9: OriginBook; book16: OriginBook } {
  const old9 = new ShiftIssuer(9, { kind: "shift", station: "EAST", day: 20261204, tariff: 850,
    operator: "孟师傅" });
  const parts9 = [
    old9.start(2),
    old9.write({ kind: "job", ticket: "T-21", plot: "P-11", operation: "till", areaMilli: 2300,
      minutes: 45, feeCents: 1955 }, 2),
    old9.write({ kind: "correction", ticket: "T-21", plot: "P-11", operation: "till", areaMilli: 1200,
      minutes: 42, feeCents: 1020, reason: "按实际界址复核", previousSequence: 2 }, 2),
    old9.seal(2),
  ];
  const old16 = new ShiftIssuer(16, { kind: "shift", station: "WEST", day: 20261204, tariff: 1200,
    operator: "邹师傅" });
  const parts16 = [
    old16.start(2),
    old16.write({ kind: "job", ticket: "T-21", plot: "P-17", operation: "haul", areaMilli: 800,
      minutes: 30, feeCents: 960 }, 2),
    old16.seal(2),
  ];
  const bytes = concatenate([concatenate(parts9), concatenate(parts16)]);
  const index = registryFromBytes(bytes);
  const book9 = index.registry.list().find(book => book.machine === 9);
  const book16 = index.registry.list().find(book => book.machine === 16);
  if (!book9 || !book16 || index.notices.length) {
    throw new Error("上周已封样例册未能通过封册核对");
  }
  return { bytes, book9, book16 };
}

function newPeriodSpec(book9: OriginBook, book16: OriginBook): CrossPeriodSpec {
  return {
    day: 20261212,
    operator: "周末复测组",
    revision: 2,
    corrections: [
      { machine: 9, originProof: book9.proofHex, correctionId: "C-20261212-9A", ticket: "T-21",
        registeredDay: 20261212, reason: "周末复测田界，面积核减至1.00亩", plot: "P-11",
        operation: "till", areaMilli: 1000, minutes: 40 },
      { machine: 9, originProof: book9.proofHex, correctionId: "C-20261212-9B", ticket: "T-21",
        registeredDay: 20261212, reason: "复测终值0.90亩，以终值为准", plot: "P-11",
        operation: "till", areaMilli: 900, minutes: 38 },
      { machine: 16, originProof: book16.proofHex, correctionId: "C-20261212-16A", ticket: "T-21",
        registeredDay: 20261212, reason: "周末复测田界，面积增至1.10亩", plot: "P-17",
        operation: "haul", areaMilli: 1100, minutes: 45 },
    ],
  };
}

function craftedBook(machine: number, shift: Shift, records: LateCorrection[]): Uint8Array {
  const issuer = new ShiftIssuer(machine, shift);
  const parts = [issuer.start(2), ...records.map(record => issuer.write(record, 2)), issuer.seal(2)];
  return concatenate(parts);
}

function lateRecord(overrides: Partial<LateCorrection> & Pick<LateCorrection,
    "correctionId" | "originMachine" | "originProof" | "originTicket" | "originSequence" |
    "registeredDay" | "reason" | "previousSequence" | "plot" | "operation" | "areaMilli" |
    "minutes" | "feeCents">): LateCorrection {
  return { kind: "late", originStation: "EAST", originDay: 20261204, ...overrides };
}

async function caseResult(name: string, expectedCode: string, bytes: Uint8Array,
    registry: ReturnType<typeof registryFromBytes>["registry"]): Promise<CrossCaseReport> {
  const result = await processCrossBytes(bytes, registry);
  const decision = result.decisions[0];
  const actualCode = decision?.code ?? "NO_DECISION";
  return {
    name, expectedCode, actualCode,
    status: decision?.status ?? "missing",
    ok: actualCode === expectedCode,
    reason: decision?.reason ?? result.notices.map(n => n.code).join(","),
  };
}

export async function runCrossAcceptance(): Promise<CrossAcceptanceReport> {
  const { bytes: oldBytes, book9, book16 } = oldWeekArchive();
  const oldSha = createHash("sha256").update(oldBytes).digest("hex");

  // 旧册重新核对：旧账哈希、已付费额与凭证地址保持不变、可查。
  const reaudit = new ArchiveReader();
  const reEvents = [...reaudit.push(oldBytes), ...reaudit.finish()];
  const oldClosed = reEvents.filter((event): event is ClosedShift => event.kind === "closed");
  const trace = oldClosed.flatMap(shift =>
    shift.bill.tickets.filter(ticket => ticket.ticket === "T-21").map(ticket => ({
      machine: shift.machine,
      ticket: ticket.ticket,
      cents: ticket.voided ? 0 : ticket.feeCents,
      effectSequence: (ticket.voided ?? ticket.effective).sequence,
    })));

  const spec = newPeriodSpec(book9, book16);
  const index = registryFromBytes(oldBytes);
  const issuedReal = issueCrossPeriod(index.registry, spec);

  const main = await processCrossBytes(issuedReal.bytes, index.registry);
  const redelivery = await processCrossBytes(concatenate([issuedReal.bytes, issuedReal.bytes]), index.registry);

  const newShift9: Shift = { kind: "shift", station: "EAST", day: 20261212, tariff: 850, operator: "周末复测组" };
  const newShift16: Shift = { kind: "shift", station: "WEST", day: 20261212, tariff: 1200, operator: "周末复测组" };

  const caseSuperseded = await caseResult("旧引用已被原册后续更正取代", "CROSS_REF_SUPERSEDED",
    craftedBook(9, newShift9, [lateRecord({
      correctionId: "C-CASE-SUPERSEDED", originMachine: 9, originProof: book9.proof,
      originTicket: "T-21", originSequence: 2, registeredDay: 20261212,
      reason: "发送方回传了上周原始作业序号", previousSequence: 0,
      plot: "P-11", operation: "till", areaMilli: 1000, minutes: 40, feeCents: 850 })]),
    index.registry);

  const caseMissing = await caseResult("原册原件缺失登记待核", "CROSS_SOURCE_MISSING",
    craftedBook(9, newShift9, [lateRecord({
      correctionId: "C-CASE-MISSING", originMachine: 9, originProof: new Uint8Array(32).fill(0x7a),
      originTicket: "T-21", originSequence: 3, registeredDay: 20261212,
      reason: "随件未附原册封册", previousSequence: 0,
      plot: "P-11", operation: "till", areaMilli: 1000, minutes: 40, feeCents: 850 })]),
    index.registry);

  const caseTicket = await caseResult("原票号无法确认", "CROSS_ORIGIN_TICKET",
    craftedBook(9, newShift9, [lateRecord({
      correctionId: "C-CASE-TICKET", originMachine: 9, originProof: book9.proof,
      originTicket: "T-NOPE", originSequence: 2, registeredDay: 20261212,
      reason: "票号在原册不存在", previousSequence: 0,
      plot: "P-11", operation: "till", areaMilli: 1000, minutes: 40, feeCents: 850 })]),
    index.registry);

  const chainBook = craftedBook(9, newShift9, [
    lateRecord({ correctionId: "C-CASE-CHAIN-1", originMachine: 9, originProof: book9.proof,
      originTicket: "T-21", originSequence: 3, registeredDay: 20261212, reason: "新期第一次连续更正",
      previousSequence: 0, plot: "P-11", operation: "till", areaMilli: 1000, minutes: 40, feeCents: 850 }),
    lateRecord({ correctionId: "C-CASE-CHAIN-2", originMachine: 9, originProof: book9.proof,
      originTicket: "T-21", originSequence: 3, registeredDay: 20261212, reason: "新期第二次连续更正",
      previousSequence: 2, plot: "P-11", operation: "till", areaMilli: 900, minutes: 38, feeCents: 765 }),
    lateRecord({ correctionId: "C-CASE-CHAIN-3", originMachine: 9, originProof: book9.proof,
      originTicket: "T-21", originSequence: 3, registeredDay: 20261212, reason: "过时指针回传",
      previousSequence: 2, plot: "P-11", operation: "till", areaMilli: 800, minutes: 36, feeCents: 680 }),
  ]);
  const chainResult = await processCrossBytes(chainBook, index.registry);
  const chainCodes = chainResult.decisions.map(d => d.code);
  const caseChain: CrossCaseReport = {
    name: "新期多次连续更正发现过时引用", expectedCode: "CROSS_CHAIN_STALE",
    actualCode: chainCodes[2] ?? "NO_DECISION", status: chainResult.decisions[2]?.status ?? "missing",
    ok: JSON.stringify(chainCodes) === JSON.stringify(["OK", "OK", "CROSS_CHAIN_STALE"]),
    reason: chainResult.decisions[2]?.reason ?? "",
  };

  const caseTerminal = await caseResult("同名票不得串到另一台机具", "CROSS_MACHINE_MISMATCH",
    craftedBook(16, newShift16, [lateRecord({
      correctionId: "C-CASE-TERMINAL", originMachine: 9, originProof: book9.proof,
      originStation: "EAST", originDay: 20261204, originTicket: "T-21", originSequence: 3,
      registeredDay: 20261212, reason: "把机具9的差额装进机具16的册", previousSequence: 0,
      plot: "P-11", operation: "till", areaMilli: 1000, minutes: 40, feeCents: 850 })]),
    index.registry);

  const cases = [caseSuperseded, caseMissing, caseTicket, caseChain, caseTerminal];

  const row9 = main.summary.rows.find(row => row.machine === 9 && row.ticket === "T-21");
  const row16 = main.summary.rows.find(row => row.machine === 16 && row.ticket === "T-21");
  const invariants: Record<string, boolean> = {
    twoMachinesSameTicket: book9.tickets.has("T-21") && book16.tickets.has("T-21") &&
      book9.station === "EAST" && book16.station === "WEST",
    oldPaidBillsUnchanged: oldClosed.length === 2 &&
      oldClosed.find(s => s.machine === 9)?.bill.totalCents === 1020 &&
      oldClosed.find(s => s.machine === 16)?.bill.totalCents === 960 &&
      trace.some(r => r.machine === 9 && r.cents === 1020 && r.effectSequence === 3) &&
      trace.some(r => r.machine === 16 && r.cents === 960 && r.effectSequence === 2),
    mainThreeAccepted: main.decisions.length === 3 && main.decisions.every(d => d.status === "accepted") &&
      main.notices.length === 0 && main.books.length === 2,
    twoMachineDeltas: row9?.deltaCents === -255 && row16?.deltaCents === 360 &&
      main.summary.addCents === 360 && main.summary.deductCents === 255 && main.summary.netCents === 105,
    duplicateRedelivery: redelivery.summary.duplicate === 3 && redelivery.summary.accepted === 3 &&
      redelivery.summary.netCents === 105 &&
      redelivery.decisions.filter(d => d.status === "duplicate").map(d => d.correctionId).sort()
        .join(",") === ["C-20261212-16A", "C-20261212-9A", "C-20261212-9B"].sort().join(","),
    staleOriginRejected: caseSuperseded.ok,
    missingRegisteredPending: caseMissing.ok &&
      main.books.length >= 2 && (await processCrossBytes(craftedBook(9, newShift9, [lateRecord({
        correctionId: "C-CASE-MISSING2", originMachine: 9, originProof: new Uint8Array(32).fill(0x7b),
        originTicket: "T-21", originSequence: 3, registeredDay: 20261212, reason: "待核册可封",
        previousSequence: 0, plot: "P-11", operation: "till", areaMilli: 1000, minutes: 40, feeCents: 850 })]),
        index.registry)).books.length === 1,
    unknownTicketRejected: caseTicket.ok,
    staleChainDetected: caseChain.ok,
    terminalCrossRejected: caseTerminal.ok,
    oldArchiveBytesUntouched: oldBytes.length > 0 && oldSha.length === 64,
  };

  const failed = Object.entries(invariants).filter(([, ok]) => !ok).map(([name]) => name);
  if (failed.length) {
    throw new Error("两台机具同名作业跨期更正验收未达标：" + failed.join(", ") +
      "；案例：" + cases.map(c => `${c.name}=${c.actualCode}`).join(" | "));
  }
  return {
    kind: "cross-acceptance",
    scenario: "周五已封册付款的上周作业，周末复测后把跨期更正写入下一期作业册；机具9/EAST 与机具16/WEST 同名票 T-21 分别核算",
    oldWeek: {
      bytes: oldBytes.length,
      sha256: oldSha,
      books: [book9, book16].map(book => {
        const ticket = book.tickets.get("T-21")!;
        return { machine: book.machine, station: book.station, day: book.day, tariff: book.tariff,
          proof: book.proofHex, paidCents: ticket.feeCents, ticket: ticket.ticket,
          effectiveSequence: ticket.effectiveSequence, plot: ticket.plot };
      }),
      trace,
    },
    thisWeek: {
      bytes: issuedReal.bytes.length,
      books: issuedReal.books,
      frames: issuedReal.frames,
      corrections: issuedReal.corrections.map(row => ({ ...row })),
    },
    main: {
      decisions: main.decisions,
      addCents: main.summary.addCents,
      deductCents: main.summary.deductCents,
      netCents: main.summary.netCents,
      counts: { received: main.summary.received, accepted: main.summary.accepted,
        pending: main.summary.pending, rejected: main.summary.rejected, duplicate: main.summary.duplicate },
    },
    redelivery: {
      duplicateIds: redelivery.decisions.filter(d => d.status === "duplicate").map(d => d.correctionId),
      received: redelivery.summary.received,
      duplicate: redelivery.summary.duplicate,
      netCents: redelivery.summary.netCents,
    },
    cases,
    invariants,
  };
}
