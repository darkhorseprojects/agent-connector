# Release notes

Operational state is RAM-only. Prompt-free `/agent` calls update persistent-in-session overrides; `/reset` discards the
overlay and navigation. Standalone cancellation and disk incident commands are removed.

Command replies share the streaming formatter. Janet displays with Clojure highlighting. Fresh observation starts live;
restart does not recover partial output or delivery tracking. Existing credential storage remains unchanged.
