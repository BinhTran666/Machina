import { defineFixture } from "../../../component-fixtures/define-fixture";
import { TurnReceiptRow } from "./TurnMetadataCards";
import { fixtureToolId } from "./transcript-samples.fixture";
import { id } from "../session-codec";
import type { RequestId } from "../../../bindings/bindings";

const LONG_ACTION = `Review ${"workspace/".repeat(40)}`;

export const longActionReceipt320 = defineFixture({
  width: 320,
  render: () => (
    <div className="flex w-full min-w-0 flex-col overflow-hidden rounded-md border border-line-subtle bg-canvas p-2">
      <TurnReceiptRow
        receipt={{
          kind: "permission",
          requestId: id<RequestId>("r-long-action"),
          toolCallId: fixtureToolId("tool-long-action"),
          action: LONG_ACTION,
          target: "apps/desktop/src/features/chat/transcript/note.txt",
          status: "allowOnce",
        }}
      />
    </div>
  ),
});
