# Agent Connector 0.2.0

- ac.yaml version 1 uses grouped Discord settings, flat program identity and explicit routes.
- Option selectors support `*`, `config/*` and exact slash paths; the example exposes chat and rerank models.
- `observation_ms` names the observer timeout without implying execution cancellation.
- Named application grants stay opaque; Zinc host modules live under `repl.modules`.
- Discord capability subprocesses require compiled `agc`; observation still never kills accepted workers.
- Environment values expand `${directory}`; the shipped example has no Linux-only paths or required retrieval resources.
- Compilation uses the ordinary module graph for assets/keyring; release archives include configuration and service
  examples.
- PA wire, presentation and Connector ledger schemas remain 1.
