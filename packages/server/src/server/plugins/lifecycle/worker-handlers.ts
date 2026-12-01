import { access } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createLifecycleRegistration,
  pluginHookRegistry,
} from "@getpaseo/plugin/internal/lifecycle";
import type {
  AgentToolDefinition,
  PluginHookContext,
  PluginHookRequests,
  PluginLifecycleRegistration,
  PluginTurnFinishDecision,
} from "@getpaseo/plugin/server";
import {
  serializeAgentTool,
  type PluginAgentTools,
  type SessionOpenWireRequest,
} from "../agent-tools.js";
import { validateTurnFinishDecision, validateTurnFinishEvent } from "./turn-finish.js";

const localRequire = createRequire(import.meta.url);

const BEFORE_HOOK_NAMES: ReadonlySet<string> = new Set([
  "worktree.create.before",
  "agent.create.before",
  "agent.open.before",
  "workspace.create.before",
  "terminal.create.before",
  "command.run.before",
  "agent.handoff.before",
]);

export interface BeforeHookValidators {
  validateBeforeRequest(name: keyof PluginHookRequests, value: unknown): unknown;
  validateBeforeResult(
    name: keyof PluginHookRequests,
    previous: unknown,
    value: unknown,
  ): Promise<unknown>;
  parseSessionOpenLocalResult(value: unknown): Record<string, unknown> & {
    tools: AgentToolDefinition[];
  };
}

let syncBeforeValidators: BeforeHookValidators | null = null;
let pendingBeforeValidators: Promise<BeforeHookValidators> | null = null;

export function registerBeforeHookValidators(validators: BeforeHookValidators): void {
  syncBeforeValidators = validators;
}

function loadBeforeValidatorsAsync(): Promise<BeforeHookValidators> {
  if (syncBeforeValidators) return Promise.resolve(syncBeforeValidators);
  if (pendingBeforeValidators) return pendingBeforeValidators;
  pendingBeforeValidators = (async () => {
    const selfDir = path.dirname(fileURLToPath(import.meta.url));
    const bundledPath = path.join(selfDir, "lifecycle-before-validators.cjs");
    const hasBundledSidecar = await access(bundledPath).then(
      () => true,
      () => false,
    );
    const mod = hasBundledSidecar
      ? (localRequire(bundledPath) as BeforeHookValidators)
      : ((await import(
          new URL(import.meta.url.endsWith(".ts") ? "./index.ts" : "./index.js", import.meta.url)
            .href
        )) as BeforeHookValidators);
    syncBeforeValidators = mod;
    return mod;
  })();
  return pendingBeforeValidators;
}

type Handler = (input: unknown, context: PluginHookContext) => unknown;

export class PluginHookHandlers implements PluginLifecycleRegistration {
  private readonly handlers = new Map<string, Set<Handler>>();
  private readonly active = new Map<string, AbortController>();

  private readonly changed: () => void;

  private readonly agentTools: PluginAgentTools | undefined;

  constructor(changed: () => void, agentTools?: PluginAgentTools) {
    this.agentTools = agentTools;
    this.changed = changed;
    const registration = createLifecycleRegistration((name, handler) =>
      this.register(name, handler as Handler),
    );
    this.addHook = registration.addHook;
    this.on = registration.on;
    this.before = registration.before;
  }

  readonly addHook: PluginLifecycleRegistration["addHook"];
  readonly on: PluginLifecycleRegistration["on"];
  readonly before: PluginLifecycleRegistration["before"];

  catalog(): string[] {
    return [...this.handlers.keys()];
  }

  async invoke(
    id: string,
    name: string,
    input: unknown,
    paseo: PluginHookContext["paseo"],
  ): Promise<unknown> {
    const controller = new AbortController();
    this.active.set(id, controller);
    try {
      if (BEFORE_HOOK_NAMES.has(name)) {
        const hookName = name as keyof PluginHookRequests;
        const validators = syncBeforeValidators ?? (await loadBeforeValidatorsAsync());
        controller.signal.throwIfAborted();
        if (hookName === "agent.open.before") {
          return await this.openSession(input, { paseo, signal: controller.signal }, validators);
        }
        let request = validators.validateBeforeRequest(hookName, input);
        for (const handler of this.handlers.get(name) ?? []) {
          controller.signal.throwIfAborted();
          const result = await handler(
            { request: structuredClone(request) },
            { paseo, signal: controller.signal },
          );
          if (result !== undefined) {
            request = await validators.validateBeforeResult(hookName, request, result);
          }
        }
        return request;
      }
      if (name === "agent.turn.finish.before") {
        const event = validateTurnFinishEvent(input);
        for (const handler of this.handlers.get(name) ?? []) {
          controller.signal.throwIfAborted();
          const result = await handler(structuredClone(event), {
            paseo,
            signal: controller.signal,
          });
          const decision = validateTurnFinishDecision(result);
          if (decision.action !== "finish") return decision;
        }
        return { action: "finish" } satisfies PluginTurnFinishDecision;
      }
      for (const handler of this.handlers.get(name) ?? []) {
        controller.signal.throwIfAborted();
        try {
          await handler(structuredClone(input), { paseo, signal: controller.signal });
        } catch (error) {
          if (
            Object.hasOwn(pluginHookRegistry, name) &&
            pluginHookRegistry[name as keyof typeof pluginHookRegistry].waits
          )
            throw error;
          console.error(`Lifecycle hook ${name} failed`, error);
        }
      }
      return null;
    } finally {
      this.active.delete(id);
    }
  }

  private async openSession(
    input: unknown,
    context: PluginHookContext,
    validators: BeforeHookValidators,
  ): Promise<SessionOpenWireRequest> {
    let request = validators.validateBeforeRequest(
      "agent.open.before",
      input,
    ) as SessionOpenWireRequest;
    // Attaching replaces the session's definitions for later calls; calls already running finish. The daemon detaches
    // the session before an open that replaces the provider session.
    let tools: AgentToolDefinition[] = [];
    for (const handler of this.handlers.get("agent.open.before") ?? []) {
      context.signal.throwIfAborted();
      const result = await handler(
        { request: { ...structuredClone(request), tools: [...tools] } },
        context,
      );
      if (result === undefined) continue;
      const local = validators.parseSessionOpenLocalResult(result);
      const metadata = local.tools.map(serializeAgentTool);
      request = (await validators.validateBeforeResult("agent.open.before", request, {
        ...local,
        tools: metadata,
      })) as SessionOpenWireRequest;
      tools = local.tools;
    }
    context.signal.throwIfAborted();
    if (request.purpose === "history") {
      request.tools = [];
      request.mcpServers = {};
      delete request.appendSystemPrompt;
    } else this.agentTools?.attach(request.agentId, tools);
    return request;
  }

  cancel(id: string): void {
    this.active.get(id)?.abort();
  }

  close(): void {
    for (const controller of this.active.values()) {
      controller.abort();
    }
    this.handlers.clear();
  }

  private register(name: string, handler: Handler): () => void {
    let handlers = this.handlers.get(name);
    if (!handlers) {
      handlers = new Set();
      this.handlers.set(name, handlers);
    }
    handlers.add(handler);
    this.changed();
    return () => {
      if (!handlers.delete(handler)) {
        return;
      }
      if (handlers.size === 0) {
        this.handlers.delete(name);
      }
      this.changed();
    };
  }
}
