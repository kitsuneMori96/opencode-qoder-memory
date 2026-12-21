// Category taxonomy adapted from Qoder Memory (qoder-memory 0.1.5) for OpenCode.

export const GROUP_ORDER = [
  "user_profile",
  "specification",
  "fact",
  "experience_lessons",
  "others",
];

export const GROUP_DISPLAY = {
  user_profile: "User profile",
  specification: "Specifications",
  fact: "Facts",
  experience_lessons: "Experience lessons",
  others: "Others",
  ungrouped: "Ungrouped",
};

/** Categories that default to the global (user-level) scope when scopeKind is omitted. */
export const GLOBAL_DEFAULT_CATEGORIES = new Set([
  "user_information",
  "user_expertise",
  "user_interest",
  "user_habit",
  "user_relationship",
  "communication_style",
  "user_goal",
  "behavior_specification",
]);

/** @type {Record<string, {group: string, description: string, modes: string[]}>} */
export const CATEGORIES = {
  // User profile (global by default)
  user_information: {
    group: "user_profile",
    modes: ["general", "coding", "assistant"],
    description: "stable personal identity and attributes that improve personalization, e.g. role, language, city; never passwords, phone numbers, national IDs or other secrets",
  },
  user_expertise: {
    group: "user_profile",
    modes: ["general", "coding", "assistant"],
    description: "one skill domain and proficiency level",
  },
  user_interest: {
    group: "user_profile",
    modes: ["general", "coding", "assistant"],
    description: "one interest, hobby or long-term topic",
  },
  user_habit: {
    group: "user_profile",
    modes: ["general", "coding", "assistant"],
    description: "one habitual tool, method, routine or choice",
  },
  user_relationship: {
    group: "user_profile",
    modes: ["general", "coding", "assistant"],
    description: "one named person, team or organization with a lasting relationship to the user",
  },
  communication_style: {
    group: "user_profile",
    modes: ["general", "coding", "assistant"],
    description: "how the agent should talk: language, tone, verbosity, formatting; one aggregate per scope",
  },
  user_goal: {
    group: "user_profile",
    modes: ["general", "coding", "assistant"],
    description: "long-term goal the user intends to achieve; one aggregate per scope",
  },

  // Specifications
  behavior_specification: {
    group: "specification",
    modes: ["general", "coding", "assistant"],
    description: "how the agent acts across tasks; one aggregate per scope",
  },
  process_specification: {
    group: "specification",
    modes: ["general", "coding", "assistant"],
    description: "how work proceeds: ordering, approvals, handoffs, required checks",
  },
  content_specification: {
    group: "specification",
    modes: ["general", "coding", "assistant"],
    description: "information a deliverable must include or omit",
  },
  format_specification: {
    group: "specification",
    modes: ["general", "coding", "assistant"],
    description: "deliverable artifact format, structure, ordering, length and naming",
  },
  quality_specification: {
    group: "specification",
    modes: ["general", "coding", "assistant"],
    description: "acceptance criteria, accuracy, citations and eligible sources",
  },
  development_code_specification: {
    group: "specification",
    modes: ["coding"],
    description: "in-code writing rules: naming of symbols/files/modules/APIs/tests, formatting, idioms, comments",
  },
  development_architecture_specification: {
    group: "specification",
    modes: ["coding"],
    description: "cross-module design: layering, boundaries, dependency direction, API contracts, compatibility",
  },
  development_test_specification: {
    group: "specification",
    modes: ["coding"],
    description: "what tests contain: strategy, coverage, boundary cases, assertions",
  },
  task_assignment_specification: {
    group: "specification",
    modes: ["assistant"],
    description: "cross-endpoint task ownership: delegation scope, granularity, executor choice",
  },
  collaboration_specification: {
    group: "specification",
    modes: ["assistant"],
    description: "how assigned executors coordinate: concurrency, context, handoffs, conflicts, escalation",
  },

  // Facts
  domain_knowledge: {
    group: "fact",
    modes: ["general", "coding", "assistant"],
    description: "stable domain knowledge the user or project relies on",
  },
  project_introduction: {
    group: "fact",
    modes: ["coding"],
    description: "what the project is, its purpose, scope and users",
  },
  project_architecture: {
    group: "fact",
    modes: ["coding"],
    description: "project modules, layering, data flow and key design decisions",
  },
  project_tech_stack: {
    group: "fact",
    modes: ["coding"],
    description: "languages, frameworks, libraries, databases and tools the project uses",
  },
  project_engineering_configuration: {
    group: "fact",
    modes: ["coding"],
    description: "build, lint, test, CI, release and repository configuration",
  },
  project_environment_configuration: {
    group: "fact",
    modes: ["coding"],
    description: "runtime environment, machines, services, paths, ports and deployment setup",
  },
  executor_capability: {
    group: "fact",
    modes: ["assistant"],
    description: "what an available executor or tool can and cannot do",
  },

  // Experience lessons
  tool_usage_experience: {
    group: "experience_lessons",
    modes: ["general", "coding", "assistant"],
    description: "lessons about using a tool, CLI or MCP server effectively",
  },
  skill_usage_experience: {
    group: "experience_lessons",
    modes: ["general", "coding", "assistant"],
    description: "lessons about when and how to use a skill",
  },
  diagnosis_experience: {
    group: "experience_lessons",
    modes: ["general", "coding", "assistant"],
    description: "troubleshooting and root-cause patterns",
  },
  decision_experience: {
    group: "experience_lessons",
    modes: ["general", "coding", "assistant"],
    description: "reusable reasoning for choosing between options and trade-offs",
  },
  workflow_experience: {
    group: "experience_lessons",
    modes: ["general", "coding", "assistant"],
    description: "reusable multi-step workflows and when to apply them",
  },

  // Fallback
  others: {
    group: "others",
    modes: ["general", "coding", "assistant"],
    description: "uncategorized temporary storage; use only when no other category fits",
  },
};

export function normalizeMode(mode) {
  const m = String(mode ?? "").trim().toLowerCase();
  return m === "general" || m === "assistant" || m === "coding" ? m : "coding";
}

export function listCategories(mode) {
  const m = normalizeMode(mode);
  return Object.entries(CATEGORIES)
    .filter(([, meta]) => meta.modes.includes(m))
    .map(([code, meta]) => ({ code, ...meta }));
}

export function isKnownCategory(code, mode) {
  const c = String(code ?? "").trim();
  return CATEGORIES[c]?.modes.includes(normalizeMode(mode)) ?? false;
}

const CATEGORY_ALIASES = {
  other: "others",
  misc: "others",
  miscellaneous: "others",
  uncategorized: "others",
};

/**
 * Resolve a user/model supplied category to a canonical code for the mode.
 * Accepts case/space/hyphen variants ("Project Architecture" ->
 * "project_architecture") and a few safe aliases; returns null when unknown.
 */
export function resolveCategory(value, mode) {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  const m = normalizeMode(mode);
  const canonical = raw
    .toLowerCase()
    .replace(/[\s-]+/g, "_")
    .replace(/[^a-z0-9_]/g, "")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (isKnownCategory(raw, m)) return { code: raw, adjusted: false };
  if (isKnownCategory(canonical, m)) return { code: canonical, adjusted: canonical !== raw };
  const alias = CATEGORY_ALIASES[canonical];
  if (alias && isKnownCategory(alias, m)) return { code: alias, adjusted: true };
  // A mode-restricted category (e.g. development_* under general mode) is
  // accepted in its canonical spelling so the caller can decide how to fall
  // back; callers normally downgrade unknown/unsupported codes to "others".
  if (CATEGORIES[canonical]) return { code: canonical, adjusted: canonical !== raw, unsupported: !isKnownCategory(canonical, m) };
  return null;
}

export function categoryCodes(mode) {
  return listCategories(mode).map((c) => c.code);
}

export function categoryGroup(code) {
  return CATEGORIES[code]?.group ?? "others";
}

export function isGlobalDefaultCategory(code) {
  return GLOBAL_DEFAULT_CATEGORIES.has(code);
}

export function categoriesByGroup(mode) {
  const groups = new Map();
  for (const c of listCategories(mode)) {
    if (!groups.has(c.group)) groups.set(c.group, []);
    groups.get(c.group).push(c);
  }
  return groups;
}

export function categoryListText(mode) {
  return listCategories(mode)
    .map((c) => `- ${c.code} [${GROUP_DISPLAY[c.group] ?? c.group}]: ${c.description}`)
    .join("\n");
}
