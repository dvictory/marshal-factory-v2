import { SLACK_COMMAND, SLACK_SHORTCUT } from "./request";

export const SLACK_PATHS = { commands: "/api/slack/commands", interactions: "/api/slack/interactions", linkCallback: "/account/link/slack/callback" } as const;

export const SLACK_BOT_SCOPES = ["chat:write", "chat:write.public", "channels:join", "im:write", "commands", "channels:history", "groups:history", "im:history"] as const;

/** People's browsers open `baseUrl`; Slack's servers call `webhookOrigin`. */
export function slackManifest(baseUrl: string, webhookOrigin: string) {
  const called = (path: string) => new URL(path, webhookOrigin).href;
  return {
    display_information: { name: "Marshal Factory", description: "Files jobs for the factory and tells you when one needs you.", background_color: "#1f2937" },
    features: {
      bot_user: { display_name: "factory", always_online: true },
      slash_commands: [{ command: SLACK_COMMAND, url: called(SLACK_PATHS.commands), description: "File a job for the factory", usage_hint: "[what to build] | help", should_escape: false }],
      shortcuts: [{ name: "Send to factory", type: "message", callback_id: SLACK_SHORTCUT, description: "File this message as a factory job" }],
    },
    oauth_config: { redirect_urls: [new URL(SLACK_PATHS.linkCallback, baseUrl).href], scopes: { user: ["openid", "profile"], bot: [...SLACK_BOT_SCOPES] } },
    settings: { interactivity: { is_enabled: true, request_url: called(SLACK_PATHS.interactions) }, org_deploy_enabled: false, socket_mode_enabled: false, token_rotation_enabled: false },
  };
}
