# Agent Connector 0.2.0

- `/world view [point]`, `/world save message`, `/world discard` and `/world switch commit` replace `/save`. No call IDs
  are needed.
- World editing requires direct-execution authority. Rewind requires a clean draft; subsequent saves fork automatically.
- Post-admission and pre-admission failures are visible in Discord. Fully delivered backend errors are not repeated.
- `output_messages` defaults to 0 (unlimited); finite exhaustion reports `OutputMessageLimit`, separately from closed
  requests.
- Stderr is no longer capped by cumulative frame bytes. Discord history reads return full messages, up to 100 per page.
- Admission, ownership, delivery receipts and detached worker lifetime remain unchanged.
- Deploy matching Zinc; stop workers and back up history before its version-2 database upgrade. PA wire, presentation,
  ac.yaml and Connector ledger versions remain 1.
