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

async function setup(harnessId: string | undefined = "acp-antigravity", config = {}) {
  await upsertSessionEntry({
    agentId,
    sessionKey,
    storePath: resolveStorePath(undefined, { agentId }),
    entry: { sessionId, updatedAt: 1, ...(harnessId ? { agentHarnessId: harnessId } : {}) },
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
  const api = {
    runtime: { agent: { resolveAgentWorkspaceDir: () => "/ws" } },
  } as unknown as OpenClawPluginApi;
  const { command, takeAttachedSession } = createAcpxNativeSessionCommand({
    api,
    agents: new Map([
      ["acp-antigravity", { label: "Google Antigravity", controls, containedTurns: true }],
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
  return { controls, run, take, takeAttachedSession };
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

  it("uses the chat's configured ACP model before its first turn", async () => {
    const { controls, run } = await setup(undefined, {
      agents: { defaults: { model: { primary: "acp-antigravity/test-model" } } },
    });
    expect(await run("threads")).toContain("Google Antigravity sessions:");
    expect(controls.list).toHaveBeenCalledOnce();
  });

  it("attaches the chat to a session for its next turn only", async () => {
    const { run, take, takeAttachedSession } = await setup();
    expect(await run("resume s-2")).toBe(
      "Attached this OpenClaw session to Google Antigravity session s-2. Your next message continues it.",
    );
    expect(takeAttachedSession("acp-other", { agentId, sessionId })).toBeUndefined();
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
  });

  it("refuses non-owners and chats on other runtimes", async () => {
    const owner = await setup();
    expect(await owner.run("threads", { senderIsOwner: false })).toContain(
      "Only an owner or operator.admin",
    );
    expect(await owner.run("resume s-1", { senderIsOwner: false })).toContain(
      "Only an owner or operator.admin",
    );
    expect(owner.take()).toBeUndefined();
    const other = await setup("codex");
    expect(await other.run("threads")).toContain("does not use an installed ACP agent");
    expect(other.controls.list).not.toHaveBeenCalled();
  });
});
