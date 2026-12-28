import { expect, test } from "vitest";
import { createHostPluginClientBundleStore } from "./index.web";

async function sha256(contents: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(contents));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

test("browser bundles survive a fresh store and remain isolated by host", async () => {
  const first = createHostPluginClientBundleStore("bundle-test-host-a");
  const second = createHostPluginClientBundleStore("bundle-test-host-b");
  const clientBundle = "bundle".repeat(250_000);
  const entry = {
    id: "same-plugin",
    clientBundle,
    clientBundleHash: await sha256(clientBundle),
  };
  const otherCode = "other host code";
  const other = {
    id: entry.id,
    clientBundle: otherCode,
    clientBundleHash: await sha256(otherCode),
  };
  try {
    await first.replace([entry]);
    await second.replace([other]);
    expect(await createHostPluginClientBundleStore("bundle-test-host-a").load()).toEqual([entry]);
    expect(await createHostPluginClientBundleStore("bundle-test-host-b").load()).toEqual([other]);
    await first.replace([]);
    expect(await createHostPluginClientBundleStore("bundle-test-host-a").load()).toEqual([]);
    expect(await second.load()).toEqual([other]);
  } finally {
    await first.replace([]);
    await second.replace([]);
  }
});

test("browser bundle store reopens cleanly after versionchange closes the database", async () => {
  const store = createHostPluginClientBundleStore("bundle-test-host-reopen");
  const firstCode = "console.log('first')";
  const firstEntry = {
    id: "plugin-reopen",
    clientBundle: firstCode,
    clientBundleHash: await sha256(firstCode),
  };

  try {
    await store.replace([firstEntry]);
    expect(await store.load()).toEqual([firstEntry]);

    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase("paseo-plugin-client-bundles");
      request.addEventListener("success", () => resolve());
      request.addEventListener("error", () => reject(request.error));
      request.addEventListener("blocked", () =>
        reject(new Error("deleteDatabase blocked by unclosed connection")),
      );
    });

    // Re-persisting the exact same bundle hash immediately after DB deletion must write it back.
    await store.replace([firstEntry]);
    expect(await createHostPluginClientBundleStore("bundle-test-host-reopen").load()).toEqual([
      firstEntry,
    ]);
  } finally {
    await store.replace([]);
  }
});

test("concurrent browser bundle store replaces serialize atomically without leaving stale versions or empty cache", async () => {
  const storeA = createHostPluginClientBundleStore("bundle-test-host-concurrent");
  const storeB = createHostPluginClientBundleStore("bundle-test-host-concurrent");
  const codeV1 = "console.log('v1')";
  const codeV2 = "console.log('v2')";
  const v1 = { id: "plugin-race", clientBundle: codeV1, clientBundleHash: await sha256(codeV1) };
  const v2 = { id: "plugin-race", clientBundle: codeV2, clientBundleHash: await sha256(codeV2) };

  try {
    await Promise.all([storeA.replace([v1]), storeB.replace([v2])]);
    const loaded = await createHostPluginClientBundleStore("bundle-test-host-concurrent").load();
    expect(loaded).toHaveLength(1);
    expect([v1, v2]).toContainEqual(loaded[0]);
  } finally {
    await storeA.replace([]);
  }
});
