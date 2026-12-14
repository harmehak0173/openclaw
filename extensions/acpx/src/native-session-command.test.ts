import type { PluginCommandContext } from "openclaw/plugin-sdk/plugin-entry";
import { resolveStorePath, upsertSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import { createOpenClawTestState, type OpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AcpRuntimeError, type OpenClawPluginApi } from "../runtime-api.js";
import { createAcpxNativeSessionCommand } from "./native-session-command.js";

const agentId = "main";
const sessionId = "chat-1";
const sessionKey = `agent:${agentId}:${sessionId}`;
let state: OpenClawTestState;

beforeEach(async () => {
  state = await createOpenClawTestState({ prefix: "acpx-sessions-", applyEnv: true });
});
afterEach(async () => {
  await state.cleanup();
});

async function setup(
  entryFields: Record<string, unknown> = { agentHarnessId: "acp-antigravity" },
  config: Record<string, unknown> = {
    agents: { defaults: { model: { primary: "acp-antigravity/test-model" } } },
  },
) {
  await upsertSessionEntry({
    agentId,
    sessionKey,
    storePath: resolveStorePath(undefined, { agentId }),
    entry: { sessionId, updatedAt: 1, ...entryFields },
  });
  const controls = {
    list: vi.fn(async () => ({
      sessions: [
        { sessionId: "s-1", cwd: "/ws", title: "Fix the parser", updatedAt: "2026-12-14" },
        { sessionId: "s-2", cwd: "/ws", title: "Write docs" },
      ],
    })),
    fork: vi.fn(async () => ({ sessionId: "s-1-fork" })),
  };
  const piControls = {
    list: vi.fn(async () => ({ sessions: [{ sessionId: "pi-1", cwd: "/ws" }] })),
    fork: vi.fn(async () => ({ sessionId: "pi-1-fork" })),
  };
  const enabled = { value: true };
  const api = {
    runtime: { agent: { resolveAgentWorkspaceDir: () => "/ws" } },
  } as unknown as OpenClawPluginApi;
  const { command, takeAttachedSession, discardAttachedSession } = createAcpxNativeSessionCommand({
    api,
    agents: new Map([
      [
        "acp-antigravity",
        {
          label: "Google Antigravity",
          controls,
          containedTurns: true,
          isEnabled: () => enabled.value,
        },
      ],
      [
        "acp-pi",
        { label: "Pi", controls: piControls, containedTurns: false, isEnabled: () => true },
      ],
    ]),
  });
  const run = async (args: string, overrides: Partial<PluginCommandContext> = {}) =>
    (
      await command.handler({
        channel: "webchat",
        isAuthorizedSender: true,
        senderIsOwner: true,
        agentId,
        sessionKey,
        sessionId,
        args,
        commandBody: `/acpx ${args}`,
        config,
        ...overrides,
      } as PluginCommandContext)
    ).text;
  const take = () => takeAttachedSession("acp-antigravity", { agentId, sessionId });
  return {
    command,
    controls,
    enabled,
    piControls,
    run,
    take,
    takeAttachedSession,
    discardAttachedSession,
  };
}

describe("/acpx agent sessions", () => {
  it("lists the chat agent's sessions for its workspace with resume hints", async () => {
    const { controls, run } = await setup();
    const text = await run("threads parser");
    expect(controls.list).toHaveBeenCalledWith("/ws", expect.any(AbortSignal));
    expect(text).toContain("Google Antigravity sessions:");
    expect(text).toContain("- s-1 - Fix the parser (/ws, 2026-12-14)\n  Resume: /acpx resume s-1");
    expect(text).not.toContain("s-2");
    expect(text).toContain("Restricted turns run Google Antigravity in a private session store");
  });

  it("uses the chat's current ACP model, not a harness from an earlier turn", async () => {
    const fresh = await setup({}, { agents: { defaults: { model: { primary: "acp-pi/m" } } } });
    expect(await fresh.run("threads")).toContain("Pi sessions:");
    expect(fresh.controls.list).not.toHaveBeenCalled();
    const switched = await setup({
      agentHarnessId: "acp-antigravity",
      providerOverride: "acp-pi",
      modelOverride: "m",
    });
    expect(await switched.run("threads")).toContain("Pi sessions:");
    const locked = await setup(
      { agentHarnessId: "acp-antigravity", modelSelectionLocked: true },
      { agents: { defaults: { model: { primary: "acp-pi/m" } } } },
    );
    expect(await locked.run("threads")).toContain("Google Antigravity sessions:");
  });

  it("keeps only the latest attach for a chat", async () => {
    const { run, take, takeAttachedSession } = await setup();
    await run("resume s-1");
    await run("resume team/s-2");
    expect(take()).toBe("team/s-2");
    expect(takeAttachedSession("acp-antigravity", { agentId, sessionId })).toBeUndefined();
  });

  it("drops a pending attach when the chat lifecycle discards it", async () => {
    const { run, take, discardAttachedSession } = await setup();
    await run("resume s-1");
    discardAttachedSession({ agentId, sessionId });
    expect(take()).toBeUndefined();
  });

  it("keeps an attach chosen while an earlier turn was still running", async () => {
    const { run, take, discardAttachedSession } = await setup();
    const turnStartedAtMs = Date.now() - 1;
    await run("resume s-1");
    discardAttachedSession({ agentId, sessionId }, turnStartedAtMs);
    expect(take()).toBe("s-1");
    await run("resume s-2");
    discardAttachedSession({ agentId, sessionId }, Date.now() + 1);
    expect(take()).toBeUndefined();
  });

  it("attaches the chat to a session for its next turn only", async () => {
    const { run, take, takeAttachedSession } = await setup();
    expect(await run("resume s-2")).toBe(
      "Attached this OpenClaw session to Google Antigravity session s-2. Your next message continues it.",
    );
    expect(takeAttachedSession("acp-pi", { agentId, sessionId })).toBeUndefined();
    expect(take()).toBeUndefined();
    await run("resume s-2");
    expect(take()).toBe("s-2");
    expect(take()).toBeUndefined();
  });

  it("forks a session and attaches the chat to the fork", async () => {
    const { controls, run, take } = await setup();
    expect(await run("resume s-1 --fork")).toContain(
      "Forked Google Antigravity session s-1 into s-1-fork",
    );
    expect(controls.fork).toHaveBeenCalledWith("/ws", "s-1", expect.any(AbortSignal));
    expect(take()).toBe("s-1-fork");
  });

  it("reports an unadvertised capability without attaching", async () => {
    const { controls, run, take } = await setup();
    const error = new AcpRuntimeError("ACP_BACKEND_UNSUPPORTED_CONTROL", "no");
    controls.list.mockRejectedValueOnce(error);
    controls.fork.mockRejectedValueOnce(error);
    expect(await run("threads")).toBe("Google Antigravity does not support listing its sessions.");
    expect(await run("resume s-1 --fork")).toBe(
      "Google Antigravity does not support forking its sessions.",
    );
    expect(take()).toBeUndefined();
    controls.list.mockRejectedValueOnce(new Error("agent launch timed out"));
    expect(await run("threads")).toBe(
      "/acpx threads failed: agent launch timed out\nCheck that the agent is installed and signed in, then run the command again.",
    );
  });

  it("leaves owner and admin admission to the command dispatcher", async () => {
    const { command } = await setup();
    expect(command.requiredScopes).toEqual(["operator.admin"]);
  });

  it("refuses disabled agents before launching them", async () => {
    const { controls, enabled, run, take } = await setup();
    enabled.value = false;
    const reply = "Google Antigravity is disabled. Enable it in Models settings to use /acpx.";
    expect(await run("threads")).toBe(reply);
    expect(await run("resume s-1 --fork")).toBe(reply);
    expect(await run("resume s-1")).toBe(reply);
    expect(controls.list).not.toHaveBeenCalled();
    expect(controls.fork).not.toHaveBeenCalled();
    expect(take()).toBeUndefined();
  });

  it("refuses chats on other runtimes", async () => {
    const other = await setup({ agentHarnessId: "codex" }, {});
    expect(await other.run("threads")).toContain("does not use an installed ACP agent");
    expect(other.controls.list).not.toHaveBeenCalled();
  });
});
