import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { writeFileAtomic, writeJsonFileAtomic } from "./atomic-file.js";

let directory: string;
beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-atomic-file-"));
});
afterEach(async () => {
  await fs.rm(directory, { recursive: true, force: true });
});

it.each(["EPERM", "EACCES", "EBUSY"])(
  "commits a completed receipt after transient Windows %s replace failures",
  async (code) => {
    const file = path.join(directory, "receipt.json");
    await writeJsonFileAtomic(file, { state: "pending" });
    let failures = 3;
    let elapsed = 0;
    await writeJsonFileAtomic(
      file,
      { state: "completed" },
      {
        platform: "win32",
        now: () => elapsed,
        sleep: async (milliseconds) => {
          elapsed += milliseconds;
        },
        rename: async (source, destination) => {
          if (failures-- > 0) {
            expect(JSON.parse(await fs.readFile(destination, "utf8"))).toEqual({
              state: "pending",
            });
            expect(JSON.parse(await fs.readFile(source, "utf8"))).toEqual({ state: "completed" });
            throw Object.assign(new Error("destination held open"), { code });
          }
          await fs.rename(source, destination);
        },
      },
    );
    expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({ state: "completed" });
    expect(await fs.readdir(directory)).toEqual(["receipt.json"]);
    expect(elapsed).toBeGreaterThan(0);
  },
);

it.each(["EPERM", "EACCES", "EBUSY"])(
  "preserves the previous file and removes the temp file when Windows %s persists",
  async (code) => {
    const file = path.join(directory, "receipt.json");
    await writeJsonFileAtomic(file, { state: "pending" });
    const error = Object.assign(new Error("destination held open"), { code });
    const waits: number[] = [];
    let elapsed = 0;
    const attempts: number[] = [];
    await expect(
      writeJsonFileAtomic(
        file,
        { state: "completed" },
        {
          platform: "win32",
          now: () => elapsed,
          sleep: async (milliseconds) => {
            waits.push(milliseconds);
            elapsed += milliseconds;
          },
          rename: async () => {
            attempts.push(elapsed);
            throw error;
          },
        },
      ),
    ).rejects.toBe(error);
    expect(elapsed).toBe(1000);
    expect(waits.slice(0, 5)).toEqual([10, 20, 40, 80, 100]);
    expect(Math.max(...waits)).toBe(100);
    expect(attempts.every((time) => time < 1000)).toBe(true);
    expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({ state: "pending" });
    expect(await fs.readdir(directory)).toEqual(["receipt.json"]);
  },
);

it.each([
  ["linux", "EPERM"],
  ["darwin", "EACCES"],
  ["linux", "EBUSY"],
  ["win32", "ENOENT"],
  ["win32", "ENOSPC"],
  ["win32", "EXDEV"],
] as const)("does not retry %s %s failures", async (platform, code) => {
  const file = path.join(directory, "receipt.json");
  await writeJsonFileAtomic(file, { state: "pending" });
  const error = Object.assign(new Error("rename failed"), { code });
  let attempts = 0;
  const waits: number[] = [];
  await expect(
    writeFileAtomic(file, "replacement", {
      platform,
      now: () => 0,
      sleep: async (milliseconds) => {
        waits.push(milliseconds);
      },
      rename: async () => {
        attempts++;
        throw error;
      },
    }),
  ).rejects.toBe(error);
  expect(attempts).toBe(1);
  expect(waits).toEqual([]);
  expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({ state: "pending" });
  expect(await fs.readdir(directory)).toEqual(["receipt.json"]);
});

it("does not retry after a rename consumes the Windows retry budget", async () => {
  const file = path.join(directory, "receipt.json");
  const error = Object.assign(new Error("slow rename failed"), { code: "EPERM" });
  let elapsed = 0;
  const waits: number[] = [];
  await expect(
    writeFileAtomic(file, "replacement", {
      platform: "win32",
      now: () => elapsed,
      sleep: async (milliseconds) => {
        waits.push(milliseconds);
      },
      rename: async () => {
        elapsed += 1000;
        throw error;
      },
    }),
  ).rejects.toBe(error);
  expect(waits).toEqual([]);
  expect(await fs.readdir(directory)).toEqual([]);
});

it("creates parent directories and replaces binary and JSON files through the default runtime", async () => {
  const file = path.join(directory, "nested", "file");
  const bytes = Buffer.from([0, 255, 128, 1]);
  await writeFileAtomic(file, bytes);
  expect(await fs.readFile(file)).toEqual(bytes);
  await writeJsonFileAtomic(file, { state: "completed" });
  expect(await fs.readFile(file, "utf8")).toBe('{\n  "state": "completed"\n}');
  expect(await fs.readdir(path.dirname(file))).toEqual(["file"]);
});

it.skipIf(process.platform === "win32")(
  "enforces explicit POSIX file mode (0o600) on creation and overwrite",
  async () => {
    const file = path.join(directory, "secret.json");
    await fs.writeFile(file, "public", { encoding: "utf8", mode: 0o644 });
    await fs.chmod(file, 0o644);
    expect((await fs.stat(file)).mode & 0o777).toBe(0o644);

    await writeFileAtomic(file, "private-payload", { mode: 0o600 });
    expect(await fs.readFile(file, "utf8")).toBe("private-payload");
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);

    const jsonFile = path.join(directory, "nested", "private.json");
    await writeJsonFileAtomic(jsonFile, { secret: true }, { mode: 0o600 });
    expect(JSON.parse(await fs.readFile(jsonFile, "utf8"))).toEqual({ secret: true });
    expect((await fs.stat(jsonFile)).mode & 0o777).toBe(0o600);
  },
);

it("invokes chmod on POSIX, skips chmod on win32, and cleans up temp file if chmod fails", async () => {
  const posixFile = path.join(directory, "posix.txt");
  const chmodCalls: Array<{ filePath: string; mode: number }> = [];
  await writeFileAtomic(posixFile, "ok", {
    platform: "darwin",
    mode: 0o600,
    chmod: async (target, mode) => {
      chmodCalls.push({ filePath: target, mode });
      await fs.chmod(target, mode);
    },
  });
  expect(chmodCalls).toHaveLength(1);
  expect(chmodCalls[0]?.mode).toBe(0o600);
  expect(chmodCalls[0]?.filePath).not.toBe(posixFile);

  const winFile = path.join(directory, "win.txt");
  let winChmodCalled = false;
  await writeFileAtomic(winFile, "ok", {
    platform: "win32",
    mode: 0o600,
    chmod: async () => {
      winChmodCalled = true;
    },
  });
  expect(winChmodCalled).toBe(false);

  const failingFile = path.join(directory, "chmod-fail.txt");
  const chmodError = Object.assign(new Error("chmod denied"), { code: "EPERM" });
  await expect(
    writeFileAtomic(failingFile, "secret", {
      platform: "linux",
      mode: 0o600,
      chmod: async () => {
        throw chmodError;
      },
    }),
  ).rejects.toBe(chmodError);
  expect(await fs.readdir(directory)).toEqual(["posix.txt", "win.txt"]);
});
