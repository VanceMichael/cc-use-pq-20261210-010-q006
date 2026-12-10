import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ShiftIssuer } from "../dist/audit/issuer.js";
import { ArchiveReader } from "../dist/audit/archive.js";
import { concatenate } from "../dist/wire/bytes.js";
import { StreamDecoder } from "../dist/wire/stream.js";
import { issue, decodeRecord } from "../dist/records/codec.js";
import { issueCrossPeriod } from "../dist/cross/issue.js";
import { processCrossBytes } from "../dist/cross/processor.js";
import { registryFromBytes, OriginRegistry } from "../dist/cross/origin.js";
import { CrossPeriodRegister } from "../dist/register/crossRegister.js";
import { runCrossAcceptance } from "../dist/demo/crossScenario.js";
import { recode } from "../dist/io/recode.js";

const OLD_DAY = 20261204;
const NEW_DAY = 20261212;

async function sandbox(run) {
  const folder = await mkdtemp(join(tmpdir(), "qzj-cross-test-"));
  try {
    await run(folder);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

function cli(...args) {
  const output = spawnSync(process.execPath, ["dist/cli.js", ...args], { encoding: "utf8" });
  const rows = output.stdout.trim() ? output.stdout.trim().split("\n").map(line => JSON.parse(line)) : [];
  return { status: output.status, rows, stderr: output.stderr };
}

function decodeOneFrame(bytes) {
  const decoder = new StreamDecoder();
  const events = decoder.push(bytes);
  decoder.finish();
  const wire = events.find(event => event.kind === "frame");
  assert.ok(wire, "应解出完整帧");
  return wire.value;
}

function oldArchive() {
  const old9 = new ShiftIssuer(9, { kind: "shift", station: "EAST", day: OLD_DAY, tariff: 850, operator: "孟师傅" });
  const book9 = [
    old9.start(2),
    old9.write({ kind: "job", ticket: "T-21", plot: "P-11", operation: "till", areaMilli: 2300,
      minutes: 45, feeCents: 1955 }, 2),
    old9.write({ kind: "correction", ticket: "T-21", plot: "P-11", operation: "till", areaMilli: 1200,
      minutes: 42, feeCents: 1020, reason: "按实际界址复核", previousSequence: 2 }, 2),
    old9.seal(2),
  ];
  const old16 = new ShiftIssuer(16, { kind: "shift", station: "WEST", day: OLD_DAY, tariff: 1200, operator: "邹师傅" });
  const book16 = [
    old16.start(2),
    old16.write({ kind: "job", ticket: "T-21", plot: "P-17", operation: "haul", areaMilli: 800,
      minutes: 30, feeCents: 960 }, 2),
    old16.seal(2),
  ];
  const bytes = concatenate([concatenate(book9), concatenate(book16)]);
  const index = registryFromBytes(bytes);
  const book9Index = index.registry.list().find(b => b.machine === 9);
  const book16Index = index.registry.list().find(b => b.machine === 16);
  return { bytes, index, book9: book9Index, book16: book16Index };
}

function specFor(book9, book16) {
  return {
    day: NEW_DAY,
    operator: "周末复测组",
    revision: 2,
    corrections: [
      { machine: 9, originProof: book9.proofHex, correctionId: "C-9-A", ticket: "T-21",
        registeredDay: NEW_DAY, reason: "复测核减至1.00亩", plot: "P-11", operation: "till",
        areaMilli: 1000, minutes: 40 },
      { machine: 9, originProof: book9.proofHex, correctionId: "C-9-B", ticket: "T-21",
        registeredDay: NEW_DAY, reason: "复测终值0.90亩", plot: "P-11", operation: "till",
        areaMilli: 900, minutes: 38 },
      { machine: 16, originProof: book16.proofHex, correctionId: "C-16-A", ticket: "T-21",
        registeredDay: NEW_DAY, reason: "复测增至1.10亩", plot: "P-17", operation: "haul",
        areaMilli: 1100, minutes: 45 },
    ],
  };
}

function late(overrides = {}) {
  return {
    kind: "late", correctionId: "C-X", originMachine: 9,
    originProof: new Uint8Array(32).fill(1), originStation: "EAST", originDay: OLD_DAY,
    originTicket: "T-21", originSequence: 3, registeredDay: NEW_DAY, reason: "复测",
    previousSequence: 0, plot: "P-11", operation: "till", areaMilli: 1000, minutes: 40,
    feeCents: 850, ...overrides,
  };
}

function craftBook(machine, shift, records) {
  const issuer = new ShiftIssuer(machine, shift);
  return concatenate([issuer.start(2), ...records.map(r => issuer.write(r, 2)), issuer.seal(2)]);
}

const newShift9 = { kind: "shift", station: "EAST", day: NEW_DAY, tariff: 850, operator: "周末复测组" };
const newShift16 = { kind: "shift", station: "WEST", day: NEW_DAY, tariff: 1200, operator: "周末复测组" };

test("跨期更正帧独立成类，存储只含本次字段与有限出处", () => {
  const record = late({ correctionId: "C-WIRE-1", note: "田界以复测桩为准" });
  const frame = issue(record, 9, 2, 2);
  const wire = decodeOneFrame(frame);
  assert.equal(wire.header.kind, 6);
  const parsed = decodeRecord(wire);
  assert.equal(parsed.kind, "late");
  assert.equal(parsed.correctionId, "C-WIRE-1");
  assert.equal(parsed.originSequence, 3);
  assert.equal(parsed.registeredDay, NEW_DAY);
  assert.equal(parsed.note, "田界以复测桩为准");
  assert.equal(parsed.originProof.length, 32);
  assert.ok(frame.length < 520, `帧长 ${frame.length} 超出紧凑预期`);

  const legacy = issue(late({ correctionId: "C-WIRE-2", areaMilli: 1000 }), 9, 2, 1);
  const legacyParsed = decodeRecord(decodeOneFrame(legacy));
  assert.equal(legacyParsed.kind, "late");
  assert.equal(legacyParsed.areaMilli, 1000);

  const bigOrigin = new ShiftIssuer(9, newShift9);
  const bigContent = Uint8Array.from({ length: 4000 }, (_, i) => (17 * i + 11) % 251);
  const bigBook = concatenate([bigOrigin.start(2),
    bigOrigin.write({ kind: "unlisted", code: 141, content: bigContent }, 2),
    bigOrigin.seal(2)]);
  const bigIndex = registryFromBytes(bigBook);
  const bigProof = bigIndex.registry.list()[0].proof;
  const compact = issue(late({ correctionId: "C-COMPACT", originProof: bigProof }), 9, 2, 2);
  assert.ok(bigBook.length > 4000);
  assert.ok(compact.length < 520);
});

test("两台机具同名作业的跨期验收报告满足全部条款", async () => {
  const report = await runCrossAcceptance();
  for (const [name, ok] of Object.entries(report.invariants)) {
    assert.ok(ok, "验收项未通过：" + name);
  }
  assert.equal(report.oldWeek.books[0].machine, 9);
  assert.equal(report.oldWeek.books[0].paidCents, 1020);
  assert.equal(report.oldWeek.books[1].machine, 16);
  assert.equal(report.oldWeek.books[1].paidCents, 960);
  assert.equal(report.main.addCents, 360);
  assert.equal(report.main.deductCents, 255);
  assert.equal(report.main.netCents, 105);
  assert.equal(report.redelivery.duplicate, 3);
  assert.ok(report.cases.every(c => c.ok));
});

test("签发端以封册记录为依据建下期册，收件端只计实际差额", async () => {
  const old = oldArchive();
  const spec = specFor(old.book9, old.book16);
  const issued = issueCrossPeriod(old.index.registry, spec);
  assert.equal(issued.books, 2);
  assert.deepEqual(issued.corrections.map(r => r.deltaCents), [-170, -255, 360]);
  assert.deepEqual(issued.corrections.map(r => r.sequence), [2, 3, 2]);
  assert.deepEqual(issued.corrections.map(r => r.previousSequence), [0, 2, 0]);

  const result = await processCrossBytes(issued.bytes, old.index.registry);
  assert.equal(result.notices.length, 0);
  assert.equal(result.books.length, 2);
  assert.deepEqual(result.decisions.map(d => d.code), ["OK", "OK", "OK"]);
  assert.deepEqual(result.decisions.map(d => d.status), ["accepted", "accepted", "accepted"]);
  assert.equal(result.summary.addCents, 360);
  assert.equal(result.summary.deductCents, 255);
  assert.equal(result.summary.netCents, 105);
  const row9 = result.summary.rows.find(r => r.machine === 9);
  const row16 = result.summary.rows.find(r => r.machine === 16);
  assert.equal(row9.deltaCents, -255);
  assert.equal(row16.deltaCents, 360);
  const second = result.decisions[1];
  assert.equal(second.registeredDay, NEW_DAY);
  assert.equal(second.adjustment.areaMilli, 900);
  assert.equal(second.origin.currentSequence, 3);
  assert.equal(second.review.state, "verified");
  assert.equal(second.review.label, "已核");
  assert.ok(second.origin.sourceSpan && second.origin.sourceSpan.end > second.origin.sourceSpan.start);
});

test("同一更正重复办理返回 duplicate 且不重复计差", () => {
  const old = oldArchive();
  const register = new CrossPeriodRegister(old.index.registry);
  const record = late({ correctionId: "C-DUP", originProof: old.book9.proof, originSequence: 3, feeCents: 850 });
  const meta = { machine: 9, sequence: 2, revision: 2, span: { start: 0, end: 12 } };
  const first = register.apply(record, meta);
  const second = register.apply(record, { ...meta, span: { start: 100, end: 112 } });
  assert.equal(first.status, "accepted");
  assert.equal(first.deltaCents, -170);
  assert.equal(second.status, "duplicate");
  assert.equal(second.code, "CROSS_DUPLICATE");
  assert.equal(second.deltaCents, -170);
  const summary = register.summary();
  assert.equal(summary.accepted, 1);
  assert.equal(summary.duplicate, 1);
  assert.equal(summary.netCents, -170);
});

test("回传被后续更正取代的旧引用在办理当时拒绝并说明序号", async () => {
  const old = oldArchive();
  const bytes = craftBook(9, newShift9, [late({
    correctionId: "C-STALE-ORIGIN", originProof: old.book9.proof, originSequence: 2 })]);
  const result = await processCrossBytes(bytes, old.index.registry);
  assert.equal(result.decisions[0].code, "CROSS_REF_SUPERSEDED");
  assert.equal(result.decisions[0].status, "rejected");
  assert.match(result.decisions[0].reason, /序号 3/);
  assert.ok(result.notices.some(n => n.code === "CROSS_REF_SUPERSEDED"));
  assert.equal(result.books.length, 0);
  assert.equal(result.summary.rejected, 1);

  const reader = new ArchiveReader({ origins: old.index.registry });
  const events = [];
  for (let offset = 0; offset < bytes.length; offset += 7) {
    events.push(...reader.push(bytes.subarray(offset, offset + 7)));
  }
  events.push(...reader.finish());
  assert.ok(events.some(e => e.kind === "cross-decision" && e.code === "CROSS_REF_SUPERSEDED"));
  assert.ok(events.some(e => e.kind === "notice" && e.code === "CROSS_REF_SUPERSEDED"));
});

test("原件缺失登记待核，票号或序号无法确认分别说明原因", async () => {
  const old = oldArchive();
  const missing = await processCrossBytes(craftBook(9, newShift9, [late({
    correctionId: "C-MISSING", originProof: new Uint8Array(32).fill(0x7a) })]), old.index.registry);
  assert.equal(missing.decisions[0].status, "pending");
  assert.equal(missing.decisions[0].code, "CROSS_SOURCE_MISSING");
  assert.equal(missing.books.length, 1);
  assert.equal(missing.notices.length, 0);
  assert.equal(missing.summary.pending, 1);

  const noRegistry = await processCrossBytes(
    craftBook(9, newShift9, [late({ correctionId: "C-NO-REG" })]),
    new OriginRegistry());
  assert.equal(noRegistry.decisions[0].code, "CROSS_SOURCE_MISSING");

  const badTicket = await processCrossBytes(craftBook(9, newShift9, [late({
    correctionId: "C-BAD-TICKET", originProof: old.book9.proof, originTicket: "T-NOPE",
    originSequence: 2 })]), old.index.registry);
  assert.equal(badTicket.decisions[0].code, "CROSS_ORIGIN_TICKET");

  const badSequence = await processCrossBytes(craftBook(9, newShift9, [late({
    correctionId: "C-BAD-SEQ", originProof: old.book9.proof, originSequence: 99 })]), old.index.registry);
  assert.equal(badSequence.decisions[0].code, "CROSS_REF_UNCONFIRMED");

  const wrongAttr = await processCrossBytes(craftBook(9, newShift9, [late({
    correctionId: "C-BAD-ATTR", originProof: old.book9.proof, originStation: "NORTH" })]), old.index.registry);
  assert.equal(wrongAttr.decisions[0].code, "CROSS_ORIGIN_ATTRIBUTE");
});

test("新期多次连续更正的过时链指针在核对时被发现", async () => {
  const old = oldArchive();
  const bytes = craftBook(9, newShift9, [
    late({ correctionId: "C-CHAIN-1", originProof: old.book9.proof, previousSequence: 0, feeCents: 850 }),
    late({ correctionId: "C-CHAIN-2", originProof: old.book9.proof, previousSequence: 2,
      areaMilli: 900, minutes: 38, feeCents: 765 }),
    late({ correctionId: "C-CHAIN-3", originProof: old.book9.proof, previousSequence: 2,
      areaMilli: 800, minutes: 36, feeCents: 680 }),
  ]);
  const result = await processCrossBytes(bytes, old.index.registry);
  assert.deepEqual(result.decisions.map(d => d.code), ["OK", "OK", "CROSS_CHAIN_STALE"]);
  assert.match(result.decisions[2].reason, /链头为 3/);
  assert.equal(result.summary.accepted, 2);
  assert.equal(result.summary.rejected, 1);
  assert.equal(result.summary.rows.length, 1);
  assert.equal(result.summary.rows[0].deltaCents, -255);
});

test("同名票属于另一台机具时拒绝串终端", async () => {
  const old = oldArchive();
  const bytes = craftBook(16, newShift16, [late({
    correctionId: "C-TERMINAL", originMachine: 9, originProof: old.book9.proof,
    originStation: "EAST", originTicket: "T-21", originSequence: 3 })]);
  const result = await processCrossBytes(bytes, old.index.registry);
  assert.equal(result.decisions[0].code, "CROSS_MACHINE_MISMATCH");
  assert.equal(result.decisions[0].status, "rejected");
});

test("CLI 产品入口完成签发、处理、验收与旧账回查", async () => {
  await sandbox(async folder => {
    const old = oldArchive();
    const oldPath = join(folder, "lastweek.workpack");
    const specPath = join(folder, "corrections.json");
    const newPath = join(folder, "thisweek.workpack");
    await writeFile(oldPath, old.bytes);
    const oldBefore = await readFile(oldPath);
    await writeFile(specPath, JSON.stringify(specFor(old.book9, old.book16)));

    const issuedCli = cli("cross-issue", oldPath, specPath, newPath);
    assert.equal(issuedCli.status, 0, issuedCli.stderr);
    const issuedRow = issuedCli.rows.find(r => r.kind === "cross-issued");
    assert.ok(issuedRow);
    assert.equal(issuedRow.corrections.length, 3);
    const newBytes = await readFile(newPath);
    assert.equal(newBytes.length, issuedRow.bytesWritten);
    assert.deepEqual(await readFile(oldPath), oldBefore);
    assert.deepEqual(await readFile(oldPath), Buffer.from(old.bytes));

    const cross = cli("cross", newPath, oldPath);
    assert.equal(cross.status, 0, cross.stderr);
    const decisions = cross.rows.filter(r => r.kind === "cross-decision");
    const totals = cross.rows.find(r => r.kind === "cross-totals");
    assert.equal(decisions.length, 3);
    assert.ok(decisions.every(d => d.status === "accepted"));
    assert.equal(totals.netCents, 105);
    assert.equal(totals.addCents, 360);
    assert.equal(totals.deductCents, 255);

    const stale = craftBook(9, newShift9, [late({
      correctionId: "C-CLI-STALE", originProof: old.book9.proof, originSequence: 2 })]);
    const stalePath = join(folder, "stale.workpack");
    await writeFile(stalePath, stale);
    const bad = cli("cross", stalePath, oldPath);
    assert.equal(bad.status, 2);
    assert.ok(bad.rows.some(r => r.kind === "cross-decision" && r.code === "CROSS_REF_SUPERSEDED"));
    assert.ok(bad.rows.find(r => r.kind === "cross-totals").rejected >= 1);

    const audited = cli("audit", newPath);
    assert.equal(audited.status, 0, audited.stderr);
    const auditTotals = audited.rows.at(-1);
    assert.equal(auditTotals.kind, "totals");
    assert.equal(auditTotals.cross.pending, 3);
    assert.equal(audited.rows.filter(r => r.kind === "cross-decision").length, 3);

    const trace9 = cli("trace", oldPath, "EAST", "P-11", String(OLD_DAY));
    assert.equal(trace9.status, 0, trace9.stderr);
    assert.equal(trace9.rows[0].ticket, "T-21");
    assert.equal(trace9.rows[0].cents, 1020);
    assert.ok(trace9.rows[0].effect.start >= trace9.rows[0].opening.end);
    const trace16 = cli("trace", oldPath, "WEST", "P-17", String(OLD_DAY));
    assert.equal(trace16.status, 0, trace16.stderr);
    assert.equal(trace16.rows[0].cents, 960);

    const acceptance = cli("cross-demo");
    assert.equal(acceptance.status, 0, acceptance.stderr);
    assert.equal(acceptance.rows[0].kind, "cross-acceptance");
    assert.ok(Object.values(acceptance.rows[0].invariants).every(Boolean));

    const help = spawnSync(process.execPath, ["dist/cli.js", "--help"], { encoding: "utf8" });
    assert.match(help.stdout, /cross-issue/);
    assert.match(help.stdout, /cross-demo/);
  });
});

test("跨期更正帧可经既有 recode 无损转写为旧帧版本", async () => {
  await sandbox(async folder => {
    const old = oldArchive();
    const spec = specFor(old.book9, old.book16);
    const issued = issueCrossPeriod(old.index.registry, spec);
    const input = join(folder, "cross.v2");
    const output = join(folder, "cross.v1");
    await writeFile(input, issued.bytes);
    const stats = await recode(input, output, 1);
    assert.equal(stats.sourceBooks, 2);
    assert.equal(stats.writtenFrames, 7);
    const converted = await readFile(output);
    const reader = new ArchiveReader();
    const events = [...reader.push(converted), ...reader.finish()];
    const closed = events.filter(e => e.kind === "closed");
    assert.equal(closed.length, 2);
    assert.equal(events.some(e => e.kind === "notice"), false);
    assert.equal(reader.cross.decisions.length, 3);
    assert.ok(converted.length > 0);
  });
});
