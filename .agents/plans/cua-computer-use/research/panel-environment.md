# Panel environment

Doctor first failed Claude subscription auth and Cursor discovery. claude 2.1.337 auth status reported loggedIn=false, authMethod=none. This is an authentication failure, not quota exhaustion, so native fallback is forbidden by implementation-plan.

The default cursor-agent symlinks to Grok agent-host and lacks required flags. An existing genuine Cursor 2026.12.04-3564be9 is installed at /home/punk1290/.local/share/cursor-agent/versions/2026.12.04-3564be9/cursor-agent. A per-command PATH prefix restored discovery without modifying installation, symlinks, login or configuration. Cursor authenticated access-token route verified, grok-4.7-high listed. Codex ChatGPT route verified by helper.

Rerunning doctor with that PATH left only Opus blocked. Proposal pass-1 records the same failure and runs other seats. To unblock, user runs `claude auth login` directly and selects their existing subscription. Do not paste credentials into chat. Then rerun doctor and only the missing seat against unchanged proposal-packet.md in a fresh output directory. Auth status is not evidence of paid API use or included quota.
