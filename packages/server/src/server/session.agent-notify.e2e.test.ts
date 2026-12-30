import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { createPaseoApi } from "@getpaseo/client/internal/paseo-api";
import type { AgentPromptInput, AgentSteerOptions } from "./agent/agent-sdk-types.js";
import { DaemonClient } from "./test-utils/daemon-client.js";
import { createTestAgentClient } from "./test-utils/fake-agent-client.js";
import { createTestPaseoDaemon } from "./test-utils/paseo-daemon.js";

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 8_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

describe("agent notification delivery E2E (paseo.agents.ref(id).notify)", () => {
  test("steers steerable running turns, coalesces, preserves non-steerable turns, honors archive, and rejects invalid wire requests", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "paseo-notify-e2e-"));
    const codexTurns: AgentPromptInput[] = [];
    const codexSteers: Array<{ prompt: AgentPromptInput; options: AgentSteerOptions }> = [];
    let codexInterrupts = 0;
    let releaseCodexTurn!: () => void;
    const codexTurnGate = new Promise<void>((resolve) => {
      releaseCodexTurn = resolve;
    });

    const cursorTurns: AgentPromptInput[] = [];
    let cursorInterrupts = 0;
    let releaseCursorTurn!: () => void;
    const cursorTurnGate = new Promise<void>((resolve) => {
      releaseCursorTurn = resolve;
    });

    const codexClient = createTestAgentClient("codex", {
      onStartTurn: (prompt) => {
        codexTurns.push(prompt);
      },
      beforeTurnComplete: async (prompt) => {
        if (typeof prompt === "string" && prompt.includes("HOLD_TURN")) {
          await codexTurnGate;
        }
      },
      steerActiveTurn: async (prompt, options) => {
        codexSteers.push({ prompt, options });
        return { status: "accepted" };
      },
      onInterrupt: () => {
        codexInterrupts += 1;
      },
    });

    const cursorClient = createTestAgentClient("cursor", {
      onStartTurn: (prompt) => {
        cursorTurns.push(prompt);
      },
      beforeTurnComplete: async (prompt) => {
        if (typeof prompt === "string" && prompt.includes("HOLD_CURSOR")) {
          await cursorTurnGate;
        }
      },
      onInterrupt: () => {
        cursorInterrupts += 1;
      },
    });

    const daemon = await createTestPaseoDaemon({
      agentClients: { codex: codexClient, cursor: cursorClient },
    });
    const client = new DaemonClient({
      url: `ws://127.0.0.1:${daemon.port}/ws`,
    });

    try {
      await client.connect();
      const paseo = createPaseoApi(client);

      // 1. Steerable running Codex agent: two notifications coalesce and steer without interrupting
      const codexAgent = await daemon.daemon.agentManager.createAgent(
        { provider: "codex", cwd: dir },
        undefined,
        { initialTitle: "Codex Worker", workspaceId: null },
      );
      await client.sendAgentMessage(codexAgent.id, "HOLD_TURN");
      await waitUntil(() => codexTurns.length === 1);

      await paseo.agents.ref(codexAgent.id).notify("/compact", {
        messageId: "notif-codex-1",
        label: "any62 · race",
        source: "paseo-remote-exec",
      });
      await paseo.agents.ref(codexAgent.id).notify("Job 2 succeeded", {
        messageId: "notif-codex-2",
        label: "any64 · lint",
        source: "paseo-remote-exec",
      });
      // Idempotent retry with same messageId and explicit activeTurnBehavior: "steer" succeeds
      await paseo.agents.ref(codexAgent.id).notify("Job 2 succeeded", {
        messageId: "notif-codex-2",
        label: "any64 · lint",
        source: "paseo-remote-exec",
        activeTurnBehavior: "steer",
      });

      await waitUntil(() => codexSteers.length === 1);
      expect(codexInterrupts).toBe(0);
      expect(codexSteers[0]!.options.clearPendingPermissions).toBeFalsy();
      expect(String(codexSteers[0]!.prompt)).toContain('kind="notification"');
      expect(String(codexSteers[0]!.prompt)).toContain('notification-label="any62 · race"');
      expect(String(codexSteers[0]!.prompt)).toContain('notification-label="any64 · lint"');
      releaseCodexTurn();

      // 2. Non-steerable running Cursor agent: queues safely and delivers only after turn ends
      const cursorAgent = await daemon.daemon.agentManager.createAgent(
        { provider: "cursor", cwd: dir },
        undefined,
        { initialTitle: "Cursor Worker", workspaceId: null },
      );
      await client.sendAgentMessage(cursorAgent.id, "HOLD_CURSOR");
      await waitUntil(() => cursorTurns.length === 1);

      await paseo.agents.ref(cursorAgent.id).notify("Remote test passed", {
        messageId: "notif-cursor-1",
        label: "any59 · test",
        source: "paseo-remote-exec",
      });

      const queueState = await paseo.agents.ref(cursorAgent.id).queue.list();
      expect(queueState.items).toHaveLength(1);
      expect(queueState.items[0]!.sender).toEqual({
        kind: "notification",
        label: "any59 · test",
        source: "paseo-remote-exec",
      });
      expect(cursorInterrupts).toBe(0);
      expect(cursorTurns).toHaveLength(1);

      releaseCursorTurn();
      await waitUntil(() => cursorTurns.length === 2);
      expect(cursorInterrupts).toBe(0);
      expect(String(cursorTurns[1])).toContain('kind="notification"');

      // 3. Pending permission protection: notification must NOT steer or dismiss a pending permission
      const permAgent = await daemon.daemon.agentManager.createAgent(
        { provider: "codex", cwd: dir, modeId: "default" },
        undefined,
        { initialTitle: "Perm Worker", workspaceId: null },
      );
      const turnsBeforePerm = codexTurns.length;
      const steersBeforePerm = codexSteers.length;
      await client.sendAgentMessage(permAgent.id, 'printf "ok" > permission.txt');
      await waitUntil(() => {
        const snapshot = daemon.daemon.agentManager.getAgent(permAgent.id);
        return (snapshot?.pendingPermissions.size ?? 0) > 0;
      });
      await paseo.agents.ref(permAgent.id).notify("Wait for approval", {
        messageId: "notif-perm-1",
        label: "any65 · build",
        source: "paseo-remote-exec",
      });
      await new Promise((r) => setTimeout(r, 2_300));
      // Pending permission must still be intact and notification must still be queued (not steered)
      const permSnap = daemon.daemon.agentManager.getAgent(permAgent.id);
      expect(permSnap?.pendingPermissions.size).toBe(1);
      expect(codexSteers.length).toBe(steersBeforePerm);
      expect((await paseo.agents.ref(permAgent.id).queue.list()).items).toHaveLength(1);
      // Approve the permission -> turn completes and queued notification is delivered
      const reqId = [...permSnap!.pendingPermissions.keys()][0]!;
      await daemon.daemon.agentManager.respondToPermission(permAgent.id, reqId, {
        behavior: "allow",
      });
      await waitUntil(async () => {
        const q = await paseo.agents.ref(permAgent.id).queue.list();
        return q.items.length === 0 && (codexTurns.length > turnsBeforePerm + 1 || codexSteers.length > steersBeforePerm);
      });

      // 4. Archived agent with no title: notification must NOT unarchive or set provisional title
      const archivedAgent = await daemon.daemon.agentManager.createAgent(
        { provider: "codex", cwd: dir },
        undefined,
        { workspaceId: null },
      );
      await daemon.daemon.agentManager.archiveAgent(archivedAgent.id);
      await paseo.agents.ref(archivedAgent.id).notify("Late job completed", {
        messageId: "notif-archived-1",
        label: "any61 · late",
        source: "paseo-remote-exec",
      });
      // Wait past the 2s quiet window so dispatch attempts and honors unarchive: false.
      await new Promise((r) => setTimeout(r, 2_300));
      const storedArchived = await daemon.daemon.agentStorage.get(archivedAgent.id);
      expect(storedArchived?.archivedAt).toBeTruthy();
      expect(storedArchived?.title ?? null).toBeNull();
      expect(codexTurns.some((t) => String(t).includes("Late job completed"))).toBe(false);

      // 5. Raw wire semantic rejections (sourceAgentId + notification, interrupt + notification)
      const sendRaw = (extra: Record<string, unknown>) =>
        new Promise<{ accepted: boolean; error: string | null }>((resolve, reject) => {
          const requestId = `raw-${Math.random().toString(36).slice(2)}`;
          const unsub = (client as unknown as {
            onMessage?: (h: (m: unknown) => void) => () => void;
          });
          void unsub;
          // Use internal sendRequest on DaemonClientCore
          const core = client as unknown as {
            codec: { parseInbound(v: unknown): unknown };
            sendRequest(opts: {
              requestId: string;
              message: unknown;
              timeout: number;
              options: { skipQueue: boolean };
              select: (msg: { type: string; payload?: { requestId?: string } }) => unknown;
            }): Promise<{ accepted: boolean; error: string | null }>;
          };
          const message = core.codec.parseInbound({
            type: "send_agent_message_request",
            requestId,
            agentId: codexAgent.id,
            text: "bad",
            ...extra,
          });
          core
            .sendRequest({
              requestId,
              message,
              timeout: 5_000,
              options: { skipQueue: true },
              select: (msg) =>
                msg.type === "send_agent_message_response" && msg.payload?.requestId === requestId
                  ? msg.payload
                  : null,
            })
            .then(resolve, reject);
        });

      const badAgent = await sendRaw({ sourceAgentId: cursorAgent.id, notification: {} });
      expect(badAgent.accepted).toBe(false);
      expect(badAgent.error).toContain("sourceAgentId");

      const badInterrupt = await sendRaw({ activeTurnBehavior: "interrupt", notification: {} });
      expect(badInterrupt.accepted).toBe(false);
      expect(badInterrupt.error).toContain("interrupt");

      const badControl = await sendRaw({ notification: { label: "bad\nlabel" } });
      expect(badControl.accepted).toBe(false);
      expect(badControl.error).toContain("single-line");

      const badEdgeControl = await sendRaw({ notification: { label: "\nvalid\t" } });
      expect(badEdgeControl.accepted).toBe(false);
      expect(badEdgeControl.error).toContain("single-line");
    } finally {
      await client.close();
      await daemon.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 25_000);
});
