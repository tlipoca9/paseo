---
name: paseo-committee
description: Spawn two high-reasoning agents to step back, diagnose root causes, and draft a plan.
user-invocable: true
---

# Committee Skill

Two agents from contrasting profiles, fresh context, planning a solution in parallel.

Use the user's request and current conversation as input, including any arguments supplied with the skill invocation.

## Prerequisites

Read the **paseo** skill.

## Composition

By default, **inherit your exact provider and model** by omitting `provider` in `create_agent` (you may vary `settings.thinkingOptionId` or framing prompts for independent perspectives).

Only use different profiles or models when the user explicitly names them — call `list_profiles` / `list_models` and use only models explicitly allowed by the host's configured allowlist (`shownModels`; an empty allowlist denies all non-inherited models). Never choose an arbitrary model on your own.

## Hard rules

- **No edits.** Every prompt to a committee member ends with the no-edits suffix:

  ```
  This is analysis only. Do NOT edit, create, or delete any files. Do NOT write code.
  ```

- **Trust the finish notification.** Do not poll, send hurry-ups, or interrupt. Models can reason for 15–30 minutes. You can go idle and Paseo will notify you.

## Workflow

1. Write a problem-level prompt
2. Create both agents in parallel via Paseo with `[Committee] <task>` titles and the same prompt
3. Wait for both responses
4. Resolve disagreements by passing their arguments between each other
5. Keep going until they converge into a response

Share the consensus with the user. Summarize where the agents diverged and how they resolved it.
