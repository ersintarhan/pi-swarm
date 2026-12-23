import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { CONFIG_DIR_NAME, getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";

const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const satisfies readonly ThinkingLevel[];
const modelId = Type.String({ pattern: "^[^/\\s]+/\\S+$" });
const names = Type.Array(Type.String({ pattern: "\\S" }));
const roleSchema = Type.Object({
  model: Type.Optional(Type.Union([modelId, Type.Array(modelId, { minItems: 1 })])),
  thinking: Type.Optional(Type.Union(levels.map((level) => Type.Literal(level)))),
  tools: Type.Optional(names),
  skills: Type.Optional(names),
}, { additionalProperties: false });
const configSchema = Type.Object({
  models: Type.Optional(Type.Record(Type.String(), roleSchema)),
  compaction: Type.Optional(Type.Object({
    model: Type.Optional(Type.Union([modelId, Type.Array(modelId)])),
  }, { additionalProperties: false })),
}, { additionalProperties: false });
/** Models after the first are fallbacks, used when the one before reaches a limit. */
export type RoleConfig = { model?: string | string[]; thinking?: ThinkingLevel; tools?: string[]; skills?: string[] };
export type RoleModels = Record<string, RoleConfig>;
type SwarmFile = { models?: RoleModels; compaction?: { model?: string | string[] } };
export type SwarmConfig = { models: RoleModels; compactionModels: string[] };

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

/** Global swarm.json, with a trusted project's file overriding it field by field for each role. */
export function loadConfig(ctx: Pick<ExtensionContext, "cwd" | "isProjectTrusted">): SwarmConfig {
  const global = readConfig(join(getAgentDir(), "swarm.json"));
  // An untrusted repository must not choose where the user's code and quota go.
  const project = ctx.isProjectTrusted() ? readConfig(join(ctx.cwd, CONFIG_DIR_NAME, "swarm.json")) : {};
  const merged = new Map(Object.entries(global.models ?? {}));
  for (const [role, value] of Object.entries(project.models ?? {})) merged.set(role, { ...merged.get(role), ...value });
  return {
    models: Object.fromEntries(merged),
    compactionModels: [project.compaction?.model ?? global.compaction?.model ?? []].flat(),
  };
}

/** Settings for a member: "default", overridden by the longest role equal to its name or to a prefix before "-". */
export function roleConfig(models: RoleModels, name: string): RoleConfig {
  const role = Object.keys(models)
    .filter((key) => key !== "default" && (name === key || name.startsWith(`${key}-`)))
    .sort((a, b) => b.length - a.length)[0];
  return { ...models.default, ...(role ? models[role] : {}) };
}

/** Tells the coordinator which names select a configured model. */
export function describeRoles(models: RoleModels) {
  const roles = Object.entries(models).filter(([role]) => !["default", "monitor", "narrator"].includes(role));
  if (!roles.length) return "";
  const list = roles.map(([role, { model, skills }]) => {
    const details = [...(model ? [[model].flat()[0]] : []), ...(skills?.length ? [`skills: ${skills.join(", ")}`] : [])];
    return `${role}${details.length ? ` (${details.join("; ")})` : ""}`;
  }).join(", ");
  return `The user configured these worker roles: ${list}. Name a worker with that role, or role-suffix such as ${roles[0][0]}-api, and omit model so its configuration applies.`;
}
