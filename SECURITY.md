# Security

Please use the repository’s private vulnerability reporting form for security issues. If unavailable, open an issue requesting a private contact without including sensitive information or exploit details.

Plugins run with host privileges. Use separate DSH homes for unrelated trust boundaries. Recall can read other sessions, Bridge can deliver messages to other conversations, and automatic resume can continue actions after restart. Treat Skill installation and session deletion as privileged operations. Review the code and use a disposable profile before enabling plugins on important data.

Keep private URLs, credentials, accounts, traces and test recordings out of commits. Never attach raw session logs to bug reports. This repository does not distribute user profiles or service credentials.
