import { Plugin, SettingsPage } from "@opencode/plugin/gui";

export default Plugin.define({
  i18n: { en: { title: "Tier Router", witness: "GUI loaded" }, fr: { title: "Tier Router", witness: "GUI chargée" } },
  setup(ctx) {
    const ui = ctx.ui;
    ctx.add(SettingsPage, {
      id: "tier-router",
      icon: "server",
      get title() {
        return ctx.t("title");
      },
      get entries() {
        return [{ id: "witness", title: ctx.t("title") }];
      },
      render: () => (
        <ui.SettingsLayout title={ctx.t("title")}>
          <ui.SettingsSection>
            <ui.SettingsRow id="witness" title={ctx.t("witness")}>
              <span>ok</span>
            </ui.SettingsRow>
          </ui.SettingsSection>
        </ui.SettingsLayout>
      ),
    });
  },
});
