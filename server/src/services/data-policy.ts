// Provider data policies and the `auto_free` privacy filter.
//
// `auto_free` routes like `auto`, but only over platforms whose published data
// policy says API traffic is not used to train or improve models (and, at the
// strict level, is not retained at all). The verdicts below come from each
// provider's own privacy policy / terms / DPA, read on the date in `reviewed`,
// for the tier this gateway actually uses (free keys / keyless access — many
// providers train on free traffic but not on paid traffic).
//
// Rules the table follows:
//   - A platform not listed here, and `custom` (any user-added endpoint), is
//     'unknown' and therefore never eligible until the operator says so: a
//     privacy filter must fail closed.
//   - A gateway/router counts as compliant only when its policy also binds the
//     upstream providers it forwards to. "We don't train, but upstreams may" is
//     'unknown': the prompt still reaches someone who may.
//   - Any secondary use of content (evaluation datasets, data licensing, a
//     third party labelling prompts, public galleries) is not "no training".
//
// Policies change. The operator can override any platform (Settings → Privacy)
// — e.g. after opting out of training on a provider account, or for a custom
// endpoint that is their own self-hosted model — and overrides win over this
// table. Re-review the table when it is older than a few months.

import type { Platform } from '@freellmapi/shared/types.js';
import { getDb, getSetting, setSetting } from '../db/index.js';

/** Strongest first. */
export const DATA_POLICIES = ['zero_retention', 'no_training', 'trains', 'unknown'] as const;
export type DataPolicy = typeof DATA_POLICIES[number];

/** The minimum policy `auto_free` accepts. */
export const AUTO_FREE_LEVELS = ['no_training', 'zero_retention'] as const;
export type AutoFreeLevel = typeof AUTO_FREE_LEVELS[number];

export interface PlatformDataPolicy {
  policy: DataPolicy;
  /** What is kept, and for how long, as the provider documents it. */
  retention: string;
  /** Free-vs-paid differences or caveats worth showing the operator. */
  note?: string;
  /** The official page the verdict rests on ('' when none was found). */
  source: string;
  /** YYYY-MM-DD the source was read. */
  reviewed: string;
}

const REVIEWED = '2026-12-10';

function entry(policy: DataPolicy, retention: string, source: string, note?: string): PlatformDataPolicy {
  return { policy, retention, source, reviewed: REVIEWED, ...(note ? { note } : {}) };
}

// Built-in verdicts. Keep alphabetical inside each group so a re-review diff
// stays readable.
export const BUILTIN_DATA_POLICIES: Readonly<Partial<Record<Platform, PlatformDataPolicy>>> = {
  // ── Not retained and not used for training ───────────────────────────────
  cerebras: entry('zero_retention', 'Inference inputs and outputs not retained; account and usage metrics only.', 'https://www.cerebras.ai/privacy-policy'),
  cloudflare: entry('zero_retention', 'Stateless inference: nothing kept after the response; operational metadata only (unless AI Gateway logging is turned on).', 'https://developers.cloudflare.com/workers-ai/platform/data-usage/'),
  ollama: entry('zero_retention', 'Cloud prompts and responses processed transiently, never stored or logged; usage metadata only.', 'https://docs.ollama.com/cloud/faq'),
  ovh: entry('zero_retention', 'Only what billing needs is kept; data never stored or reused.', 'https://www.ovhcloud.com/en/public-cloud/ai-endpoints/', 'Verdict rests on the product pages; the contractual AI Endpoints conditions were not reviewed.'),
  aion: entry('zero_retention', 'Request content not stored; metadata (model, tokens, cost, IP) up to 12 months.', 'https://aionlabs.ai/privacy/'),
  cheapllm: entry('zero_retention', 'Prompts and answers never written to disk; request metadata 13 months. Runs on its own rented GPUs, no third party.', 'https://cheapllm.shop/privacy'),
  simplellm: entry('zero_retention', 'Contents held in RAM during processing only; usage metadata 12 months. EU (Germany) hosting.', 'https://simplellm.eu/datenschutz'),

  // ── Not used for training (may be retained for a while) ──────────────────
  groq: entry('no_training', 'Not retained by default; temporary logs (max 30 days) only for reliability/abuse cases.', 'https://console.groq.com/docs/your-data', 'Turn on Zero Data Retention in Groq Data Controls to remove the 30-day exception, then mark Groq "zero retention" here.'),
  sambanova: entry('no_training', 'Prompts and completions not stored per the developer page; ToS allows storage only as needed for the service.', 'https://sambanova.ai/solutions/developers-enterprise'),
  volcengine: entry('no_training', 'Not stored by default; abuse-flagged content and opt-in caching/logging excepted.', 'https://docs.volcengine.com/docs/ark/volcengine-ark-platform-terms?lang=zh', 'Free tokens earned through the "collaboration reward program" come with consent to training — do not use those.'),
  gizmo: entry('no_training', 'Conversations stored as agent content while the account is active.', 'https://gizmoplatforms.com/privacy'),
  iteracompute: entry('no_training', 'No fixed period; session/cache/debug records possible. Subprocessors bound by the same no-training rule.', 'https://iteracompute.com/privacy.html'),
  moondream: entry('no_training', 'Content kept only as long as needed to provide the service.', 'https://moondream.ai/terms'),
  nabh: entry('no_training', 'Usage logs hold metadata only, never prompt text; inference providers do not train on it either.', 'https://nabh.cloud/privacy/'),
  novai: entry('no_training', 'Metadata logged for billing/abuse; some trial content may be kept for security review.', 'https://aiapi-pro.com/docs'),
  plugsky: entry('no_training', 'Prompts and completions 0 days on its systems; metadata 13 months. Upstreams may keep short-lived abuse logs.', 'https://plugsky.com/legal/privacy', 'Free-tier failover reaches third-party providers under their own short-lived log terms.'),
  radeon: entry('no_training', 'Prompts and outputs kept on a rolling 2-day window (longer for abuse/legal cases).', 'https://amd-aim.github.io/radeon-cloud-docs/api/terms/', 'Trial service: AMD asks not to send confidential data.'),
  sail: entry('no_training', 'DPA: processed in memory, not stored persistently; ToS says responses may be stored.', 'https://docs.sailresearch.com/dpa'),
  speka: entry('no_training', 'Prompt content not logged; responses kept 24h only with an Idempotency-Key.', 'https://speka.me/privacy'),

  // ── Train on / reuse content (excluded) ──────────────────────────────────
  cohere: entry('trains', 'Trial: no fixed period stated.', 'https://cohere.com/privacy', 'Trial-key inputs and outputs may be used for R&D and product improvement; paid accounts get an opt-out.'),
  google: entry('trains', 'Unpaid: retained for product improvement with human review.', 'https://ai.google.dev/gemini-api/terms', 'Free-tier content improves Google products and may be read by human reviewers. Paid quota, and users in the EEA/Switzerland/UK, get the no-training terms — override if that applies to your keys.'),
  kilo: entry('trains', 'Depends on the upstream provider.', 'https://kilo.ai/docs/gateway/models-and-providers', 'Free routes may go to providers that log prompts and use them to improve their services.'),
  llm7: entry('trains', 'Raw prompts up to 1 day; anonymised datasets kept indefinitely.', 'https://github.com/chigwell/llm7.io/blob/main/PRIVACY.md', 'Interaction data becomes anonymised AI/ML datasets that may be licensed to third parties.'),
  mistral: entry('trains', 'No fixed period; ZDR on request for pay-as-you-go only.', 'https://help.mistral.ai/en/articles/347617-do-you-use-my-user-data-to-train-your-artificial-intelligence-models', 'Experiment-plan traffic trains by default. After turning off "Anonymous improvement data" in the Mistral console, override Mistral to "no training".'),
  nvidia: entry('trains', 'Logged, no period stated.', 'https://assets.ngc.nvidia.com/products/api-catalog/legal/NVIDIA%20API%20Trial%20Terms%20of%20Service.pdf', 'Trial endpoints: usage logged for security and to improve NVIDIA products; do not send confidential data.'),
  opencode: entry('trains', 'Per model: zero retention for some, retained for improvement for others.', 'https://opencode.ai/docs/zen/', 'Several free promotional models use collected data to improve the model; the line-up changes often.'),
  reka: entry('trains', 'Kept as long as necessary.', 'https://reka.ai/privacy-policy', 'Free use, including promotional API credits, may be used to train Reka models.'),
  xfyun: entry('trains', 'No period stated.', 'https://www.xfyun.cn/doc/total_sdk_privacy/spark_privacy.html', 'De-identified data may be used for research, including model training.'),
  agnes: entry('trains', 'No period stated.', 'https://app.agnes-ai.com/privacy', 'User content may be used to improve models unless opted out.'),
  ainative: entry('trains', '365 days (scope unspecified).', 'https://ainative.studio/privacy', 'API data included by default in de-identified datasets that may be licensed for AI training.'),
  electronhub: entry('trains', 'Content not kept by ElectronHub; metadata 30 days.', 'https://docs.electronhub.ai/billing/privacy-security', 'Providers behind :free / experimental models may train on prompts and outputs.'),
  experiential: entry('trains', 'Free plans store content; training-eligible content may be kept beyond 30 days.', 'https://experientiallabs.ai/privacy', 'Free plans are enrolled in the Data Licensing Program with no opt-out.'),
  freeinference: entry('trains', 'All prompts and responses may be logged.', 'https://freeinference.org/terms', 'Research service: anonymised derived data may be published.'),
  logfare: entry('trains', 'Every request logged after a best-effort PII scrub; IPs 90 days.', 'https://logfare.ai/privacy', 'Scrubbed content goes into evaluation datasets by default on the free service.'),
  lucidity: entry('trains', 'Diagnostic logs 30 days; training data not deletable per account.', 'https://lucidity.sh/privacy.html', 'Composite collects prompts and responses for training by default.'),
  requesty: entry('trains', 'With logging on (default), prompts and outputs up to 30 days.', 'https://www.requesty.ai/privacy', 'Its no-charge models are all "training permitted" upstream routes.'),
  sealion: entry('trains', 'No period stated; responses may be cached.', 'https://sea-lion.ai/terms-of-use/', 'Submitted content may be used to develop and improve the services.'),
  septor: entry('trains', 'Raw bodies not kept past streaming; ~200-char moderation preview.', 'https://septorlabs.com/privacy-policy', 'Free-tier traffic goes to aggregators with no DPA that may keep payloads for evaluation or research.'),
  typhoon: entry('trains', 'No period stated.', 'https://opentyphoon.ai/tac', 'Perpetual right to use inputs to develop and train its models.'),

  // ── Researched, no guarantee (excluded until the operator decides) ───────
  aihorde: entry('unknown', 'Kept until retrieval/expiry; moderation records for filtered prompts.', 'https://aihorde.net/faq', 'Volunteer workers run modifiable software and can technically read or save prompts.'),
  huggingface: entry('unknown', 'Router does not store bodies; upstream providers apply their own policies.', 'https://huggingface.co/docs/inference-providers/security', 'Data handling depends on the provider each request is routed to.'),
  longcat: entry('unknown', 'Network logs at least 6 months.', 'https://longcat.chat/platform/private/zh/POLICY.html', 'No explicit API training clause; de-identified data may be used to improve services.'),
  modelscope: entry('unknown', 'unknown', '', 'No official statement on API-Inference data use found.'),
  openrouter: entry('unknown', 'OpenRouter logs metadata only; upstream retention varies per endpoint.', 'https://openrouter.ai/docs/guides/privacy/provider-logging', 'Some free endpoints are served by providers that train or log.'),
  pollinations: entry('unknown', 'Processed transiently; response cache up to 30 days.', 'https://pollinations.ai/privacy', 'Pollinations does not train, but community-hosted models follow their own providers\' terms.'),
  qianfan: entry('unknown', 'Inputs/outputs may be reviewed for compliance.', 'https://cloud.baidu.com/doc/qianfan/s/Mmk5a8wjk', 'No-training promise covers uploaded datasets only, not API prompts.'),
  siliconflow: entry('unknown', 'No retention period stated.', 'https://docs.siliconflow.com/en/legals/terms-of-service', 'Data used solely to provide the service, but no explicit no-training statement.'),
  zhipu: entry('unknown', 'Not specified.', 'https://docs.z.ai/legal-agreement/terms-of-use', 'Z.ai (global) API terms exclude training; the default host is open.bigmodel.cn, whose terms were not verified. With a z.ai key, override to "no training".'),
  aclide: entry('unknown', 'Metadata only; optional redacted copy 90 days.', 'https://aclide.com/en/privacy', 'Silent on training; forwards to the selected model provider. Service discontinued.'),
  airforce: entry('unknown', 'Request logs and content kept for abuse/fraud detection, no period.', 'https://api.airforce/privacy', 'Data used to improve the platform; upstream providers under their own terms.'),
  anyapi: entry('unknown', 'No period for prompts.', 'https://anyapi.ai/terms', 'Undisclosed upstream providers; training not addressed.'),
  apinex: entry('unknown', 'unknown', '', 'No privacy policy or terms published.'),
  bai: entry('unknown', 'unknown', '', 'No readable official policy.'),
  bazaarlink: entry('unknown', 'Failed requests and safety samples may be kept in full.', 'https://bazaarlink.ai/privacy', 'Does not train itself; upstream providers may.'),
  beatapi: entry('unknown', 'Prompts and outputs kept as long as needed, no fixed period.', 'https://beatapi.io/privacy-policy', 'No-training statement covers realtime video only.'),
  blaze: entry('unknown', 'unknown', '', 'No privacy policy or terms published.'),
  blockrun: entry('unknown', 'unknown', '', 'No official policy found.'),
  clod: entry('unknown', 'Content logging configurable; technical data 12 months.', 'https://www.clod.io/privacy', 'Does not train itself; upstream providers not named or bound.'),
  dreamprompting: entry('unknown', 'No period stated.', 'https://dreamprompting.com/privacy', 'Routes to free tiers of other providers; prompts may be publicly visible.'),
  freemodel: entry('unknown', 'Chat text not stored; Responses API conversations 180 days.', 'https://freemodel.in/privacy', 'Does not train itself; upstream providers under their own terms.'),
  inferbase: entry('unknown', 'Prompts and responses up to 90 days.', 'https://inferbase.ai/privacy', 'The last user message of stored requests is sent daily to a third party (DeepInfra) for task labelling.'),
  jamai: entry('unknown', 'Usage data 12 months.', 'https://www.jamaibase.com/privacy', 'Silent on training; content sent to LLM providers such as OpenAI and Cohere.'),
  kenari: entry('unknown', 'API content not stored; metadata kept.', 'https://kenari.id/en/privacy', 'Silent on training; upstream providers under their own terms.'),
  kiosapi: entry('unknown', 'unknown', '', 'No readable official policy.'),
  llmkiwi: entry('unknown', 'Prompts kept as long as needed.', 'https://llm.kiwi/privacy-policy', 'Silent on training and on upstream providers.'),
  llmtr: entry('unknown', 'Bodies not kept in the billing DB; other logs unstated.', 'https://llmtr.com/privacy', 'Data handling depends on the selected upstream provider.'),
  nara: entry('unknown', 'Content not stored (zero retention at the router).', 'https://router.bynara.id/privacy', 'Upstream provider retention and training not guaranteed.'),
  navy: entry('unknown', 'unknown', '', 'No readable official policy.'),
  onomeo: entry('unknown', 'Excerpts of the last 100 calls kept up to 30 days.', 'https://onomeo.com/privacy', 'Does not train itself; upstream providers may, especially on free tiers.'),
  orcarouter: entry('unknown', 'Content in transit only; metadata 13 months.', 'https://www.orcarouter.ai/privacy-policy', 'Forwards to OpenAI, Anthropic, Google, Together, Groq without binding their practices.'),
  powertokens: entry('unknown', 'Kept as long as reasonably necessary.', 'https://powertokens.ai/privacy-policy', 'Data may be used to improve services; no upstream zero-retention guarantee.'),
  puter: entry('unknown', 'unknown', 'https://puter.com/privacy', 'Policy does not address AI prompts or upstream providers.'),
  routeway: entry('unknown', 'Prompts and responses not stored.', 'https://routeway.ai/privacy', 'Silent on training; disclaims upstream handling.'),
  router9: entry('unknown', 'Full request/response stored 7 days on Free.', 'https://router9.com/privacy', 'Does not train itself; does not control upstream providers.'),
  tokenreply: entry('unknown', 'Content handled transiently.', 'https://tokenreply.com/privacy-policy', 'Does not train itself; upstream providers not guaranteed.'),
  unorouter: entry('unknown', 'IP erased after 30 days; upstream retention varies.', 'https://unorouter.com/en/privacy', 'Some upstream providers retain or train; flagged per model.'),
  waterfall: entry('unknown', 'Responses may be cached 24h.', 'https://getwaterfall.org/trust/', 'Prompts pass through upstream providers under their terms, including zero-cost OpenRouter routes.'),
  xkiro: entry('unknown', 'Failed requests ~12h; metadata kept.', 'https://xkiro.com/privacy', 'Silent on training; forwards to model providers.'),
  zro: entry('unknown', 'Free daily allowance content and logs may be kept.', 'https://zro.moonmath.ai/terms', 'The free daily allowance is explicitly excluded from the no-training and zero-retention terms.'),
};

const RANK: Record<DataPolicy, number> = { zero_retention: 3, no_training: 2, trains: 0, unknown: 0 };

const OVERRIDES_SETTING = 'data_policy_overrides';
const LEVEL_SETTING = 'auto_free_min_level';

function isDataPolicy(value: unknown): value is DataPolicy {
  return typeof value === 'string' && (DATA_POLICIES as readonly string[]).includes(value);
}

/** Operator overrides, platform → policy. Malformed JSON reads as none. */
export function getDataPolicyOverrides(): Record<string, DataPolicy> {
  const raw = getSetting(OVERRIDES_SETTING);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, DataPolicy> = {};
    for (const [platform, policy] of Object.entries(parsed)) {
      if (isDataPolicy(policy)) out[platform] = policy;
    }
    return out;
  } catch {
    return {};
  }
}

/** Set (or, with null, clear) one platform's override. Returns all overrides. */
export function setDataPolicyOverride(platform: string, policy: DataPolicy | null): Record<string, DataPolicy> {
  const overrides = getDataPolicyOverrides();
  if (policy == null) delete overrides[platform];
  else overrides[platform] = policy;
  setSetting(OVERRIDES_SETTING, JSON.stringify(overrides));
  return overrides;
}

export function getAutoFreeLevel(): AutoFreeLevel {
  const raw = getSetting(LEVEL_SETTING);
  return raw === 'zero_retention' ? 'zero_retention' : 'no_training';
}

export function setAutoFreeLevel(level: AutoFreeLevel): AutoFreeLevel {
  setSetting(LEVEL_SETTING, level);
  return level;
}

export interface EffectiveDataPolicy {
  policy: DataPolicy;
  origin: 'override' | 'builtin' | 'default';
}

export function effectiveDataPolicy(
  platform: string,
  overrides: Record<string, DataPolicy> = getDataPolicyOverrides(),
): EffectiveDataPolicy {
  const override = overrides[platform];
  if (override) return { policy: override, origin: 'override' };
  const builtin = BUILTIN_DATA_POLICIES[platform as Platform];
  if (builtin) return { policy: builtin.policy, origin: 'builtin' };
  return { policy: 'unknown', origin: 'default' };
}

/** Whether a policy meets an `auto_free` level. */
export function meetsLevel(policy: DataPolicy, level: AutoFreeLevel): boolean {
  return RANK[policy] >= RANK[level];
}

/**
 * The predicate `auto_free` routes with: reads the overrides and level once,
 * so filtering a whole chain costs one settings read, not one per row.
 */
export function privatePlatformPredicate(): (platform: string) => boolean {
  const overrides = getDataPolicyOverrides();
  const level = getAutoFreeLevel();
  return platform => meetsLevel(effectiveDataPolicy(platform, overrides).policy, level);
}

/**
 * Every platform in the catalog that `auto_free` must never reach. Seeded into
 * the fallback state's skipPlatforms so no path — a sticky session model, an
 * exploration probe, a failover — can leave the private pool, whatever chain
 * the router was handed.
 */
export function privacyBlockedPlatforms(): Set<string> {
  const allowed = privatePlatformPredicate();
  const rows = getDb().prepare('SELECT DISTINCT platform FROM models').all() as Array<{ platform: string }>;
  return new Set(rows.map(r => r.platform).filter(p => !allowed(p)));
}

/**
 * Seed a request's fallback state for an `auto_free` route: every blocked
 * platform goes into skipPlatforms, which routeRequest checks for every
 * candidate — including a sticky/preferred model it injects outside the chain.
 * No-op for any other request.
 */
export function applyPrivacyGuard(
  state: { skipPlatforms: Set<string> },
  resolved: { privateOnly?: boolean } | undefined,
): void {
  if (!resolved?.privateOnly) return;
  for (const platform of privacyBlockedPlatforms()) state.skipPlatforms.add(platform);
}

export interface PlatformDataPolicyView {
  platform: string;
  /** The built-in verdict and its source, or null when never researched. */
  builtin: PlatformDataPolicy | null;
  override: DataPolicy | null;
  effective: DataPolicy;
  /** Whether `auto_free` may route to it at the current level. */
  eligible: boolean;
  /** Has at least one enabled chat model in the catalog. */
  inCatalog: boolean;
  /** Has at least one enabled key. */
  hasKey: boolean;
}

/**
 * Every platform the operator may need to judge: the researched ones, every
 * platform with catalog rows, and every platform with a key (custom endpoints
 * included). Keyed-and-routable first, so what can actually serve traffic
 * comes to the top of the Settings list.
 */
export function listPlatformDataPolicies(): { level: AutoFreeLevel; platforms: PlatformDataPolicyView[] } {
  const db = getDb();
  const overrides = getDataPolicyOverrides();
  const level = getAutoFreeLevel();
  const inCatalog = new Set((db.prepare('SELECT DISTINCT platform FROM models WHERE enabled = 1').all() as Array<{ platform: string }>).map(r => r.platform));
  const keyed = new Set((db.prepare('SELECT DISTINCT platform FROM api_keys WHERE enabled = 1').all() as Array<{ platform: string }>).map(r => r.platform));
  const all = new Set<string>([...Object.keys(BUILTIN_DATA_POLICIES), ...inCatalog, ...keyed, ...Object.keys(overrides)]);
  const platforms = [...all].map((platform): PlatformDataPolicyView => {
    const effective = effectiveDataPolicy(platform, overrides).policy;
    return {
      platform,
      builtin: BUILTIN_DATA_POLICIES[platform as Platform] ?? null,
      override: overrides[platform] ?? null,
      effective,
      eligible: meetsLevel(effective, level),
      inCatalog: inCatalog.has(platform),
      hasKey: keyed.has(platform),
    };
  });
  platforms.sort((a, b) =>
    Number(b.hasKey && b.inCatalog) - Number(a.hasKey && a.inCatalog)
    || Number(b.eligible) - Number(a.eligible)
    || a.platform.localeCompare(b.platform));
  return { level, platforms };
}

/** Platform ids an override may be stored for (rejects arbitrary keys). */
export function isKnownPolicyPlatform(platform: string): boolean {
  if (platform in BUILTIN_DATA_POLICIES || platform === 'custom') return true;
  const db = getDb();
  return !!db.prepare('SELECT 1 FROM models WHERE platform = ? LIMIT 1').get(platform)
    || !!db.prepare('SELECT 1 FROM api_keys WHERE platform = ? LIMIT 1').get(platform);
}
