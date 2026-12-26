import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export interface AtomicFileRuntime {
  platform: NodeJS.Platform;
  rename: (source: string, destination: string) => Promise<void>;
  chmod?: (filePath: string, mode: number) => Promise<void>;
  now: () => number;
  sleep: (milliseconds: number) => Promise<void>;
}

export interface WriteFileAtomicOptions extends Partial<AtomicFileRuntime> {
  mode?: number;
}

const defaultRuntime: Required<AtomicFileRuntime> = {
  platform: process.platform,
  rename: fs.rename,
  chmod: fs.chmod,
  now: () => performance.now(),
  sleep,
};

function resolveRuntime(options?: WriteFileAtomicOptions): Required<AtomicFileRuntime> {
  if (!options) {
    return defaultRuntime;
  }
  return {
    platform: options.platform ?? defaultRuntime.platform,
    rename: options.rename ?? defaultRuntime.rename,
    chmod: options.chmod ?? defaultRuntime.chmod,
    now: options.now ?? defaultRuntime.now,
    sleep: options.sleep ?? defaultRuntime.sleep,
  };
}

export async function writeFileAtomic(
  filePath: string,
  data: string | NodeJS.ArrayBufferView,
  options?: WriteFileAtomicOptions,
): Promise<void> {
  const operations = resolveRuntime(options);
  const mode = options?.mode;
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`,
  );
  try {
    await fs.writeFile(tempPath, data, mode !== undefined ? { encoding: "utf8", mode } : "utf8");
    if (mode !== undefined && operations.platform !== "win32") {
      await operations.chmod(tempPath, mode);
    }
    await replaceFile(tempPath, filePath, operations);
  } catch (error) {
    await fs.rm(tempPath, { force: true });
    throw error;
  }
}

async function replaceFile(
  source: string,
  destination: string,
  operations: AtomicFileRuntime,
): Promise<void> {
  // Windows readers/scanners can briefly deny replacement. Yield with backoff,
  // but keep interactive persistence failures bounded to a one-second retry budget.
  const deadline = operations.now() + 1000;
  let delay = 10;
  for (;;) {
    try {
      await operations.rename(source, destination);
      return;
    } catch (error) {
      if (
        operations.platform !== "win32" ||
        !(error instanceof Error) ||
        !("code" in error) ||
        !["EPERM", "EACCES", "EBUSY"].includes(String(error.code))
      ) {
        throw error;
      }
      const remaining = deadline - operations.now();
      if (remaining <= 0) throw error;
      await operations.sleep(Math.min(delay, remaining));
      if (operations.now() >= deadline) throw error;
      delay = Math.min(delay * 2, 100);
    }
  }
}

export async function writeJsonFileAtomic(
  filePath: string,
  value: unknown,
  options?: WriteFileAtomicOptions,
): Promise<void> {
  await writeFileAtomic(filePath, JSON.stringify(value, null, 2), options);
}
