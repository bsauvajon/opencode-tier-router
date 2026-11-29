import { Plugin } from "@opencode/plugin";
import { ALIAS_ID, registerAlias } from "./src/alias";

export default Plugin.define({
  id: "tier-router",
  async setup(ctx) {
    await registerAlias(ctx, {
      providers: (ctx.options.providers as string[] | undefined) ?? ["opencode-go"],
      aliasID: ALIAS_ID,
      sourceModelID: (ctx.options.sourceModelID as string | undefined) ?? "glm-5.3-flash",
    });
  },
});
