import { describe, expect, test } from "vitest";

import { resolveStructuredGenerationProviders } from "./structured-generation-providers.js";
import type { ProviderSnapshotEntry } from "./agent-sdk-types.js";

const READY = "ready" as const;
const ERROR = "error" as const;

class ProviderSnapshots {
  readonly calls: Array<{ cwd?: string; wait?: boolean }> = [];

  constructor(private readonly entries: ProviderSnapshotEntry[]) {}

  async listProviders(input: { cwd?: string; wait?: boolean } = {}) {
    this.calls.push({ cwd: input.cwd, wait: input.wait });
    return this.entries;
  }
}

describe("resolveStructuredGenerationProviders", () => {
  test("tries only the configured models when metadata generation is manual", async () => {
    const snapshots = new ProviderSnapshots([
      {
        provider: "work-claude",
        status: READY,
        enabled: true,
        models: [
          { provider: "work-claude", id: "claude-haiku-2026", label: "Haiku", isDefault: true },
        ],
      },
      {
        provider: "opencode",
        status: READY,
        enabled: true,
        models: [{ provider: "opencode", id: "minimax-m3", label: "MiniMax M3", isDefault: true }],
      },
    ]);

    const providers = await resolveStructuredGenerationProviders({
      cwd: "/tmp/repo",
      providerSnapshotManager: snapshots,
      daemonConfig: {
        metadataGeneration: {
          providers: [
            { provider: "local-llm", model: "qwen-local" },
            { provider: "mock", model: "ten-second-stream" },
          ],
        },
      },
      currentSelection: { provider: "opencode", model: "minimax-m3" },
    });

    expect(providers).toEqual([
      { provider: "local-llm", model: "qwen-local" },
      { provider: "mock", model: "ten-second-stream" },
    ]);
    expect(snapshots.calls).toEqual([{ cwd: "/tmp/repo", wait: true }]);
  });

  test("inherits currentSelection first with lowered thinking and falls back strictly to shownModels", async () => {
    const snapshots = new ProviderSnapshots([
      {
        provider: "pi",
        status: READY,
        enabled: true,
        shownModels: ["google-ai-ultra/gemini-4-neon"],
        models: [
          { provider: "pi", id: "cursor/claude-haiku-4-5", label: "Claude Haiku 4.5" },
          { provider: "pi", id: "cursor/gpt-5.4-mini", label: "GPT 5.4 Mini" },
          {
            provider: "pi",
            id: "google-ai-ultra/gemini-4-neon",
            label: "Gemini 4 Neon",
            thinkingOptions: [
              { id: "low", label: "Low" },
              { id: "high", label: "High", isDefault: true },
              { id: "xhigh", label: "Extra" },
            ],
            defaultThinkingOptionId: "high",
          },
        ],
      },
      {
        provider: "antigravity",
        status: READY,
        enabled: true,
        shownModels: ["gemini-4-neon", "gemini-4-carbon"],
        models: [
          {
            provider: "antigravity",
            id: "gemini-4-neon",
            label: "Gemini 4 Neon",
            isDefault: true,
            thinkingOptions: [
              { id: "low", label: "Low" },
              { id: "medium", label: "Medium" },
              { id: "high", label: "High" },
              { id: "xhigh", label: "Extra" },
            ],
            defaultThinkingOptionId: "high",
          },
          {
            provider: "antigravity",
            id: "gemini-4-carbon",
            label: "Gemini 4 Carbon",
            thinkingOptions: [
              { id: "low", label: "Low" },
              { id: "high", label: "High" },
            ],
            defaultThinkingOptionId: "high",
          },
          {
            provider: "antigravity",
            id: "unlisted-model",
            label: "Unlisted",
          },
        ],
      },
      {
        provider: "codex",
        status: READY,
        enabled: true,
        // Empty / omitted shownModels denies all fallback models from this provider.
        models: [
          { provider: "codex", id: "gpt-5.4-mini", label: "GPT 5.4 Mini", isDefault: true },
        ],
      },
    ]);

    const providers = await resolveStructuredGenerationProviders({
      cwd: "/tmp/repo",
      providerSnapshotManager: snapshots,
      currentSelection: {
        provider: "antigravity",
        model: "gemini-4-neon",
        thinkingOptionId: "xhigh",
      },
    });

    expect(providers).toEqual([
      { provider: "antigravity", model: "gemini-4-neon", thinkingOptionId: "low" },
      { provider: "antigravity", model: "gemini-4-carbon", thinkingOptionId: "low" },
      { provider: "pi", model: "google-ai-ultra/gemini-4-neon", thinkingOptionId: "low" },
    ]);
    expect(snapshots.calls).toEqual([{ cwd: "/tmp/repo", wait: true }]);
  });

  test("inherits main agent even when its provider has empty shownModels, and refuses unallowlisted fallbacks", async () => {
    const snapshots = new ProviderSnapshots([
      {
        provider: "cursor",
        status: READY,
        enabled: true,
        models: [
          {
            provider: "cursor",
            id: "gemini-4-neon",
            label: "Gemini 4 Neon",
            thinkingOptions: [
              { id: "low", label: "Low" },
              { id: "xhigh", label: "Extra" },
            ],
            defaultThinkingOptionId: "xhigh",
          },
          { provider: "cursor", id: "gpt-5.4-mini", label: "GPT 5.4 Mini" },
        ],
      },
      {
        provider: "codex",
        status: READY,
        enabled: true,
        shownModels: [],
        models: [{ provider: "codex", id: "gpt-5.4", label: "GPT 5.4", isDefault: true }],
      },
    ]);

    const providers = await resolveStructuredGenerationProviders({
      cwd: "/tmp/repo",
      providerSnapshotManager: snapshots,
      currentSelection: {
        provider: "cursor",
        model: "gemini-4-neon",
        thinkingOptionId: "xhigh",
      },
    });

    expect(providers).toEqual([
      { provider: "cursor", model: "gemini-4-neon", thinkingOptionId: "low" },
    ]);
  });

  test("returns empty list in automatic mode when no currentSelection and all shownModels are empty", async () => {
    const snapshots = new ProviderSnapshots([
      {
        provider: "claude",
        status: READY,
        enabled: true,
        models: [{ provider: "claude", id: "claude-haiku-4-5", label: "Haiku", isDefault: true }],
      },
      {
        provider: "codex",
        status: READY,
        enabled: true,
        shownModels: [],
        models: [{ provider: "codex", id: "gpt-5.4-mini", label: "GPT 5.4 Mini", isDefault: true }],
      },
    ]);

    const providers = await resolveStructuredGenerationProviders({
      cwd: "/tmp/repo",
      providerSnapshotManager: snapshots,
    });

    expect(providers).toEqual([]);
  });

  test("resolves a provider-only current selection only from that provider's shownModels allowlist", async () => {
    const snapshots = new ProviderSnapshots([
      {
        provider: "focused-provider",
        status: READY,
        enabled: true,
        shownModels: ["allowed-model"],
        models: [
          {
            provider: "focused-provider",
            id: "unlisted-default",
            label: "Unlisted Default",
            isDefault: true,
          },
          {
            provider: "focused-provider",
            id: "allowed-model",
            label: "Allowed Model",
            thinkingOptions: [
              { id: "minimal", label: "Minimal" },
              { id: "high", label: "High" },
            ],
            defaultThinkingOptionId: "high",
          },
        ],
      },
    ]);

    const providers = await resolveStructuredGenerationProviders({
      cwd: "/tmp/repo",
      providerSnapshotManager: snapshots,
      currentSelection: { provider: "focused-provider" },
    });

    expect(providers).toEqual([
      { provider: "focused-provider", model: "allowed-model", thinkingOptionId: "minimal" },
    ]);
  });

  test("normalizes configured nested-provider aliases from the provider snapshot", async () => {
    const snapshots = new ProviderSnapshots([
      {
        provider: "opencode",
        status: READY,
        enabled: true,
        models: [
          {
            provider: "opencode",
            id: "plexus/small-fast",
            label: "Small Fast",
            isDefault: true,
            metadata: {
              providerId: "plexus",
              modelId: "small-fast",
            },
          },
        ],
      },
    ]);

    const providers = await resolveStructuredGenerationProviders({
      cwd: "/tmp/repo",
      providerSnapshotManager: snapshots,
      daemonConfig: {
        metadataGeneration: {
          providers: [{ provider: "plexus", model: "small-fast" }],
        },
      },
    });

    expect(providers).toEqual([{ provider: "opencode", model: "plexus/small-fast" }]);
    expect(snapshots.calls).toEqual([{ cwd: "/tmp/repo", wait: true }]);
  });

  test("keeps explicit candidates when provider snapshots are in error state", async () => {
    const snapshots = new ProviderSnapshots([
      {
        provider: "current-provider",
        status: ERROR,
        enabled: true,
        error: "timed out",
      },
    ]);

    const providers = await resolveStructuredGenerationProviders({
      cwd: "/tmp/repo",
      providerSnapshotManager: snapshots,
      daemonConfig: {
        metadataGeneration: {
          providers: [{ provider: "current-provider", model: "configured-model" }],
        },
      },
      currentSelection: {
        provider: "current-provider",
        model: "selected-model",
        thinkingOptionId: "medium",
      },
    });

    expect(providers).toEqual([{ provider: "current-provider", model: "configured-model" }]);
    expect(snapshots.calls).toEqual([{ cwd: "/tmp/repo", wait: true }]);
  });
});
