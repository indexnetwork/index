import { z } from "zod";

import { log } from "../shared/observability/log.js";
import { Timed } from "../shared/observability/performance.js";
import { createStructuredModel } from "../shared/agent/model.config.js";
import { invokeWithAbortSignal } from "../shared/agent/model-signal.js";

// ─── Response schema ───────────────────────────────────────────────────────────

export const NetworkThemeLabelOutputSchema = z.object({
  labels: z
    .array(z.string())
    .describe("One short lowercase label per group, in the order given, as the instructions describe. Empty string for a group that cannot be named safely."),
});

// ─── Input types ──────────────────────────────────────────────────────────────

export interface NetworkThemeLabelInput {
  /** Each group is a sample of intents that sit close together in meaning. */
  groups: string[][];
  /**
   * `theme` (default) names what a group is about; `gap` names who or what a
   * group of unanswered asks still needs, specific enough to know whom to invite.
   */
  kind?: "theme" | "gap";
}

const logger = log.lib.from("NetworkThemeLabeler");

const systemPrompt = `
You name the themes on a network's public activity dashboard. Anyone can read it.

You get numbered groups. Each group is a sample of what members asked for; the asks in a
group sit close together in meaning. Name each group with a short theme label.

RULES:
- Two to four lowercase words, a noun phrase, e.g. "seed fundraising", "cofounder search",
  "climate hardware", "design hiring", "meeting locally".
- Name what the group has in common, never one ask. Never reuse an ask's distinctive wording.
- No names of people, companies, products, projects, schools, events or places smaller than
  a broad region. No numbers, amounts, links or handles.
- If a group is sexual or romantic, medical, legal, about financial distress, religious,
  political, illegal, hateful or otherwise sensitive, return an empty string for it.
- Return exactly one label per group, in order.
`;

const gapPrompt = `
You name the gaps on a network's public activity dashboard. Anyone can read it.

You get numbered groups. Each group is a sample of asks that nobody in the network has
answered yet; the asks in a group sit close together in meaning. Name who or what each group
still needs, specific enough that the network's owner knows whom to invite.

RULES:
- Three to six lowercase words naming the kind of person or thing they need, e.g.
  "seed investors in climate", "react native contractors", "b2b sales cofounder",
  "pilot customers in healthcare", "hardware engineers for robotics".
- Name the person or thing needed, never an activity ("investors in fintech", not "fintech
  fundraising"). Never a vague category like "networking", "collaboration" or "exploration".
- Name what the group has in common, never one ask. Never reuse an ask's distinctive wording.
- No names of people, companies, products, projects, schools, events or places smaller than
  a broad region. No numbers, amounts, links or handles.
- If a group is sexual or romantic, medical, legal, about financial distress, religious,
  political, illegal, hateful or otherwise sensitive, return an empty string for it.
- Return exactly one label per group, in order.
`;

/**
 * Names the clusters of intents on a network's public dashboard. A model reads
 * a sample of each cluster and returns one aggregate label per cluster; no
 * intent text ever reaches the page.
 */
export class NetworkThemeLabeler {
  private model: ReturnType<typeof createStructuredModel>;

  constructor() {
    this.model = createStructuredModel("networkThemeLabeler", NetworkThemeLabelOutputSchema, {
      name: "network_theme_labels",
    });
  }

  /**
   * @param input - Samples of each cluster's intents.
   * @returns One label per group (null where it could not be named), or null when the call fails.
   */
  @Timed()
  public async invoke(input: NetworkThemeLabelInput): Promise<Array<string | null> | null> {
    if (input.groups.length === 0) return [];
    const clean = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 240);
    const prompt = input.groups
      .map((group, i) => `## Group ${i + 1}\n${group.map((s) => `- ${clean(s)}`).join("\n")}`)
      .join("\n\n");
    try {
      const result = await invokeWithAbortSignal(this.model, [{ role: "system", content: input.kind === "gap" ? gapPrompt : systemPrompt }, { role: "user", content: prompt }]);
      const parsed = NetworkThemeLabelOutputSchema.safeParse(result);
      if (!parsed.success) {
        logger.error("Schema validation failed", { error: parsed.error });
        return null;
      }
      return input.groups.map((_, i) => {
        const label = (parsed.data.labels[i] ?? "").replace(/\s+/g, " ").trim().toLowerCase().slice(0, input.kind === "gap" ? 60 : 40);
        return label || null;
      });
    } catch (error) {
      logger.error("Error during execution", { error });
      return null;
    }
  }
}
