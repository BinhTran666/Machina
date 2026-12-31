# Declined and duplicate requests

Check existing behavior, vetted issues and [architecture decisions](../../../docs/decisions/README.md) before recommending closure. For a duplicate, link the existing work. For an already implemented request, describe how to verify it. For a declined feature, explain the constraint and what new evidence could change the decision.

Keep the rationale in the issue when authorized. Use the [tracker completion rules](../../../docs/github-issues-pilot.md#4-triage-and-progress). A closed request can still leave dependent work blocked.

## Decision note template

```md
Request and user impact:
Existing behavior or related decision:
Evidence checked and revision:
Disposition (duplicate, already implemented, declined or waiting):
Reason and trade-off:
Affected dependencies:
Evidence or changed constraint that would justify reopening:
```

For example, a request to resend a prompt automatically after disconnection may conflict with uncertain delivery. Explain that the first write might already have reached the agent. Record what evidence of safe deduplication would change the decision. Keep a separate request for better delivery status open if it remains actionable.
