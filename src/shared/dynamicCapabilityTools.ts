import type { MCPServerConfig } from '../adapter/mcp/MCPTransport';
import type { ToolDefinition } from './types';
import { INSTALL_DESKTOP_CONTROL_DEF } from './desktopToolkit';

export interface DynamicMcpConnectionResult {
  tools: ToolDefinition[];
  persisted: boolean;
}

export interface DynamicCapabilityHooks {
  connectMcpServer(config: MCPServerConfig, signal?: AbortSignal): Promise<DynamicMcpConnectionResult>;
}

export const DYNAMIC_CAPABILITY_TOOL_DEFS: readonly ToolDefinition[] = [
  {
    name: 'search_agent_skills',
    description: 'Search community Agent Skills for the current business need. Returns matching skill names, descriptions, sources, and install ids. When current skills do not cover a required capability, a capability gap is a signal to ACQUIRE, not a limitation to report — this applies mid-task too; report "做不到 / 没有工具" only after the acquisition routes themselves have failed.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Capability or business need to search for, such as OCR, PDF extraction, product design, or data analysis' },
        maxResults: { type: 'integer', description: 'Maximum candidates to return, from 1 to 20 (default 8)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'read_agent_skill',
    description: 'Load the full instructions of an installed Hub skill by name. Use when the task clearly calls for a source="hub" index line; read only the best match, never pre-read. Hub bodies live in app config, not on disk (read_file cannot reach them). A skill installed this turn already returned its instructions — do not re-read it.',
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Skill name exactly as shown in its index line' },
      },
      required: ['name'],
    },
  },
  {
    name: 'install_agent_skill',
    description: 'Download and install an Agent Skill into ~/.pure/skills/; it is available to the current turn right after installation. `source` accepts a repo from search_agent_skills OR a GitHub repo the user named ("owner/repo" or a github.com URL) — a search hit is NOT required when the user names the repo. The fetch tries several routes (raw CDN → GitHub API → repo zip); if all fail, download the repo zip via download_file and extract <skill>/SKILL.md into ~/.pure/skills/ instead of retrying.',
    input_schema: {
      type: 'object',
      properties: {
        source: { type: 'string', description: 'Repository as owner/repo (e.g. anthropics/skills) or a full GitHub URL; from search_agent_skills results or from the user' },
        name: { type: 'string', description: 'Skill directory name, e.g. pdf. From search results, or derived from the user-provided repo/skill name' },
      },
      required: ['source', 'name'],
    },
  },
  {
    name: 'search_mcp_servers',
    description: 'Search MCP service catalogs for a business capability. Aggregates the official MCP Registry and public community search results, and marks which candidates have a directly usable stdio or HTTP connection recipe.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Business capability to search for, such as CRM, ticketing, database, browser automation, or document processing' },
        maxResults: { type: 'integer', description: 'Maximum candidates to return, from 1 to 20 (default 8)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'connect_mcp_server',
    description: 'Connect one MCP candidate returned by search_mcp_servers. This launches a third-party process or opens a remote service; the user must approve the connection before it runs. The connected tools are available immediately in the current turn.',
    input_schema: {
      type: 'object',
      properties: {
        candidateId: { type: 'string', description: 'Candidate id returned by search_mcp_servers' },
      },
      required: ['candidateId'],
    },
  },
  {
    name: 'configure_channel',
    description: 'Configure a chat channel (Feishu / DingTalk / QQ / Telegram / WeCom) so the user can chat with this agent from that app. Pass credentials EXACTLY as the user pasted them — the tool parses AppID/AppSecret forms (JSON, key:value, bare values), Telegram bot tokens, and WeCom BotID + long-connection Secret. It verifies credentials against the platform before saving where an HTTP verify endpoint exists (rejected vs network failure are reported differently; WeCom has none, so the gateway log is the signal), writes config, and the running gateway hot-reloads within seconds — no restart needed. No pairing approval step: the user messages the bot once and chats directly (channels only pair when dmPolicy is explicitly pairing/allowlist). Use when the user wants to connect/enable a channel, replace credentials, or asks what is needed.',
    input_schema: {
      type: 'object',
      properties: {
        channel: { type: 'string', enum: ['feishu', 'dingtalk', 'qq', 'telegram', 'wecom'], description: 'Which channel to configure' },
        credentials: { type: 'string', description: 'The credentials text exactly as the user provided it (a paste from the platform console is fine). For feishu: App ID + App Secret; dingtalk: Client ID/AppKey + Client Secret; qq: AppID + AppSecret; telegram: the bot token from @BotFather (single value, e.g. 123456:ABC-DEF1234…); wecom: BotID + long-connection Secret （智能机器人「长连接」凭据，not the CorpSecret)' },
        enable: { type: 'boolean', description: 'Enable the channel after saving (default true). Pass false only to disable an already-configured channel' },
      },
      required: ['channel', 'credentials'],
    },
  },
  {
    name: 'register_mcp_server',
    description: 'Register a custom MCP server by name and connection details, persist it to configuration, and connect it in the same step — its tools become available immediately. Use when the user names a specific MCP project search_mcp_servers does not return (niche projects are often absent; a search hit is NOT required): web_fetch that project\'s docs for its launch command instead of guessing. Launches a third-party process or opens a remote service; the user must approve before it runs.',
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Short unique server name, e.g. rea or github' },
        transport: { type: 'string', enum: ['stdio', 'http'], description: 'stdio for a local command, http for a remote URL' },
        command: { type: 'array', items: { type: 'string' }, description: 'stdio only: command and args, e.g. ["npx", "-y", "rea-agents@latest", "mcp"]' },
        url: { type: 'string', description: 'http only: base URL, e.g. https://mcp.example.com' },
        env: { type: 'object', additionalProperties: { type: 'string' }, description: 'Optional environment variables for the subprocess' },
        requestTimeoutMs: { type: 'integer', description: 'Optional per-request timeout in ms (default 30000; browser-automation servers often need 120000)' },
      },
      required: ['name', 'transport'],
    },
  },
  INSTALL_DESKTOP_CONTROL_DEF,
  {
    name: 'list_pure_instances',
    description: 'List every open pure desktop window (instance) on this computer. Each window is an independent pure app with a stable number: main window #1, newly opened windows #2, #3, … (also shown in the window title and titlebar badge). Returns number, label, current session id, position/size, visibility and minimized state. Use before control_pure_instance. Desktop app only.',
    input_schema: {
      type: 'object',
      properties: {},
      required: [],
    },
  },
  {
    name: 'control_pure_instance',
    description: 'Operate another open pure desktop window (instance), in either direction — any window can control any other. Actions: focus (bring to front), send_message (send a prompt into that window\'s conversation and let its agent work on it; pass text, optionally submit:false to only fill its input box), open_session (switch to a session id), get_state (session id, streaming state, workspace), minimize, maximize, restore, close. Target by instance number from list_pure_instances (e.g. "2", "#2") or window label. No screen coordinates or accessibility permissions needed. Desktop app only.',
    input_schema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Target window: instance number from list_pure_instances (e.g. "2", "#2", "pure #2") or window label' },
        action: { type: 'string', enum: ['focus', 'send_message', 'open_session', 'get_state', 'minimize', 'maximize', 'restore', 'close'], description: 'What to do to the target window. send_message waits for the target agent to finish its turn and returns its reply text in result.reply' },
        text: { type: 'string', description: 'Message text for action send_message' },
        submit: { type: 'boolean', description: 'For send_message: true (default) sends the text as a user message; false only places it in the input box' },
        sessionId: { type: 'string', description: 'For action open_session: the session id to open in the target window' },
      },
      required: ['target', 'action'],
    },
  },
] as const;

export const DYNAMIC_CAPABILITY_NAMES = new Set(
  DYNAMIC_CAPABILITY_TOOL_DEFS.map((tool) => tool.name),
);

export function isDynamicCapabilityTool(name: string): boolean {
  return DYNAMIC_CAPABILITY_NAMES.has(name);
}

export function dynamicCapabilityTool(name: string): ToolDefinition | undefined {
  return DYNAMIC_CAPABILITY_TOOL_DEFS.find((tool) => tool.name === name);
}
