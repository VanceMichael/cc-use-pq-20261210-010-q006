import { createReadStream } from "node:fs";
import { ArchiveReader, type ClosedShift, type Notice } from "../audit/archive.js";
import { byteChunks } from "../io/receive.js";
import {
  OriginRegistry,
  loadOriginRegistry,
  registryFromBytes,
  type OriginIndexResult,
} from "./origin.js";
import type { CrossBillSummary, CrossDecision } from "../register/crossRegister.js";

export interface CrossProcessResult {
  decisions: CrossDecision[];
  books: ClosedShift[];
  notices: Notice[];
  summary: CrossBillSummary;
  originNotices: Notice[];
}

type OriginInput = OriginRegistry | OriginIndexResult | Uint8Array | readonly Uint8Array[];

function asRegistry(input: OriginInput): { registry: OriginRegistry; originNotices: Notice[] } {
  if (input instanceof OriginRegistry) {
    return { registry: input, originNotices: [] };
  }
  if (typeof input === "object" && input !== null && "registry" in input) {
    const result = input as OriginIndexResult;
    return { registry: result.registry, originNotices: result.notices };
  }
  const indexed = registryFromBytes(input as Uint8Array | readonly Uint8Array[]);
  return { registry: indexed.registry, originNotices: indexed.notices };
}

async function processSource(
  source: AsyncIterable<Uint8Array>,
  origins: OriginRegistry,
  originNotices: Notice[],
): Promise<CrossProcessResult> {
  const reader = new ArchiveReader({ origins });
  const decisions: CrossDecision[] = [];
  const books: ClosedShift[] = [];
  const notices: Notice[] = [];
  const collect = (events: ReturnType<ArchiveReader["push"]>): void => {
    for (const event of events) {
      if (event.kind === "cross-decision") {
        decisions.push(event);
      } else if (event.kind === "closed") {
        books.push(event);
      } else {
        notices.push(event);
      }
    }
  };
  for await (const chunk of byteChunks(source)) {
    collect(reader.push(chunk));
  }
  collect(reader.finish());
  return { decisions, books, notices, summary: reader.cross.summary(), originNotices };
}

/** 收件端产品入口：核对一个本期作业册，并以若干已封旧册作为原作业依据。 */
export async function processCrossFile(newPath: string, oldPaths: readonly string[]): Promise<CrossProcessResult> {
  const index = await loadOriginRegistry(oldPaths);
  return processSource(createReadStream(newPath, { highWaterMark: 16384 }), index.registry, index.notices);
}

/** 便于验收与库调用：直接处理内存中的本期册字节与旧册字节/索引。 */
export async function processCrossBytes(newBytes: Uint8Array, origins: OriginInput): Promise<CrossProcessResult> {
  const { registry, originNotices } = asRegistry(origins);
  const source = (async function* (): AsyncGenerator<Uint8Array> {
    yield newBytes;
  })();
  return processSource(source, registry, originNotices);
}
