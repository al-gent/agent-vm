# Agent VM

Run T3, Pi, Executor and Langfuse on one x86-64 exe.dev VM. A trusted operator can use T3 in a browser or run Pi over SSH. Everyone who can steer the profile can use its connected apps and the VM user's shell. Give web access and T3 pairing links only to people you trust with that access.

## Install

From your Mac, pick an available VM name. The default exeuntu image supplies Docker and systemd. Allow 8 GB RAM and 40 GB disk for the services and image pulls.

```sh
vm=my-agent-workspace
ssh exe.dev new --name="$vm" --memory=8GB --disk=40GB --no-email
ssh exe.dev share set-private "$vm"
ssh "$vm.exe.xyz" 'git clone https://github.com/al-gent/agent-vm.git && cd agent-vm && ./install'
ssh exe.dev share port "$vm" 3773
```

The installer prints your three HTTPS addresses. T3 uses `https://VM.exe.xyz/`, Executor uses `https://VM.exe.xyz:4400/`, and Langfuse uses `https://VM.exe.xyz:3000/`. Replace `VM` with the name you created. The exe.dev proxy authenticates visitors on all three. Docker volumes hold Executor and Langfuse data. Per-VM secrets live in `~/.config/agent-vm/` and T3 keeps its state in `~/.t3/`.

## Pair a browser

1. On the Mac run `ssh exe.dev share add "$vm" teammate@example.com` for the trusted teammate. They open the T3 URL and sign in to exe.dev with that email. A fresh private browser should reach the exe.dev sign-in screen.
2. Run `ssh "$vm.exe.xyz" '~/.local/bin/pair-browser'`. Give the teammate the one-time pairing link privately. It expires in ten minutes. Open it in the browser that completed exe.dev sign-in. On **Pair with this environment**, paste the printed token if the field is empty, then select **Continue**.
3. The workspace should show the VM project and provider status. Open **Toggle terminal drawer** and run `pi` on the VM. The new-thread composer uses T3's selected provider. To revoke a browser, revoke its T3 session and remove its exe.dev share.

## Account setup

SSH into the VM as the login user. Commands below use its `~/.local/bin` directory.

```sh
export PATH="$HOME/.local/bin:$PATH"
codex login --device-auth
connect-chatgpt
```

Complete the device login in your own ChatGPT account. Pi uses the VM login and refreshes through Codex. Run `connect-chatgpt` again after switching accounts. If your subscription offers a different model, select an available `openai-codex` model in Pi.

Open the Executor URL and create the first administrator and organization. On **Connect your assistant**, select **Skip for now** to continue to app setup. Use **Add app** and connect whichever services this VM should reach. Under **Account settings → Tokens**, create two organization-limited tokens for that organization, one for Pi and one for SSH administration. Run `connect-executor` and paste each token at its hidden prompt. Run `pi mcp list` to see Executor's tools, and `executor-admin --help` for SSH app management.

For Google, configure your web OAuth client with `https://VM.exe.xyz:4400/api/oauth/callback`. If the app needs host-supplied client credentials, set `EXECUTOR_OAUTH_GOOGLE_CLIENT_ID` and `EXECUTOR_OAUTH_GOOGLE_CLIENT_SECRET` in `~/.config/agent-vm/executor.env` on the VM and rerun `~/agent-vm/install`. Complete consent in the Executor dashboard. Supabase can use a separately connected account in its own app. Installation provisions neither integration.

## Greenwater read and trace

From the Mac, use the connected Google Calendar account for a minimal read.

```sh
ssh "$vm.exe.xyz" 'pi -p "Use Executor to get my primary Google calendar time zone. Request only fields=timeZone and return the zone."'
```

Alternatively, ask Pi to use Executor to get the name and region of one Supabase project by its ref. In Langfuse sign in as `operator@workspace.local` with the password printed privately over SSH by `sed -n 's/^LANGFUSE_PASSWORD=//p' ~/.config/agent-vm/.env`. Open project **Pi**, then the latest **Pi run**. Check the root request and answer, model generations, tool input, output, duration and status. Calendar time zone and selected Supabase project fields are recorded. Other tools use summaries. Trace text is truncated and credential patterns are redacted. Traces can still contain business data.

## Check and restart

`~/.local/bin/doctor` checks the three services, both Executor credentials, the ChatGPT sign-in, actual Pi MCP discovery, and an independent synthetic trace sent through the Collector and read back from Langfuse. Missing sign-ins are expected before onboarding. Copy the trace ID from a successful check.

```sh
ssh exe.dev restart "$vm"
# Once SSH is back
ssh "$vm.exe.xyz" 'cd agent-vm && ./install'
ssh "$vm.exe.xyz" '~/.local/bin/doctor --trace-id PREVIOUS_TRACE_ID'
```

Repeat the integration read and open the earlier Pi trace. The installer reuses the generated secrets and named volumes. To inspect startup, use `journalctl --user -u t3code` or `cd ~/.config/agent-vm && VM_HOST=$(hostname -f) docker compose ps`.
