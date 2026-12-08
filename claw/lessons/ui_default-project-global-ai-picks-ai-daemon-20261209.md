# Default project could not use a Global AI on the picked daemon

## Symptom
In the Default project, choosing daemon A and then a Global AI did not run that
AI against A. Picking a Global entry just switched the Device to the AI's daemon
and created an ordinary local task there, and a Global AI on a shared daemon was
always greyed out ("shared with you; choose your own daemon for task code").
Every other project could keep its code daemon and run the AI elsewhere.

## Root cause
The earlier fix (`ui_default-project-no-global-ai-backend-20261003.md`) treated
the Default project as having no code daemon, so a Global entry became a
shortcut for "run locally on that daemon". The server mirrored it:
`resolveGlobalBackendMount` rejected any project without `daemonHost` /
`workspacePath`, so a real remote task was impossible.

## Fix
- Dialog: the Default project's code daemon is the selected Device, so Global
  options are computed exactly as for a bound project and the request carries
  `globalBackend` plus `agentHost` (the code daemon).
- Server: for the unbound default project, `agent_host` names the code daemon.
  The server asks that daemon for its home directory (a workspace-less
  `remote_exec`, which reports the cwd it ran in) and mounts a
  `remoteWorkspace` there — the same place a local Default task would start.
  Other unbound projects are still refused.
- CLI: `conductor task create --global-backend ... --daemon-host A` sends the
  same request.

## How to avoid next time
A "shortcut" that silently changes what the user picked (here: the daemon) is a
different feature, not the requested one. When extending a mode to a new kind
of project, state what each side (code daemon, AI daemon) is for that project
and keep the semantics identical to the existing modes.
