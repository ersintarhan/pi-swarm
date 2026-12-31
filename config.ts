import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { CONFIG_DIR_NAME, getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";

const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const satisfies readonly ThinkingLevel[];
const modelId = Type.String({ pattern: "^[^/\\s]+/\\S+$" });
const names = Type.Array(Type.String({ pattern: "\\S" }));
const thinking = Type.Optional(Type.Union(levels.map((level) => Type.Literal(level))));
const roleModel = Type.Union([modelId, Type.Object({
  id: modelId,
  thinking,
  weight: Type.Optional(Type.Number({ minimum: 0 })),
}, { additionalProperties: false })]);
const roleSchema = Type.Object({
  model: Type.Optional(Type.Union([roleModel, Type.Array(roleModel, { minItems: 1 })])),
  spread: Type.Optional(Type.Boolean()),
  thinking,
  tools: Type.Optional(names),
  skills: Type.Optional(names),
  codemode: Type.Optional(Type.Boolean()),
  max: Type.Optional(Type.Integer({ minimum: 1, maximum: 12 })),
}, { additionalProperties: false });
const configSchema = Type.Object({
  maxWorkers: Type.Optional(Type.Integer({ minimum: 1, maximum: 12 })),
  models: Type.Optional(Type.Record(Type.String(), roleSchema)),
  compaction: Type.Optional(Type.Object({
    model: Type.Optional(Type.Union([modelId, Type.Array(modelId)])),
  }, { additionalProperties: false })),
}, { additionalProperties: false });
/** Without a level of its own, a model uses the role's. With weights, each worker draws the model it starts on. */
export type RoleModel = { id: string; thinking?: ThinkingLevel; weight?: number };
/** Models after the first are fallbacks, used when the one before reaches a limit. With spread, workers start on different ones. */
export type RoleConfig = { model?: string | RoleModel | (string | RoleModel)[]; spread?: boolean; thinking?: ThinkingLevel; tools?: string[]; skills?: string[]; codemode?: boolean; max?: number };
export type RoleModels = Record<string, RoleConfig>;
type SwarmFile = { maxWorkers?: number; models?: RoleModels; compaction?: { model?: string | string[] } };
export type SwarmConfig = { models: RoleModels; compactionModels: string[]; maxWorkers: number };

function readConfig(path: string): SwarmFile {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`Cannot read ${path}: ${e instanceof Error ? e.message : e}`);
  }
  let config: unknown;
  try {
    config = JSON.parse(text);
  } catch (e) {
    throw new Error(`Invalid JSON in ${path}: ${e instanceof Error ? e.message : e}`);
  }
  if (!Value.Check(configSchema, config)) {
    const issue = [...Value.Errors(configSchema, config)][0];
    throw new Error(`Invalid ${path}: ${issue ? `${issue.instancePath || "/"} ${issue.message}` : "unexpected value"}`);
  }
  return config as SwarmFile;
}

/** A role's models in order, whichever way they were written. */
export const roleModels = ({ model }: RoleConfig): RoleModel[] => [model ?? []].flat().map((entry) => typeof entry === "string" ? { id: entry } : entry);

/** `spread` belongs to the model list it was written for, so a role with its own list doesn't inherit it. */
function override({ spread, ...base }: RoleConfig, role: RoleConfig): RoleConfig {
  return { ...base, ...(spread !== undefined && !role.model && { spread }), ...role };
}

/** Global swarm.json, with a trusted project's file overriding it field by field for each role. */
export function loadConfig(ctx: Pick<ExtensionContext, "cwd" | "isProjectTrusted">): SwarmConfig {
  const global = readConfig(join(getAgentDir(), "swarm.json"));
  // An untrusted repository must not choose where the user's code and quota go.
  const project = ctx.isProjectTrusted() ? readConfig(join(ctx.cwd, CONFIG_DIR_NAME, "swarm.json")) : {};
  const merged = new Map(Object.entries(global.models ?? {}));
  for (const [role, value] of Object.entries(project.models ?? {})) merged.set(role, override(merged.get(role) ?? {}, value));
  return {
    models: Object.fromEntries(merged),
    compactionModels: [project.compaction?.model ?? global.compaction?.model ?? []].flat(),
    maxWorkers: project.maxWorkers ?? global.maxWorkers ?? 12,
  };
}

/** The longest role equal to a member's name or to a prefix before "-". */
function roleOf(models: RoleModels, name: string) {
  return Object.keys(models)
    .filter((key) => key !== "default" && (name === key || name.startsWith(`${key}-`)))
    .sort((a, b) => b.length - a.length)[0] ?? "default";
}

/** Settings for a member: "default", overridden by its role. A limit counts one role, so it isn't inherited. */
export function roleConfig(models: RoleModels, name: string): RoleConfig {
  const role = roleOf(models, name);
  if (role === "default") return models.default ?? {};
  const { max: _, ...base } = models.default ?? {};
  return override(base, models[role]);
}

/** Why these workers can't join the live ones, if a limit is reached. */
export function limitReached({ models, maxWorkers }: Pick<SwarmConfig, "models" | "maxWorkers">, live: string[], added: string[]) {
  const reuse = "Give the work to a live worker, or kill one that is finished. Don't work around the limit with another name.";
  if (live.length + added.length > maxWorkers) return `Maximum ${maxWorkers} live workers plus monitor. ${reuse}`;
  for (const role of new Set(added.map((name) => roleOf(models, name)))) {
    const max = models[role]?.max;
    const same = (name: string) => roleOf(models, name) === role;
    const current = live.filter(same);
    if (max && current.length + added.filter(same).length > max)
      return `Maximum ${max} live ${role} worker${max > 1 ? "s" : ""} (swarm.json). Live: ${current.map((name) => `@${name}`).join(", ") || "none"}. ${reuse}`;
  }
}

/** Tells the coordinator the limits the user set. */
export function describeLimits({ models, maxWorkers }: Pick<SwarmConfig, "models" | "maxWorkers">) {
  const limits = [
    ...(maxWorkers < 12 ? [`${maxWorkers} in total`] : []),
    ...Object.entries(models).flatMap(([role, { max }]) => max ? [`${max} ${role === "default" ? "without a configured role" : role}`] : []),
  ];
  return limits.length ? `The user limits live workers: at most ${limits.join(", ")}. Reuse waiting workers for new work.` : "";
}

/** Tells the coordinator which names select a configured model. */
export function describeRoles(models: RoleModels) {
  const roles = Object.keys(models).filter((role) => !["default", "monitor", "narrator"].includes(role));
  const spread = (role: string) => {
    const config = roleConfig(models, role);
    const list = roleModels(config);
    return list.length > 1 && (config.spread || list.some(({ weight }) => weight !== undefined)) ? list.map(({ id }) => id) : undefined;
  };
  const shared = [...roles, "default"].filter(spread);
  const choice = shared.length
    ? `Swarm spreads workers over several models to share the load: ${shared.map((role) => `${role === "default" ? "any other name" : role}: ${spread(role)!.join(", ")}`).join("; ")}. Omit model so it picks one. Name one of these models only when the task gives a specific reason; the others stay its fallbacks.`
    : "";
  if (!roles.length) return choice;
  const list = roles.map((role) => {
    const { skills } = models[role];
    const [first] = roleModels(models[role]);
    const details = [...(first && !spread(role) ? [first.id] : []), ...(skills?.length ? [`skills: ${skills.join(", ")}`] : [])];
    return `${role}${details.length ? ` (${details.join("; ")})` : ""}`;
  }).join(", ");
  return [`The user configured these worker roles: ${list}. Name a worker with that role, or role-suffix such as ${roles[0]}-api, and omit model so its configuration applies.`, choice].filter(Boolean).join(" ");
}
