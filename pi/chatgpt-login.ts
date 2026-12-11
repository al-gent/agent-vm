import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

async function readChatGPTLogin() {
  const helper = join(homedir(), ".pi", "agent", "bin", "chatgpt-credential");
  const access = execFileSync(helper, { encoding: "utf8", timeout: 15000 }).trim();
  const claims = JSON.parse(Buffer.from(access.split(".")[1], "base64url").toString());
  return {
    access,
    expires: (claims.exp - 120) * 1000,
    refresh: "",
    accountId: claims["https://api.openai.com/auth"]?.chatgpt_account_id,
  };
}

export default function (pi: ExtensionAPI) {
  pi.registerProvider("openai-codex", {
    oauth: {
      name: "ChatGPT (VM Codex login)",
      login: readChatGPTLogin,
      refreshToken: readChatGPTLogin,
      getApiKey: (credential) => credential.access,
    },
  });
}
