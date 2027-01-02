import { join } from "node:path";
import { createHash } from "node:crypto";
import { check, fields, isPirtenProfile } from "./validation.js";
import { readLocal, writeLocal } from "./threads.js";
import { validateProxy } from "./preview-proxy.js";

function defaults(profile) {
  // Profile names select editable starting values, never permission checks.
  const pirten = isPirtenProfile(profile);
  return {
    auto: pirten,
    prepare: pirten ? 58 : 75,
    force: pirten ? 75 : 99,
    cliModels: pirten,
    workspaceOnly: false,
    sensitiveFiles: "deny",
    browserCheck: true,
    browserDisableAudioOutput: true,
    browserProxy: "env",
    browserProxyUrl: "",
    disableApps: false,
    disableMcp: false,
    allowAgents: false,
    teamLimit: pirten ? 10 : 0,
    teamGuard: pirten,
    contextWarn: 70,
    contextForce: 85,
    avoidIdle: pirten,
    adaptive: false,
    teamReserve: 0,
    stallMinutes: 15,
    webSearch: "disabled",
    allowHooks: false,
    keepAlive: 0,
    promptLimit: 64000,
    background: true,
    initial: pirten
      ? "只访问任务需要的文件，不要查看、输出或更改密钥、凭证及敏感配置。任务较长时分阶段验证，交接时说明已完成的工作、文件变更、验证结果和下一步。"
      : "",
  };
}

function validate(profile, input) {
  const base = defaults(profile);
  fields(input, Object.keys(base));
  const policy = { ...base, ...input };
  for (const [key, value] of Object.entries(base)) {
    check(typeof policy[key] === typeof value, "策略选项类型错误。");
    if (typeof value === "number")
      check(Number.isSafeInteger(policy[key]), "请输入整数。");
  }
  const { prepare, force, initial, keepAlive, promptLimit } = policy;
  check(policy.teamLimit >= 0, "团队并发须为非负整数。");
  check(policy.teamReserve>=0 && policy.teamReserve<=100, "人工预留须为 0 至 100 个。");
  check(policy.stallMinutes>=0 && policy.stallMinutes<=1440, "无进展提醒须为 0 至 1440 分钟。");
  check(policy.contextWarn>=0 && policy.contextWarn<=100 && policy.contextForce>=0 && policy.contextForce<=100 &&
    (!policy.contextForce || policy.contextWarn<policy.contextForce),"上下文阈值为 0 至 100，提醒须早于交接。0 表示关闭。");
  check(["disabled","cli"].includes(policy.webSearch), "请选择有效的联网搜索策略。");
  check(["deny","ask"].includes(policy.sensitiveFiles), "请选择有效的敏感文件策略。");
  validateProxy(policy);
  check(
    prepare >= 1 && prepare < force && force <= 10000,
    "交接提醒必须小于强制交接次数（1 至 10000）。",
  );
  check(keepAlive >= 0 && keepAlive <= 600, "保留时间须为 0 至 600 秒。");
  check(
    promptLimit >= 1000 && promptLimit <= 256000,
    "单条输入上限须为 1000 至 256000 字符。",
  );
  check(
    initial.length <= 8000 && !initial.includes("\0"),
    "初始约定最多 8000 字符。",
  );
  return policy;
}

function version(policy) {
  return createHash("sha256").update(JSON.stringify(policy)).digest("hex");
}

// The editor checks the full version. Only these two counters can change
// without replacing a CLI session or invalidating a team's authorization.
export function executionVersion({ prepare, force, ...fixed }) {
  return version(fixed);
}

export async function readPolicy(home, profile) {
  const stored = await readLocal(join(home, "web-policy.json"));
  // Migrate on read without changing any files until the next explicit save.
  if (stored) {
    if (!Object.hasOwn(stored,"force") && Object.hasOwn(stored,"rotate")) {
      if ((stored.prepare ?? 60) === 60 && stored.rotate === 75) {
        delete stored.prepare;
      } else {
        stored.prepare ??= 60;
        stored.force = stored.rotate;
      }
    }
    delete stored.rotate;
    delete stored.limit;
  }
  // Per-site settings from earlier releases no longer grant access to a port.
  if (stored) delete stored.browserOrigin;
  // Older policies had one switch covering both plugins and MCP.
  if (stored?.disableApps && !Object.hasOwn(stored, "disableMcp"))
    stored.disableMcp = true;
  const policy = validate(profile, stored ?? {});
  return { policy, version: version(policy) };
}

export async function savePolicy(home, profile, input, previous, beforeRestart) {
  const policy = validate(profile, input);
  const current = await readPolicy(home, profile);
  check(previous === current.version, "策略已变更，请重新读取。", 409);
  const countsOnly = executionVersion(policy) === executionVersion(current.policy);
  if (!countsOnly) beforeRestart?.();
  await writeLocal(join(home, "web-policy.json"), policy);
  return { policy, version: version(policy), countsOnly };
}

export function shouldRotate(policy, calls) {
  return policy.auto && calls >= policy.force;
}

export function contextDue(policy,stats) {
  return !!(policy.auto && policy.contextForce && stats?.context>=policy.contextForce)
}

export function prepareDue(policy,stats) {
  return !!(policy.auto && (stats.calls>=policy.prepare || policy.contextWarn && stats.context>=policy.contextWarn))
}

// Redact before clipping so truncation cannot leave part of a private key.
export function redact(text) {
  return text
    .replace(
      /-----BEGIN [^\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\n]*PRIVATE KEY-----|$)/gi,
      "[已隐藏]",
    )
    .replace(
      /(?:sk-[\w-]{12,}|(?:ghp_|github_pat_)[\w-]+|Bearer\s+[\w.\-+/=]{8,})/gi,
      "[已隐藏]",
    )
    .replace(
      /(\b(?:api[_-]?key|access[_-]?token|password|secret|authorization)\b["']?\s*[:=]\s*["']?)[^"'\s,;]+/gi,
      "$1[已隐藏]",
    );
}

export function clip(text, n) {
  return text.length > n
    ? text.slice(0, n / 2) + "\n…\n" + text.slice(-n / 2)
    : text;
}

export function workNotes(messages) {
  const files = new Set(),
    checks = [];
  for (const message of messages) {
    for (const step of message.steps || []) {
      if (step.kind === "patch" && step.status === "completed") {
        for (const file of step.files)
          if (file.path) files.add(file.to || file.path);
      }
      if (step.kind === "command")
        checks.push(step.label + " · " + step.status);
      if (step.kind === "browser") checks.push("浏览器验证 · " + step.status);
    }
  }
  const lines = [];
  if (files.size) lines.push("涉及文件：" + clip([...files].join("、"), 1600));
  if (checks.length)
    lines.push("最近执行情况：" + clip(checks.slice(-12).join("、"), 600));
  return redact(lines.join("\n"));
}

export const handoffHeader =
  "以下是同一网页对话的历史摘要。以当前问题为准，先核对工作区现状，避免重复执行。";

// Local handoffs also carry the last verified checkpoint during an outage.
export function handoff(messages, count = 40, summary = "") {
  messages = conversationMessages(messages);
  const lines = [handoffHeader];
  const first = messages.find((m) => m.role === "user");
  if (first) lines.push("最初需求：" + clip(redact(first.text), 1800));
  if (summary) lines.push("此前阶段摘要（仅供参考）：\n" + redact(summary));
  lines.push(workNotes(messages));
  const earlier = messages
    .slice(0, -count)
    .filter((m) => m.role === "user" && m !== first);
  if (earlier.length)
    lines.push(
      "此前补充：" +
        earlier
          .slice(-10)
          .map((m) => clip(redact(m.text), 180))
          .join("\n"),
    );
  for (const item of messages.slice(-count)) {
    if (item === first) continue;
    const label =
      item.role === "user" ? "用户" : item.stopped ? "助手（中断）" : "助手";
    const limit =
      item === messages.at(-1)
        ? 4000
        : Math.min(1000, Math.floor(36000 / count));
    lines.push(label + "：" + clip(redact(item.text), limit));
  }
  return lines.filter(Boolean).join("\n");
}

// Only drop scheduler prompts identified by the server's saved turn metadata.
// A real user may quote the same text or add instructions within that turn.
export function conversationMessages(messages) {
  return messages.filter(m => m.role !== "user" || !m.goalStep);
}
