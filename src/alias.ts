import type { Plugin } from "@opencode/plugin";

export const ALIAS_ID = "auto";
export const ALIAS_NAME = "Auto (tier router)";

export interface AliasOptions {
  providers: string[];
  aliasID: string;
  sourceModelID: string;
}

/**
 * Adds an `auto` model to each configured provider. The model mirrors the
 * source model's limits so OpenCode never offers more than the weakest tier
 * can actually serve; capabilities are text-only until a request resolves.
 */
export async function registerAlias(
  ctx: Pick<Plugin.Context, "model">,
  options: AliasOptions,
): Promise<void> {
  const missing: string[] = [];
  await ctx.model.transform((editor) => {
    for (const providerID of options.providers) {
      const source = editor.get(providerID, options.sourceModelID);
      if (!source) {
        missing.push(`${providerID}/${options.sourceModelID}`);
        continue;
      }
      const limit = { ...source.limit };
      editor.update(providerID, options.aliasID, (model) => {
        model.name = ALIAS_NAME;
        model.limit = limit;
        model.capabilities = { tools: true, input: ["text"], output: ["text"] };
        model.variants = [];
      });
    }
  });
  if (missing.length > 0) {
    throw new Error(
      `tier-router: source model ${missing.join(", ")} not found in ${options.providers.join(", ")}`,
    );
  }
}
