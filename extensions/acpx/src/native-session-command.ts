import { resolveSessionModelRef } from "openclaw/plugin-sdk/model-session-runtime";
import type {
  OpenClawPluginCommandDefinition,
  PluginCommandContext,
} from "openclaw/plugin-sdk/plugin-entry";
import { getSessionEntryAsync } from "openclaw/plugin-sdk/session-store-runtime";
import {
  escapeChatDisplayText,
  sanitizeChatDisplayText,
} from "openclaw/plugin-sdk/string-normalization-runtime";
import type { OpenClawPluginApi } from "../runtime-api.js";
import type { createAcpNativeSessionControls } from "./harness.js";

const COMMAND = "acpx";
const LIST_LIMIT = 10;
const SAFE_SESSION_ID = /^[A-Za-z0-9._:-]+$/;
const USAGE = [
  `Usage: /${COMMAND} threads [filter]`,
  `Usage: /${COMMAND} resume <session-id> [--fork]`,
].join("\n");

export type AcpxSessionAgent = {
  label: string;
  controls: ReturnType<typeof createAcpNativeSessionControls>;
  containedTurns: boolean;
  isEnabled: () => boolean;
};

const attachmentKey = (agentId: string, sessionId: string) => `${agentId}\0${sessionId}`;

function escapeText(value: string): string {
  return escapeChatDisplayText(sanitizeChatDisplayText(value).trim() || "<unknown>");
}

function unsupported(error: unknown): boolean {
  return (
    error instanceof Error && "code" in error && error.code === "ACP_BACKEND_UNSUPPORTED_CONTROL"
  );
}

export function createAcpxNativeSessionCommand(params: {
  api: OpenClawPluginApi;
  agents: ReadonlyMap<string, AcpxSessionAgent>;
}): {
  command: OpenClawPluginCommandDefinition;
  discardAttachedSession: (
    chat: { agentId: string; sessionId: string },
    turnStartedAtMs?: number,
  ) => void;
  takeAttachedSession: (
    harnessId: string,
    chat: { agentId: string; sessionId: string },
  ) => string | undefined;
} {
  const attachments = new Map<
    string,
    { harnessId: string; sessionId: string; createdAtMs: number }
  >();

  async function resolveChat(ctx: PluginCommandContext) {
    const agentId = ctx.agentId;
    if (!agentId || !ctx.sessionKey || !ctx.sessionId) {
      return { ok: false, message: "This command needs an OpenClaw chat session." } as const;
    }
    const entry = await getSessionEntryAsync({
      agentId,
      sessionKey: ctx.sessionKey,
      storePath: ctx.sessionTarget?.storePath,
      hydrateSkillPromptRefs: false,
    });
    const harnessId =
      entry?.modelSelectionLocked && entry.agentHarnessId
        ? entry.agentHarnessId
        : resolveSessionModelRef(ctx.config, entry, agentId)?.provider;
    const agent = harnessId ? params.agents.get(harnessId) : undefined;
    if (!harnessId || !agent) {
      return {
        ok: false,
        message:
          "This chat does not use an installed ACP agent. Choose an acp-… model for it first.",
      } as const;
    }
    if (!agent.isEnabled()) {
      return {
        ok: false,
        message: `${agent.label} is disabled. Enable it in Models settings to use /${COMMAND}.`,
      } as const;
    }
    const workspaceDir =
      entry?.spawnedCwd?.trim() ||
      params.api.runtime.agent.resolveAgentWorkspaceDir(ctx.config, agentId);
    return { ok: true, agentId, sessionId: ctx.sessionId, harnessId, agent, workspaceDir } as const;
  }

  async function listSessions(ctx: PluginCommandContext, filter: string): Promise<string> {
    const chat = await resolveChat(ctx);
    if (!chat.ok) {
      return chat.message;
    }
    const { agent } = chat;
    let page;
    try {
      page = await agent.controls.list(chat.workspaceDir, AbortSignal.timeout(120_000));
    } catch (error) {
      if (unsupported(error)) {
        return `${agent.label} does not support listing its sessions.`;
      }
      throw error;
    }
    const needle = filter.trim().toLowerCase();
    const sessions = page.sessions
      .filter(
        (session) =>
          !needle ||
          session.title?.toLowerCase().includes(needle) ||
          session.sessionId.toLowerCase().includes(needle),
      )
      .slice(0, LIST_LIMIT);
    const note = agent.containedTurns
      ? `\nRestricted turns run ${agent.label} in a private session store and cannot continue these sessions.`
      : "";
    if (sessions.length === 0) {
      return `No ${agent.label} sessions returned for ${escapeText(chat.workspaceDir)}.${note}`;
    }
    return (
      [
        `${agent.label} sessions:`,
        ...sessions.map((session) => {
          const id = escapeText(session.sessionId);
          const details = [session.cwd, session.updatedAt]
            .filter((value): value is string => Boolean(value))
            .map(escapeText);
          const resume = SAFE_SESSION_ID.test(session.sessionId)
            ? `/${COMMAND} resume ${session.sessionId}`
            : `copy the session id above and run /${COMMAND} resume <session-id>`;
          return `- ${id}${session.title ? ` - ${escapeText(session.title)}` : ""}${
            details.length > 0 ? ` (${details.join(", ")})` : ""
          }\n  Resume: ${resume}`;
        }),
      ].join("\n") + note
    );
  }

  async function resumeSession(ctx: PluginCommandContext, args: string[]): Promise<string> {
    const fork = args.includes("--fork");
    const ids = args.filter((arg) => arg !== "--fork");
    const [requested] = ids;
    if (ids.length !== 1 || !requested) {
      return USAGE;
    }
    const chat = await resolveChat(ctx);
    if (!chat.ok) {
      return chat.message;
    }
    const { agent } = chat;
    let sessionId = requested;
    if (fork) {
      try {
        ({ sessionId } = await agent.controls.fork(
          chat.workspaceDir,
          requested,
          AbortSignal.timeout(120_000),
        ));
      } catch (error) {
        if (unsupported(error)) {
          return `${agent.label} does not support forking its sessions.`;
        }
        throw error;
      }
    }
    ctx.assertOwnerCurrent?.();
    attachments.set(attachmentKey(chat.agentId, chat.sessionId), {
      harnessId: chat.harnessId,
      sessionId,
      createdAtMs: Date.now(),
    });
    const attached = fork
      ? `Forked ${agent.label} session ${escapeText(requested)} into ${escapeText(sessionId)} and attached this OpenClaw session to the fork. The original session is unchanged.`
      : `Attached this OpenClaw session to ${agent.label} session ${escapeText(sessionId)}.`;
    return `${attached} Your next message continues it.`;
  }

  return {
    discardAttachedSession(chat, turnStartedAtMs) {
      const key = attachmentKey(chat.agentId, chat.sessionId);
      if (
        turnStartedAtMs === undefined ||
        (attachments.get(key)?.createdAtMs ?? 0) < turnStartedAtMs
      ) {
        attachments.delete(key);
      }
    },
    takeAttachedSession(harnessId, chat) {
      const key = attachmentKey(chat.agentId, chat.sessionId);
      const attachment = attachments.get(key);
      attachments.delete(key);
      return attachment?.harnessId === harnessId ? attachment.sessionId : undefined;
    },
    command: {
      name: COMMAND,
      description: "List and resume the current ACP agent's own sessions",
      acceptsArgs: true,
      requireAuth: true,
      requiredScopes: ["operator.admin"],
      handler: async (ctx) => {
        const [subcommand = "", ...args] = (ctx.args ?? "").trim().split(/\s+/).filter(Boolean);
        try {
          if (subcommand === "threads") {
            return { text: await listSessions(ctx, args.join(" ")) };
          }
          if (subcommand === "resume") {
            return { text: await resumeSession(ctx, args) };
          }
          return { text: USAGE };
        } catch (error) {
          return {
            text: `/${COMMAND} ${subcommand} failed: ${escapeText(error instanceof Error ? error.message : String(error))}\nCheck that the agent is installed and signed in, then run the command again.`,
          };
        }
      },
    },
  };
}
