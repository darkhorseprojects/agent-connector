# Agent Connector 0.2.0

- ac.yaml version 2 groups Discord authority/UI, flattens program identity and names routing explicitly.
- Option selectors support `*`, `config/*` and exact slash paths, with limits checked after expansion.
- `observation_ms` names the observer timeout without implying execution cancellation.
- Named application grants stay opaque; Zinc host modules live under `repl.modules`.
- Discord capability subprocesses require compiled `agc`; observation still never kills accepted workers.
- Environment values expand `${directory}`; the shipped example has no Linux-only paths or required retrieval resources.
- Compilation uses the ordinary module graph for assets/keyring; release archives include configuration and service
  examples.
- PA wire, presentation and Connector ledger schemas remain 1.
